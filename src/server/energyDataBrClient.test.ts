import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEnergyDataBrUrl,
  getEnergyDataBrConfig,
  mapBalancoToOnsPoints,
  mapCapacidadeToSolar,
  mapEarToOnsPoints,
  withFallback,
  type EnergyDataBrConfig,
} from './energyDataBrClient.ts';

function cfg(overrides: Partial<EnergyDataBrConfig> = {}): EnergyDataBrConfig {
  return {
    baseUrl: 'http://127.0.0.1:8000',
    mode: 'hybrid',
    token: '',
    timeoutMs: 8000,
    configured: true,
    ...overrides,
  };
}

test('getEnergyDataBrConfig defaults to hybrid loopback and rejects insecure/non-loopback http', () => {
  const def = getEnergyDataBrConfig({});
  assert.equal(def.mode, 'hybrid');
  assert.equal(def.baseUrl, 'http://127.0.0.1:8000');
  assert.equal(def.configured, true);

  assert.equal(getEnergyDataBrConfig({ ENERGY_DATA_BR_BASE_URL: 'http://192.168.0.10:8000' }).configured, false);
  assert.equal(getEnergyDataBrConfig({ ENERGY_DATA_BR_BASE_URL: 'https://dados.example.br' }).configured, true);
  assert.equal(getEnergyDataBrConfig({ ENERGY_DATA_BR_BASE_URL: 'https://user:pass@127.0.0.1:8000' }).configured, false);
  assert.equal(getEnergyDataBrConfig({ ENERGY_DATA_BR_MODE: 'direct' }).mode, 'direct');
  assert.equal(getEnergyDataBrConfig({ ENERGY_DATA_BR_MODE: 'energy-data-br' }).mode, 'energy-data-br');
  assert.equal(getEnergyDataBrConfig({ ENERGY_DATA_BR_MODE: 'lixo' }).mode, 'hybrid');
});

test('buildEnergyDataBrUrl builds fixed-path URLs with validated query only', () => {
  assert.equal(
    buildEnergyDataBrUrl(cfg(), '/cobertura/balanco'),
    'http://127.0.0.1:8000/cobertura/balanco'
  );
  assert.equal(
    buildEnergyDataBrUrl(cfg(), '/carga/serie', { area: 'S', inicio: '2026-01-01', fim: '' }),
    'http://127.0.0.1:8000/carga/serie?area=S&inicio=2026-01-01'
  );
});

test('mapBalancoToOnsPoints maps /cobertura/balanco to OnsBalancePoint contract', () => {
  const points = mapBalancoToOnsPoints({
    subsistemas: [
      {
        cod_subsistema: 'NE',
        din_instante: '2026-12-30 14:00:00',
        val_ger_hidraulica: 11366.947,
        val_ger_termica: 100,
        val_ger_eolica: 5000,
        val_ger_fotovoltaica: 2000,
        val_carga: 9000,
      },
      { cod_subsistema: '', din_instante: '2026-12-30 14:00:00' },
    ],
  });
  assert.equal(points.length, 1);
  assert.equal(points[0].id_subsistema, 'NE');
  assert.equal(points[0].val_gerhidraulica, 11366.947);
  assert.equal(points[0].val_gersolar, 2000);
  assert.equal(points[0].val_intercambio, 0);
  assert.deepEqual(mapBalancoToOnsPoints(null), []);
  assert.deepEqual(mapBalancoToOnsPoints({}), []);
});

test('mapEarToOnsPoints maps /cobertura/hidrologia.ear to OnsEarPoint contract', () => {
  const points = mapEarToOnsPoints({
    ear: [
      {
        cod_subsistema: 'N',
        din_referencia: '2026-12-30',
        val_ear_percent: 40.9035,
        val_earmwh: 1234.5,
      },
    ],
  });
  assert.equal(points.length, 1);
  assert.equal(points[0].id_subsistema, 'N');
  assert.equal(points[0].ear_data, '2026-12-30');
  assert.equal(points[0].ear_verif_subsistema_percentual, 40.9035);
  assert.equal(points[0].ear_verif_subsistema_mwmes, 1234.5);
});

test('mapCapacidadeToSolar aggregates all types for totals and only solar for UFV', () => {
  const report = mapCapacidadeToSolar([
    { cod_subsistema: 'NE', tipo: 'EOLICA', capacidade_mw: 31765.4952, usinas: 2011 },
    { cod_subsistema: 'NE', tipo: 'FOTOVOLTAICA', capacidade_mw: 1000.5, usinas: 40 },
    { cod_subsistema: 'SE', tipo: 'Fotovoltaica', capacidade_mw: 500.25, usinas: 10 },
    { cod_subsistema: 'S', tipo: 'HIDRAULICA', capacidade_mw: 8000, usinas: 300 },
  ]);
  assert.ok(report);
  assert.equal(report.ufvUnits, 50);
  assert.equal(report.ufvMw, 1500.8);
  assert.equal(report.totalUnits, 2361);
  assert.equal(report.bySubsystem.length, 2);
  assert.equal(report.bySubsystem[0].subsystem, 'NE');
  assert.deepEqual(report.byState, []);
  assert.deepEqual(report.samplePlants, []);
  assert.equal(mapCapacidadeToSolar([{ cod_subsistema: 'S', tipo: 'HIDRAULICA', capacidade_mw: 1, usinas: 1 }]), null);
  assert.equal(mapCapacidadeToSolar('nao-array'), null);
});

test('withFallback hybrid: uses energy-data-br when primary succeeds', async () => {
  const result = await withFallback(
    cfg(),
    async () => ({ data: 'edb', sourceUrl: 'http://127.0.0.1:8000/x', asOf: '2026-12-30' }),
    async () => 'ons-live'
  );
  assert.equal(result.data, 'edb');
  assert.equal(result.meta.dataSource, 'energy-data-br');
  assert.equal(result.meta.fallbackUsed, false);
});

test('withFallback hybrid: falls back to ONS live on primary failure or empty', async () => {
  const onError = await withFallback(
    cfg(),
    async () => {
      throw new Error('upstream down');
    },
    async () => 'ons-live'
  );
  assert.equal(onError.data, 'ons-live');
  assert.equal(onError.meta.dataSource, 'ons-live');
  assert.equal(onError.meta.fallbackUsed, true);
  assert.match(onError.meta.fallbackReason ?? '', /upstream down/);

  const onEmpty = await withFallback(
    cfg(),
    async () => ({ data: 'edb', sourceUrl: 'u', asOf: null, empty: true }),
    async () => 'ons-live'
  );
  assert.equal(onEmpty.data, 'ons-live');
  assert.equal(onEmpty.meta.fallbackUsed, true);
});

test('withFallback modes: direct skips primary; energy-data-br never falls back', async () => {
  let primaryCalled = false;
  const direct = await withFallback(
    cfg({ mode: 'direct' }),
    async () => {
      primaryCalled = true;
      return { data: 'edb', sourceUrl: 'u', asOf: null };
    },
    async () => 'ons-live'
  );
  assert.equal(direct.data, 'ons-live');
  assert.equal(primaryCalled, false);

  await assert.rejects(
    withFallback(
      cfg({ mode: 'energy-data-br' }),
      async () => {
        throw new Error('edb down');
      },
      async () => 'ons-live'
    ),
    /edb down/
  );

  const unconfigured = await withFallback(
    cfg({ configured: false }),
    async () => ({ data: 'edb', sourceUrl: 'u', asOf: null }),
    async () => 'ons-live'
  );
  assert.equal(unconfigured.data, 'ons-live');
  assert.equal(unconfigured.meta.fallbackUsed, true);
});

