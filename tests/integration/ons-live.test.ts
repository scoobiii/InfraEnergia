/**
 * Integração HTTP — Fase 1 (§3.2, rede real `@integration`).
 *
 * Exercita os upstreams oficiais ao vivo (ONS S3/apicarga/CKAN, ANEEL) e o
 * energy-data-br real (fixture com cópia temporária do SQLite). Asserções de
 * contrato e invariantes — nunca valores exatos de upstream. Zero mock.
 *
 * Executar: npm run test:integration
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startEdbFixture, type EdbFixture } from '../helpers/edbFixture.ts';
import type { TestServerFixture } from '../helpers/httpServer.ts';

let fx: TestServerFixture;
let edb: EdbFixture;

before(async () => {
  delete process.env.QWEN_API_URL;
  delete process.env.QWEN_API_KEY;
  delete process.env.ONS_SINTEGRE_USERNAME;
  delete process.env.ONS_SINTEGRE_PASSWORD;
  edb = await startEdbFixture();
  process.env.ENERGY_DATA_BR_BASE_URL = edb.baseUrl;
  process.env.ENERGY_DATA_BR_MODE = 'hybrid';
  const { startTestServer } = await import('../helpers/httpServer.ts');
  fx = await startTestServer();
});

after(async () => {
  await fx?.close();
  await edb?.stop();
});

async function getJson(p: string, timeoutMs = 90_000): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  const res = await fetch(`${fx.baseUrl}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

test('GET /api/ons/energia-agora com edb no ar → dataSource energy-data-br', async () => {
  const { status, body } = await getJson('/api/ons/energia-agora');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'energy-data-br');
  assert.equal(body.fallbackUsed, false);
  const series = body.series as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(series) && series.length > 0);
  for (const field of [
    'id_subsistema',
    'din_instante',
    'val_gerhidraulica',
    'val_gertermica',
    'val_gereolica',
    'val_gersolar',
    'val_carga',
  ]) {
    assert.ok(field in series[0], `ponto de balanço deve ter ${field}`);
  }
  const latestSin = body.latestSin as Record<string, unknown>;
  assert.equal(typeof latestSin.din_instante, 'string');
  assert.ok(Number(latestSin.cargaTotal) > 0);
  assert.ok(String(body.sourceUrl).includes('/cobertura/balanco'));
});

test('GET /api/ons/hidrologia com edb no ar → EAR do edb + reservatórios ONS', async () => {
  const { status, body } = await getJson('/api/ons/hidrologia');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'energy-data-br');
  assert.equal(body.fallbackUsed, false);
  const earSeries = body.earSeries as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(earSeries) && earSeries.length > 0);
  for (const field of ['id_subsistema', 'ear_data', 'ear_verif_subsistema_percentual']) {
    assert.ok(field in earSeries[0], `ponto EAR deve ter ${field}`);
  }
  const latest = body.latestEarBySubsystem as unknown[];
  assert.equal(latest.length, 4);
  const reservoirs = body.reservoirsGeoJson as { features?: unknown[] };
  assert.ok((reservoirs.features ?? []).length > 0, 'reservatórios GeoJSON deve ter features');
});

test('GET /api/ons/capacidade-solar com edb no ar → UFV do edb', async () => {
  const { status, body } = await getJson('/api/ons/capacidade-solar');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'energy-data-br');
  assert.equal(body.fallbackUsed, false);
  assert.ok(Number(body.ufvUnits) > 0);
  assert.ok(Number(body.ufvMw) > 0);
  assert.ok(Number(body.totalUnits) >= Number(body.ufvUnits));
  // Limitação conhecida da fonte local, asserida explicitamente:
  assert.deepEqual(body.byState, []);
  assert.deepEqual(body.samplePlants, []);
  const bySubsystem = body.bySubsystem as unknown[];
  assert.ok(Array.isArray(bySubsystem) && bySubsystem.length > 0);
});

test('GET /api/ons/carga SECO → ONS ao vivo (sempre)', async () => {
  const { status, body } = await getJson('/api/ons/carga?cod_areacarga=SECO&days=2');
  assert.equal(status, 200);
  assert.equal(body.cod_areacarga, 'SECO');
  const verificada = body.verificada as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(verificada) && verificada.length > 0);
  assert.ok('val_cargaglobal' in verificada[0]);
});

test('GET /api/ons/carga por subsistema → verificada não-vazia (edb ou fallback)', async () => {
  const { status, body } = await getJson('/api/ons/carga?cod_areacarga=S&days=2');
  assert.equal(status, 200);
  assert.equal(body.cod_areacarga, 'S');
  const verificada = body.verificada as unknown[];
  assert.ok(Array.isArray(verificada) && verificada.length > 0);
});

test('GET /api/ons/ckan/packages → count>0 com name/title', async () => {
  const { status, body } = await getJson('/api/ons/ckan/packages?rows=5');
  assert.equal(status, 200);
  assert.ok(Number(body.count) > 0);
  const results = body.results as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(results) && results.length > 0);
  assert.equal(typeof results[0].name, 'string');
  assert.equal(typeof results[0].title, 'string');
});

test('GET /api/aneel/mmgd-status → contrato de probe (ok/status/latencyMs)', async () => {
  const { status, body } = await getJson('/api/aneel/mmgd-status', 60_000);
  assert.ok([200, 502, 504].includes(status), `status inesperado: ${status}`);
  assert.equal(typeof body.ok, 'boolean');
  assert.equal(typeof body.status, 'number');
  assert.ok(Number(body.latencyMs) >= 0);
  assert.equal(typeof body.code, 'string');
});

test('POST probe público Carga → LIVE_PUBLIC_OK com registros reais', async () => {
  const res = await fetch(`${fx.baseUrl}/api/ons/apis/Carga/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(60_000),
  });
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.code, 'LIVE_PUBLIC_OK');
  assert.ok(Number(body.recordCount) > 0);
});
