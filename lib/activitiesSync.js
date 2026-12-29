'use strict';

// ═══════════════════════════════════════════════════════════════
// 🔄 SINCRONIZACIÓN DE ACTIVIDADES (INTERVALS → SUPABASE)
// ═══════════════════════════════════════════════════════════════
// Descarga el historial por ventanas de fechas, guarda resumen y traza
// comprimida, y deja los segmentos automáticos calculados.
//
// Es incremental: las actividades ya guardadas no se vuelven a bajar.
// El estado vive en memoria del proceso (igual que el resto del bot) y
// se expone a la app mientras el sync corre en segundo plano.
// ═══════════════════════════════════════════════════════════════

const engine = require('./segmentEngine');
const codec = require('./trackCodec');
const { normalizeActivity } = require('./intervalsClient');

const VENTANA_DIAS = 120;
const MAX_NUEVAS_POR_SYNC = 300;
const FECHA_INICIO_HISTORIAL = '2014-01-01';
// Se solapan dos semanas para recoger actividades subidas tarde o editadas.
const DIAS_SOLAPE_INCREMENTAL = 14;
// Al recuperar historial se retrocede en bloques de un año. Así el sync
// puede reanudarse en la siguiente tanda sin recorrer todo desde el inicio.
const DIAS_BACKFILL = 365;
// Una actividad que falla se reintenta en las siguientes tandas aunque ya
// no caiga dentro de la ventana incremental.
const MAX_REINTENTOS = 3;

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const copy = new Date(date.getTime());
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

// Parte el rango en ventanas para no depender de paginación.
function buildWindows(desde, hasta, dias = VENTANA_DIAS) {
  const windows = [];
  let start = desde;
  while (start <= hasta) {
    const end = addDays(start, dias - 1);
    const realEnd = end > hasta ? hasta : end;
    windows.push({ oldest: formatDate(start), newest: formatDate(realEnd) });
    start = addDays(realEnd, 1);
  }
  return windows;
}

function createActivitiesSync(options = {}) {
  const {
    repository,
    segmentsService,
    intervals,
    userId,
    logger = () => {},
    maxNuevas = MAX_NUEVAS_POR_SYNC,
    now = () => new Date(),
  } = options;

  if (!repository) throw new Error('Falta el repositorio');
  if (!segmentsService) throw new Error('Falta el servicio de segmentos');
  if (!intervals) throw new Error('Falta el cliente de Intervals.icu');
  if (!userId) throw new Error('Falta el user_id');

  let estado = {
    estado: 'inactivo',
    iniciado: null,
    terminado: null,
    nuevas: 0,
    existentes: 0,
    errores: 0,
    segmentos_creados: 0,
    esfuerzos: 0,
    segmentos_strava: 0,
    esfuerzos_strava: 0,
    mensaje: null,
    // true cuando quedan actividades por descargar tras esta tanda.
    hay_mas: false,
    // true cuando ya se ha recorrido el historial hasta FECHA_INICIO_HISTORIAL.
    historico_completo: false,
  };

  let enCurso = null;
  // Se recuerda en memoria para no repetir el rastreo del historial en cada
  // sync. Si el proceso se reinicia solo se comprueba una vez más.
  let historicoCompleto = false;
  // Actividades que no se pudieron guardar. Se reintentan en la siguiente
  // tanda aunque su fecha ya no entre en la ventana incremental.
  const pendientes = new Map();

  function getStatus() {
    return { ...estado };
  }

  // Si la app no manda una fecha, empieza cerca de la última actividad
  // guardada. Así no se vuelve a listar el historial completo cada vez.
  async function inicioPorDefecto() {
    try {
      if (typeof repository.latestActivityDate === 'function') {
        const ultima = toDate(await repository.latestActivityDate());
        if (ultima) return addDays(ultima, -DIAS_SOLAPE_INCREMENTAL);
      }
    } catch (error) {
      logger(`[activitiesSync] no se pudo leer la última actividad: ${error.message}`);
    }
    return new Date(`${FECHA_INICIO_HISTORIAL}T00:00:00Z`);
  }

  // Normaliza, elimina duplicados y ordena de más reciente a más antigua.
  function normalizarActividades(crudas) {
    const vistas = new Set();
    const actividades = [];
    for (const cruda of crudas) {
      const normalizada = normalizeActivity(cruda);
      if (!normalizada || vistas.has(normalizada.actividad_id)) continue;
      vistas.add(normalizada.actividad_id);
      actividades.push(normalizada);
    }
    actividades.sort((a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime());
    return actividades;
  }

  async function filtrarNuevas(actividades) {
    const existentes = await repository.existingActivityIds(
      actividades.map((actividad) => actividad.actividad_id),
    );
    return actividades.filter((actividad) => !existentes.has(actividad.actividad_id));
  }

  // Descarga traza y resumen de cada actividad. La traza se guarda antes
  // de dar la actividad por sincronizada: si falla, no queda marcada como
  // existente y se vuelve a intentar en la siguiente sincronización.
  async function procesarLote(lote, segmentosIniciales) {
    let segmentos = segmentosIniciales;
    const conTraza = [];

    for (const actividad of lote) {
      let guardada = false;
      try {
        const streams = await intervals.getStreams(actividad.actividad_id);
        // Sin traza disponible (p. ej. actividades de Strava que Intervals
        // no expone por API) se guarda solo el resumen, sin contar error.
        const track = streams ? engine.streamsToTrack(streams) : null;

        const row = {
          ...actividad,
          user_id: userId,
          origen: 'intervals',
          muestras: track ? track.t.length : 0,
          tiene_gps: Boolean(track && track.hasGps),
          sincronizado_en: now().toISOString(),
        };

        if (track) {
          const encoded = codec.encodeTrack(track);
          await repository.upsertTrack({
            actividad_id: actividad.actividad_id,
            user_id: userId,
            datos: encoded.datos,
            muestras: encoded.muestras,
            bytes: encoded.bytes,
            bounds_min_lat: track.bounds ? track.bounds.minLat : null,
            bounds_max_lat: track.bounds ? track.bounds.maxLat : null,
            bounds_min_lon: track.bounds ? track.bounds.minLon : null,
            bounds_max_lon: track.bounds ? track.bounds.maxLon : null,
          });
        }

        await repository.upsertActivity(row);
        guardada = true;

        if (track) {
          conTraza.push(actividad);

          const auto = await segmentsService.storeAutoSegments({
            activityId: actividad.actividad_id,
            fecha: actividad.fecha,
            track,
            segments: segmentos,
            actividad: { ...actividad, tiene_gps: track.hasGps },
          });
          segmentos = await repository.listSegments();
          estado.segmentos_creados += auto.creados;

          // Segmentos reales de Strava (Intervals los expone con los
          // índices del tramo dentro de la traza).
          try {
            const strava = await segmentsService.importStravaSegments({
              activityId: actividad.actividad_id,
              fecha: actividad.fecha,
              track,
              intervals,
              actividad: { ...actividad, tiene_gps: track.hasGps },
            });
            estado.segmentos_strava += strava.creados;
            estado.esfuerzos_strava += strava.esfuerzos;
            if (strava.creados > 0) segmentos = await repository.listSegments();
          } catch (error) {
            logger(`[activitiesSync] segmentos Strava ${actividad.actividad_id}: ${error.message}`);
          }

          // Rutas repetidas (rodillo): empareja por geometría los
          // segmentos que Strava no haya reportado en esta actividad.
          estado.esfuerzos += await segmentsService.assignMissingEfforts({
            activityId: actividad.actividad_id,
            fecha: actividad.fecha,
            track,
            segments: segmentos,
            actividad: { ...actividad, tiene_gps: track.hasGps },
          });
        }

        estado.nuevas++;
        pendientes.delete(actividad.actividad_id);
      } catch (error) {
        estado.errores++;
        if (!guardada) {
          const previo = pendientes.get(actividad.actividad_id);
          pendientes.set(actividad.actividad_id, {
            actividad,
            intentos: (previo ? previo.intentos : 0) + 1,
          });
        }
        logger(`[activitiesSync] actividad ${actividad.actividad_id}: ${error.message}`);
      }
    }

    return { segmentos, conTraza };
  }

  // Retrocede desde la actividad más antigua guardada hasta encontrar
  // historial nuevo o llegar a FECHA_INICIO_HISTORIAL. Se detiene al llenar
  // una tanda para que la app pueda continuar en la siguiente llamada.
  async function recuperarHistorial(tope, segmentos) {
    let oldest = null;
    try {
      if (typeof repository.oldestActivityDate === 'function') {
        oldest = toDate(await repository.oldestActivityDate());
      }
    } catch (error) {
      logger(`[activitiesSync] no se pudo leer la primera actividad: ${error.message}`);
    }

    if (!oldest) {
      return { segmentos, conTraza: [], hayMas: false, completo: true };
    }

    const limite = new Date(`${FECHA_INICIO_HISTORIAL}T00:00:00Z`);
    let fin = oldest;

    while (fin > limite) {
      const inicio = addDays(fin, -DIAS_BACKFILL);
      const desde = inicio < limite ? limite : inicio;
      const ventanas = buildWindows(desde, fin);
      const crudas = [];
      for (const ventana of ventanas) {
        const lote = await intervals.listActivities(ventana);
        for (const item of lote) crudas.push(item);
      }

      const actividades = normalizarActividades(crudas);
      const nuevas = await filtrarNuevas(actividades);
      if (nuevas.length > 0) {
        const lote = nuevas.slice(0, tope);
        estado.mensaje = `Recuperando historial: ${lote.length} actividades`;
        const procesado = await procesarLote(lote, segmentos);
        const quedanEnBloque = nuevas.length > lote.length;
        const quedanMasAtras = desde > limite;
        return {
          segmentos: procesado.segmentos,
          conTraza: procesado.conTraza,
          hayMas: quedanEnBloque || quedanMasAtras,
          completo: !quedanEnBloque && !quedanMasAtras,
        };
      }

      if (desde <= limite) {
        return { segmentos, conTraza: [], hayMas: false, completo: true };
      }
      fin = desde;
    }

    return { segmentos, conTraza: [], hayMas: false, completo: true };
  }

  async function run({ desde, hasta, limite } = {}) {
    const desdeExplicito = toDate(desde);
    const end = toDate(hasta) || now();
    const tope = Number(limite) > 0 ? Math.min(Number(limite), 1000) : maxNuevas;

    // El estado se marca antes de consultar la última actividad para que
    // la app no confunda la espera con un sync ya terminado.
    estado = {
      estado: 'ejecutando',
      iniciado: now().toISOString(),
      terminado: null,
      nuevas: 0,
      existentes: 0,
      errores: 0,
      segmentos_creados: 0,
      esfuerzos: 0,
      segmentos_strava: 0,
      esfuerzos_strava: 0,
      mensaje: 'Buscando actividades nuevas',
      hay_mas: false,
      historico_completo: historicoCompleto,
    };

    try {
      const start = desdeExplicito || (await inicioPorDefecto());
      if (start > end) throw new Error('El rango de fechas no es válido');

      estado.mensaje = `Listando actividades desde ${formatDate(start)}`;
      // 1. Actividades del rango, por ventanas.
      const ventanas = buildWindows(start, end);
      const crudas = [];
      for (const ventana of ventanas) {
        const lote = await intervals.listActivities(ventana);
        for (const item of lote) crudas.push(item);
      }

      const actividades = normalizarActividades(crudas);

      // 1.b Reintenta actividades que fallaron en tandas anteriores, aunque
      // su fecha ya no caiga dentro de la ventana incremental.
      const reintentos = [...pendientes.values()]
        .filter((item) => item.intentos < MAX_REINTENTOS)
        .filter(
          (item) => !actividades.some((actividad) => actividad.actividad_id === item.actividad.actividad_id),
        )
        .map((item) => item.actividad);
      if (reintentos.length > 0) {
        actividades.push(...reintentos);
        actividades.sort((a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime());
      }

      // 2. Solo las que no están guardadas.
      const existentes = await repository.existingActivityIds(actividades.map((a) => a.actividad_id));
      const nuevas = actividades.filter((a) => !existentes.has(a.actividad_id));
      estado.existentes = existentes.size;

      const lote = nuevas.slice(0, tope);
      estado.mensaje = `Descargando ${lote.length} actividades nuevas`;

      let segmentos = await repository.listSegments();
      const procesado = await procesarLote(lote, segmentos);
      segmentos = procesado.segmentos;
      const conTraza = [...procesado.conTraza];

      // 3. Si no quedan actividades nuevas en la ventana incremental,
      // retrocede por el historial anterior a la actividad más antigua.
      let hayMas = nuevas.length > lote.length;
      if (!hayMas && !desdeExplicito && !historicoCompleto) {
        const historial = await recuperarHistorial(tope, segmentos);
        segmentos = historial.segmentos;
        conTraza.push(...historial.conTraza);
        hayMas = historial.hayMas;
        if (historial.completo) historicoCompleto = true;
      }

      // 4. Esfuerzos homogéneos en todos los segmentos para lo descargado.
      if (conTraza.length > 0 && segmentos.length > 0) {
        estado.mensaje = 'Calculando esfuerzos en los segmentos';
        estado.esfuerzos = await segmentsService.computeEffortsForActivities({
          activityIds: conTraza.map((actividad) => actividad.actividad_id),
          segments: segmentos,
        });
      }

      const quedanPendientes = [...pendientes.values()].some(
        (item) => item.intentos < MAX_REINTENTOS,
      );
      estado.hay_mas = hayMas || quedanPendientes;
      estado.historico_completo = historicoCompleto;
      estado.estado = 'listo';
      estado.terminado = now().toISOString();
      estado.mensaje =
        estado.nuevas > 0
          ? `Sincronizadas ${estado.nuevas} actividades nuevas`
          : 'No hay actividades nuevas';
      return getStatus();
    } catch (error) {
      estado.estado = 'error';
      estado.terminado = now().toISOString();
      estado.mensaje = error.message;
      logger(`[activitiesSync] error: ${error.message}`);
      throw error;
    }
  }

  // Evita dos sincronizaciones simultáneas sobre las mismas tablas.
  function startSync(params) {
    if (enCurso) {
      return { iniciado: false, motivo: 'ya_en_curso', estado: getStatus() };
    }
    enCurso = run(params)
      .catch(() => {})
      .finally(() => {
        enCurso = null;
      });
    return { iniciado: true, estado: getStatus() };
  }

  function isRunning() {
    return Boolean(enCurso);
  }

  return { run, startSync, getStatus, isRunning };
}

module.exports = {
  createActivitiesSync,
  buildWindows,
  VENTANA_DIAS,
};
