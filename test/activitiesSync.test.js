'use strict';

// ═══════════════════════════════════════════════════════════════
// PRUEBAS DE SINCRONIZACIÓN (sin red)
// ═══════════════════════════════════════════════════════════════
// Ejecutar: node --test test/activitiesSync.test.js
//
// Repositorio e Intervals.icu simulados en memoria: se comprueba que
// el sync es incremental, que guarda trazas y que crea segmentos.
// ═══════════════════════════════════════════════════════════════

const test = require('node:test');
const assert = require('node:assert/strict');

const { createActivitiesSync, buildWindows } = require('../lib/activitiesSync');
const { createSegmentsService } = require('../lib/segmentsService');
const engine = require('../lib/segmentEngine');
const codec = require('../lib/trackCodec');

const METERS_PER_DEG_LAT = 111320;

function buildStreams({ seconds = 1200, speed = 8, climbFrom = 200, climbTo = 800, gain = 300 } = {}) {
  const time = [];
  const distance = [];
  const altitude = [];
  const watts = [];
  const heartrate = [];
  const latlng = [];

  for (let i = 0; i < seconds; i++) {
    time.push(i);
    distance.push(speed * i);
    altitude.push(200 + (i > climbFrom ? Math.min(1, (i - climbFrom) / (climbTo - climbFrom)) * gain : 0));
    watts.push(210);
    heartrate.push(142);
    latlng.push([40 + (speed * i) / METERS_PER_DEG_LAT, -5]);
  }

  return { time, distance, altitude, watts, heartrate, latlng };
}

function createFakeRepository() {
  const actividades = new Map();
  const tracks = new Map();
  const segmentos = [];
  const esfuerzos = [];

  return {
    actividades,
    tracks,
    segmentos,
    esfuerzos,
    async existingActivityIds(ids) {
      return new Set(ids.filter((id) => actividades.has(id)));
    },
    async upsertActivity(row) {
      actividades.set(row.actividad_id, row);
    },
    async latestActivityDate() {
      const fechas = [...actividades.values()]
        .map((actividad) => actividad.fecha)
        .filter(Boolean)
        .sort();
      return fechas.length > 0 ? fechas[fechas.length - 1] : null;
    },
    async oldestActivityDate() {
      const fechas = [...actividades.values()]
        .map((actividad) => actividad.fecha)
        .filter(Boolean)
        .sort();
      return fechas.length > 0 ? fechas[0] : null;
    },
    async upsertTrack(row) {
      tracks.set(row.actividad_id, row);
    },
    async getActivity(id) {
      return actividades.get(id) || null;
    },
    async getTrackRows(ids) {
      return ids.map((id) => tracks.get(id)).filter(Boolean);
    },
    async *iterateTracks() {
      yield Array.from(tracks.values());
    },
    async listSegments() {
      return segmentos;
    },
    async getSegment(id) {
      return segmentos.find((item) => item.id === id) || null;
    },
    async insertSegment(row) {
      const segment = { ...row, id: `seg-${segmentos.length + 1}` };
      segmentos.push(segment);
      return segment;
    },
    async updateSegment(id, patch) {
      const segment = segmentos.find((item) => item.id === id);
      if (segment) Object.assign(segment, patch);
      return segment;
    },
    async upsertEffort(row) {
      const index = esfuerzos.findIndex(
        (item) => item.segmento_id === row.segmento_id && item.actividad_id === row.actividad_id,
      );
      if (index >= 0) esfuerzos[index] = row;
      else esfuerzos.push(row);
    },
    async deleteEffort(segmentoId, actividadId) {
      const index = esfuerzos.findIndex(
        (item) => item.segmento_id === segmentoId && item.actividad_id === actividadId,
      );
      if (index >= 0) esfuerzos.splice(index, 1);
    },
    async listEffortsForSegment(segmentoId) {
      return esfuerzos.filter((item) => item.segmento_id === segmentoId);
    },
    async listEffortsForActivity(actividadId) {
      return esfuerzos.filter((item) => item.actividad_id === actividadId);
    },
  };
}

function createFakeIntervals(activities) {
  const llamadasStreams = [];
  const llamadasLista = [];
  return {
    llamadasStreams,
    llamadasLista,
    async listActivities(ventana) {
      llamadasLista.push(ventana);
      return activities;
    },
    async getStreams(id) {
      llamadasStreams.push(id);
      return buildStreams();
    },
  };
}

// Simula la API real: solo devuelve las actividades que caen dentro de
// la ventana solicitada. Así se puede comprobar el backfill histórico.
function createFilteringIntervals(activities) {
  const llamadasStreams = [];
  const llamadasLista = [];
  return {
    llamadasStreams,
    llamadasLista,
    async listActivities(ventana) {
      llamadasLista.push(ventana);
      const desde = new Date(`${ventana.oldest}T00:00:00Z`).getTime();
      const hasta = new Date(`${ventana.newest}T23:59:59Z`).getTime();
      return activities.filter((actividad) => {
        const fecha = new Date(actividad.start_date_local).getTime();
        return fecha >= desde && fecha <= hasta;
      });
    },
    async getStreams(id) {
      llamadasStreams.push(id);
      return buildStreams();
    },
  };
}

function buildSync(repository, intervals, options = {}) {
  const segmentsService = createSegmentsService({ repository, userId: 'u1' });
  return createActivitiesSync({
    repository,
    segmentsService,
    intervals,
    userId: 'u1',
    now: () => new Date('2026-06-01T10:00:00Z'),
    ...options,
  });
}

const ACTIVIDADES = [
  {
    id: 'i1',
    start_date_local: '2026-05-01T08:00:00',
    type: 'Ride',
    moving_time: 1200,
    distance: 9600,
    average_watts: 210,
  },
  {
    id: 'i2',
    start_date_local: '2026-05-08T08:00:00',
    type: 'Ride',
    moving_time: 1200,
    distance: 9600,
    average_watts: 205,
  },
];

test('el primer sync guarda actividades, trazas y segmentos', async () => {
  const repository = createFakeRepository();
  const intervals = createFakeIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);

  const resultado = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(resultado.estado, 'listo');
  assert.equal(resultado.nuevas, 2);
  assert.equal(repository.actividades.size, 2);
  assert.equal(repository.tracks.size, 2);
  assert.equal(repository.segmentos.length, 1);
  assert.ok(repository.esfuerzos.length >= 2);
  assert.equal(intervals.llamadasStreams.length, 2);
});

test('el segundo sync no vuelve a descargar lo ya guardado', async () => {
  const repository = createFakeRepository();
  const intervals = createFakeIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);

  await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });
  const segunda = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(segunda.nuevas, 0);
  assert.equal(intervals.llamadasStreams.length, 2, 'no se repiten descargas');
  assert.equal(repository.segmentos.length, 1, 'no se duplican segmentos');
});

test('una actividad de Strava sin trazas se guarda sin contar error', async () => {
  const repository = createFakeRepository();
  const strava = {
    id: '20092493977',
    start_date_local: '2026-05-02T08:00:00',
    type: 'Ride',
    moving_time: 1200,
    distance: 9000,
  };
  const intervals = createFakeIntervals([ACTIVIDADES[0], strava]);
  const getStreamsOriginal = intervals.getStreams;
  intervals.getStreams = async (id) =>
    id === strava.id ? null : getStreamsOriginal(id);
  const sync = buildSync(repository, intervals);

  const resultado = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(resultado.estado, 'listo');
  assert.equal(resultado.errores, 0);
  assert.equal(resultado.nuevas, 2);
  assert.equal(resultado.hay_mas, false);
  assert.equal(repository.actividades.has(strava.id), true, 'se guarda el resumen');
  assert.equal(repository.tracks.has(strava.id), false, 'no se inventa una traza');

  // En la siguiente ronda ya no se vuelve a pedir: consta como existente.
  const llamadasAntes = intervals.llamadasStreams.length;
  const segunda = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });
  assert.equal(segunda.nuevas, 0);
  assert.equal(segunda.errores, 0);
  assert.equal(intervals.llamadasStreams.length, llamadasAntes);
});

test('sin fecha, el sync empieza cerca de la última actividad guardada', async () => {
  const repository = createFakeRepository();
  const intervals = createFakeIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);

  await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });
  intervals.llamadasLista.length = 0;

  await sync.run({ hasta: '2026-06-01' });

  assert.ok(intervals.llamadasLista.length >= 1);
  assert.equal(
    intervals.llamadasLista[0].oldest,
    '2026-04-24',
    'la última actividad es del 8 de mayo: se solapan 14 días',
  );
  assert.equal(intervals.llamadasLista[0].newest, '2026-06-01');
});

test('sin fecha, el sync recupera historial anterior a la ventana incremental', async () => {
  const repository = createFakeRepository();
  const recientes = createFilteringIntervals(ACTIVIDADES);
  const sync = buildSync(repository, recientes);
  await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });
  assert.equal(repository.actividades.size, 2);

  const antigua = {
    id: 'old1',
    start_date_local: '2025-08-01T08:00:00',
    type: 'Ride',
    moving_time: 1200,
    distance: 9600,
    average_watts: 190,
  };
  const intervals = createFilteringIntervals([...ACTIVIDADES, antigua]);
  const sync2 = buildSync(repository, intervals);
  const resultado = await sync2.run({ hasta: '2026-06-01' });

  assert.equal(resultado.estado, 'listo');
  assert.equal(resultado.nuevas, 1);
  assert.equal(resultado.hay_mas, true, 'la app debe seguir buscando historial');
  assert.ok(repository.actividades.has('old1'), 'se importa la actividad antigua');
  assert.ok(
    intervals.llamadasLista.some((ventana) => ventana.oldest < '2026-04-24'),
    'consulta una ventana anterior a la incremental',
  );
});

test('si falla guardar la traza, la actividad se reintenta en el siguiente sync', async () => {
  const repository = createFakeRepository();
  const upsertTrackOriginal = repository.upsertTrack;
  repository.upsertTrack = async (row) => {
    if (row.actividad_id === 'i1') throw new Error('fallo de traza');
    return upsertTrackOriginal(row);
  };

  const intervals = createFakeIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);
  const resultado = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(resultado.errores, 1);
  assert.equal(repository.actividades.has('i1'), false, 'no se marca como existente sin traza');
  assert.equal(repository.actividades.has('i2'), true);

  repository.upsertTrack = upsertTrackOriginal;
  const segunda = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(segunda.nuevas, 1);
  assert.equal(repository.actividades.has('i1'), true);
  assert.equal(repository.tracks.has('i1'), true);
});

test('reintenta una actividad fallida aunque quede fuera de la ventana', async () => {
  const repository = createFakeRepository();
  const base = createFilteringIntervals(ACTIVIDADES);
  let fallar = true;
  const intervals = {
    ...base,
    async getStreams(id) {
      if (id === 'i1' && fallar) {
        fallar = false;
        throw new Error('fallo transitorio');
      }
      return base.getStreams(id);
    },
  };
  const sync = buildSync(repository, intervals);

  const primera = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });
  assert.equal(primera.nuevas, 1);
  assert.equal(primera.hay_mas, true, 'queda una actividad pendiente');
  assert.equal(repository.actividades.has('i1'), false);

  // La segunda ventana ya no incluye i1 (1 de mayo), pero la cola de
  // pendientes lo recupera igualmente.
  const segunda = await sync.run({ desde: '2026-05-08', hasta: '2026-06-01' });
  assert.equal(segunda.nuevas, 1);
  assert.equal(segunda.hay_mas, false);
  assert.equal(repository.actividades.has('i1'), true);
  assert.equal(repository.tracks.has('i1'), true);
});

test('el backfill se detiene cuando ya no queda historial anterior', async () => {
  const repository = createFakeRepository();
  const intervals = createFilteringIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);

  await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });
  const primera = await sync.run({ hasta: '2026-06-01' });

  assert.equal(primera.nuevas, 0);
  assert.equal(primera.hay_mas, false);
  assert.equal(primera.historico_completo, true);

  const llamadasAntes = intervals.llamadasLista.length;
  const streamsAntes = intervals.llamadasStreams.length;
  const segunda = await sync.run({ hasta: '2026-06-01' });

  assert.equal(segunda.historico_completo, true);
  assert.equal(segunda.hay_mas, false);
  assert.equal(intervals.llamadasStreams.length, streamsAntes, 'no vuelve a descargar');
  assert.equal(
    intervals.llamadasLista.length,
    llamadasAntes + 1,
    'solo consulta la ventana incremental',
  );
});

test('el backfill respeta el máximo y deja hay_mas para la siguiente tanda', async () => {
  const repository = createFakeRepository();
  const syncSemilla = buildSync(repository, createFilteringIntervals(ACTIVIDADES));
  await syncSemilla.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  const antiguas = [
    '2025-06-15',
    '2025-07-15',
    '2025-08-15',
    '2025-09-15',
    '2025-10-15',
  ].map((fecha, indice) => ({
    id: `old${indice + 1}`,
    start_date_local: `${fecha}T08:00:00`,
    type: 'Ride',
    moving_time: 1200,
    distance: 9600,
    average_watts: 185,
  }));

  const intervals = createFilteringIntervals([...ACTIVIDADES, ...antiguas]);
  const sync = buildSync(repository, intervals, { maxNuevas: 2 });

  const primera = await sync.run({ hasta: '2026-06-01' });
  assert.equal(primera.nuevas, 2);
  assert.equal(primera.hay_mas, true);

  const segunda = await sync.run({ hasta: '2026-06-01' });
  assert.equal(segunda.nuevas, 2);
  assert.equal(segunda.hay_mas, true);

  const tercera = await sync.run({ hasta: '2026-06-01' });
  assert.equal(tercera.nuevas, 1);
  assert.equal(tercera.hay_mas, true);

  const cuarta = await sync.run({ hasta: '2026-06-01' });
  assert.equal(cuarta.nuevas, 0);
  assert.equal(cuarta.hay_mas, false);
  assert.equal(cuarta.historico_completo, true);
  assert.equal(repository.actividades.size, 7);

  for (const antigua of antiguas) {
    assert.ok(repository.actividades.has(antigua.id), `se importa ${antigua.id}`);
  }
});

test('un fallo en una actividad no aborta el resto', async () => {
  const repository = createFakeRepository();
  const intervals = {
    async listActivities() {
      return ACTIVIDADES;
    },
    async getStreams(id) {
      if (id === 'i1') throw new Error('fallo simulado');
      return buildStreams();
    },
  };
  const sync = buildSync(repository, intervals);

  const resultado = await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(resultado.estado, 'listo');
  assert.equal(resultado.errores, 1);
  assert.equal(resultado.nuevas, 1);
  assert.equal(repository.actividades.size, 1);
});

test('startSync impide dos ejecuciones simultáneas', async () => {
  const repository = createFakeRepository();
  const intervals = createFakeIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);

  const primero = sync.startSync({ desde: '2026-01-01', hasta: '2026-06-01' });
  const segundo = sync.startSync({ desde: '2026-01-01', hasta: '2026-06-01' });

  assert.equal(primero.iniciado, true);
  assert.equal(segundo.iniciado, false);
  assert.equal(segundo.motivo, 'ya_en_curso');
});

test('buildWindows cubre el rango completo sin solaparse', () => {
  const windows = buildWindows(new Date('2025-01-01T00:00:00Z'), new Date('2025-12-31T00:00:00Z'), 120);

  assert.ok(windows.length >= 4);
  assert.equal(windows[0].oldest, '2025-01-01');
  assert.equal(windows[windows.length - 1].newest, '2025-12-31');
  for (let i = 1; i < windows.length; i++) {
    assert.ok(windows[i].oldest > windows[i - 1].newest, 'las ventanas no se pisan');
  }
});

test('decodeTrack recupera la traza guardada por el sync', async () => {
  const repository = createFakeRepository();
  const intervals = createFakeIntervals(ACTIVIDADES);
  const sync = buildSync(repository, intervals);

  await sync.run({ desde: '2026-01-01', hasta: '2026-06-01' });

  const row = repository.tracks.get('i1');
  const track = codec.decodeTrack(row.datos);
  assert.ok(track);
  assert.equal(track.t.length, 1200);
  assert.equal(track.hasGps, true);
  assert.ok(engine.detectClimbs(track).length >= 1);
});
