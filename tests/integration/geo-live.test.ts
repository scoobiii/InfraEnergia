/**
 * Integração HTTP — Fase 1 (§3.3 + §3.4, rede real `@integration`).
 *
 * OpenInfraMap, Photon/Nominatim (busca inteligente), SINDAT/ArcGIS,
 * etanol/dutos (Infra S.A. + ANP) e VUC — tudo ao vivo, zero mock.
 * Asserções de forma/invariantes, nunca valores exatos de upstream.
 *
 * Executar: npm run test:integration
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { TestServerFixture } from '../helpers/httpServer.ts';

let fx: TestServerFixture;

before(async () => {
  delete process.env.QWEN_API_URL;
  delete process.env.QWEN_API_KEY;
  delete process.env.ONS_SINTEGRE_USERNAME;
  delete process.env.ONS_SINTEGRE_PASSWORD;
  delete process.env.ONS_ARCGIS_TOKEN;
  process.env.ENERGY_DATA_BR_MODE = 'direct';
  const { startTestServer } = await import('../helpers/httpServer.ts');
  fx = await startTestServer();
});

after(async () => {
  await fx?.close();
});

async function getJson(p: string, timeoutMs = 120_000): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  const res = await fetch(`${fx.baseUrl}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

test('GET /api/oim/tilejson → tilejson presente; 2ª chamada cached=true', async () => {
  const first = await getJson('/api/oim/tilejson');
  assert.equal(first.status, 200);
  const tilejson = first.body.tilejson as Record<string, unknown>;
  assert.ok(tilejson && typeof tilejson === 'object');
  assert.ok(Array.isArray(tilejson.tiles));

  const second = await getJson('/api/oim/tilejson');
  assert.equal(second.status, 200);
  assert.equal(second.body.cached, true);
});

test('GET /api/oim/search?q=itaipu → resultados do typeahead OIM', async () => {
  const { status, body } = await getJson('/api/oim/search?q=itaipu');
  assert.equal(status, 200);
  assert.equal(body.query, 'itaipu');
  const results = body.results as unknown[];
  assert.ok(Array.isArray(results) && results.length > 0);
  assert.ok(String(body.sourceUrl).includes('openinframap.org/search/typeahead'));
});

test('GET /api/search/smart com lat/lon → resultados ranqueados', async () => {
  const { status, body } = await getJson('/api/search/smart?q=Itaipu&lat=-25.4&lon=-54.6');
  assert.equal(status, 200);
  assert.equal(body.query, 'Itaipu');
  const results = body.results as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(results) && results.length > 0);
  assert.equal(typeof results[0].title, 'string');
  assert.equal(typeof results[0].lat, 'number');
  assert.equal(typeof results[0].lon, 'number');
});

test('GET /api/sinmaps/summary → camadas e tabelas SINDAT com contagens > 0', async () => {
  const { status, body } = await getJson('/api/sinmaps/summary');
  assert.equal(status, 200);
  const layers = body.layers as Array<Record<string, unknown>>;
  const tables = body.tables as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(layers) && layers.length > 0);
  assert.ok(Array.isArray(tables) && tables.length > 0);
  for (const layer of layers) assert.ok(Number(layer.count) > 0);
  for (const table of tables) assert.ok(Number(table.count) >= 0);
});

test('GET /api/sinmaps/geojson/0 → FeatureCollection de usinas', async () => {
  const { status, body } = await getJson('/api/sinmaps/geojson/0');
  assert.equal(status, 200);
  assert.equal(body.type, 'FeatureCollection');
  const features = body.features as unknown[];
  assert.ok(Array.isArray(features) && features.length > 0);
});

test('GET /api/sinmaps/table/1?limit=5 → linhas coerentes com o limite', async () => {
  const { status, body } = await getJson('/api/sinmaps/table/1?limit=5');
  assert.equal(status, 200);
  assert.equal(body.tableId, 1);
  assert.equal(body.limit, 5);
  assert.ok(Number(body.totalCount) > 0);
  const rows = body.rows as unknown[];
  assert.ok(Array.isArray(rows) && rows.length > 0 && rows.length <= 5);
  const fields = body.fields as unknown[];
  assert.ok(Array.isArray(fields) && fields.length > 0);
});

test('GET /api/etanoldutos/pipelines → corredores Infra S.A. em GeoJSON', async () => {
  const { status, body } = await getJson('/api/etanoldutos/pipelines');
  assert.equal(status, 200);
  assert.equal(body.type, 'FeatureCollection');
  const features = body.features as unknown[];
  assert.ok(Array.isArray(features) && features.length > 0);
});

test('GET /api/etanoldutos/terminals → terminais ANP filtrados (Point)', async () => {
  const { status, body } = await getJson('/api/etanoldutos/terminals');
  assert.equal(status, 200);
  assert.equal(body.type, 'FeatureCollection');
  const features = body.features as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(features) && features.length > 0);
  const geometry = features[0].geometry as Record<string, unknown>;
  assert.equal(geometry.type, 'Point');
});

test('GET /api/etanoldutos/plants → usinas de etanol ANP (Point)', async () => {
  const { status, body } = await getJson('/api/etanoldutos/plants');
  assert.equal(status, 200);
  assert.equal(body.type, 'FeatureCollection');
  const features = body.features as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(features) && features.length > 0);
  const geometry = features[0].geometry as Record<string, unknown>;
  assert.equal(geometry.type, 'Point');
});

test('POST /api/mcp tools/call get_sinmaps_counts → contagens reais do SINDAT', async () => {
  const res = await fetch(`${fx.baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'get_sinmaps_counts', arguments: {} },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  const result = body.result as Record<string, unknown>;
  const structured = result.structuredContent as Record<string, unknown>;
  const layers = structured.layers as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(layers) && layers.length > 0);
});

test('POST /api/vuc/validate → veredito VUC com checks (HTTP 200 ou 207)', async () => {
  const res = await fetch(`${fx.baseUrl}/api/vuc/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(300_000),
  });
  const body = (await res.json()) as Record<string, unknown>;
  assert.ok([200, 207].includes(res.status), `status inesperado: ${res.status}`);
  assert.ok(
    ['VUC_PASS', 'VUC_REJECT', 'VUC_PARTIAL'].includes(String(body.verdict)),
    `verdict inesperado: ${String(body.verdict)}`
  );
  const checks = body.checks as unknown[];
  assert.ok(Array.isArray(checks) && checks.length > 0);
  assert.ok(Number(body.totalChecks) > 0);
});
