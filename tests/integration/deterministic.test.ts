/**
 * Integração HTTP — Fase 1 (§3.1 + partes determinísticas de §3.4).
 *
 * Rotas sem upstream externo (ou com degradação oficial tipada), exercitadas
 * via fetch real contra o app real. Zero mock de rede.
 *
 * Esta suíte é o gate rápido do CI: NÃO depende do repo irmão
 * energy-data-br nem de SQLite. Os casos que exigem o ETL real vivem em
 * `ons-live.test.ts` (estado "edb no ar") e `fallback.test.ts` (estado
 * "edb fora", que já prova o 502 tipado de /energy-data-br/*). Aqui o ETL
 * fica deliberadamente fora do ar (porta morta), então status → 502.
 *
 * Env é fixado ANTES do import de server.ts (import dinâmico dentro do
 * `before`), porque REQUIRE_API_AUTH/Qwen/SINtegre são lidos em runtime.
 *
 * Executar: npm run test:integration:fast
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { findFreePort } from '../helpers/edbFixture.ts';
import type { TestServerFixture } from '../helpers/httpServer.ts';

let fx: TestServerFixture;

before(async () => {
  delete process.env.QWEN_API_URL;
  delete process.env.QWEN_API_KEY;
  delete process.env.ONS_SINTEGRE_USERNAME;
  delete process.env.ONS_SINTEGRE_PASSWORD;
  delete process.env.ONS_ARCGIS_TOKEN;
  const deadPort = await findFreePort();
  process.env.ENERGY_DATA_BR_BASE_URL = `http://127.0.0.1:${deadPort}`;
  process.env.ENERGY_DATA_BR_MODE = 'hybrid';
  const { startTestServer } = await import('../helpers/httpServer.ts');
  fx = await startTestServer();
});

after(async () => {
  await fx?.close();
});

async function getJson(p: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${fx.baseUrl}${p}`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function postJson(
  p: string,
  payload: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${fx.baseUrl}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

test('GET /api/assistant/status degradado sem Qwen configurado', async () => {
  const { status, body } = await getJson('/api/assistant/status');
  assert.equal(status, 200);
  assert.equal(body.configured, false);
  assert.equal(body.errorCode, 'QWEN_UPSTREAM_UNAVAILABLE');
  assert.equal(body.protocol, 'JSON-RPC 2.0');
  assert.ok(Number(body.toolCount) > 0, 'toolCount deve ser > 0');
  assert.equal(typeof body.hint, 'string');
});

test('GET /api/ons/apis lista o catálogo de 12 APIs', async () => {
  const { status, body } = await getJson('/api/ons/apis');
  assert.equal(status, 200);
  assert.equal(body.sintegreConfigured, false);
  const apis = body.apis as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(apis));
  assert.equal(apis.length, 12);
  const slugs = apis.map((a) => String(a.slug));
  for (const expected of ['Carga', 'EnergiaAgora', 'Hidrologia', 'ApurTransmissao']) {
    assert.ok(slugs.includes(expected), `catálogo deve conter ${expected}`);
  }
  for (const api of apis) {
    assert.equal(typeof api.name, 'string');
    assert.ok(['public_live', 'sintegre_auth'].includes(String(api.accessMode)));
  }
});

test('POST probe com slug inválido (>40 chars) → 400 INVALID_API_SLUG', async () => {
  const { status, body } = await postJson(`/api/ons/apis/${'x'.repeat(41)}/probe`, {});
  assert.equal(status, 400);
  assert.equal(body.code, 'INVALID_API_SLUG');
});

test('POST probe com slug desconhecido → 404 API_NOT_FOUND', async () => {
  const { status, body } = await postJson('/api/ons/apis/ApiQueNaoExiste/probe', {});
  assert.equal(status, 404);
  assert.equal(body.code, 'API_NOT_FOUND');
});

test('POST probe SINtegre sem credenciais → 401 SINTEGRE_CREDENTIALS_REQUIRED', async () => {
  const { status, body } = await postJson('/api/ons/apis/ApurTransmissao/probe', {});
  assert.equal(status, 401);
  assert.equal(body.code, 'SINTEGRE_CREDENTIALS_REQUIRED');
  assert.equal(body.ok, false);
  assert.equal(body.slug, 'ApurTransmissao');
});

test('GET /api/energy-data-br/status sem edb no ar → 502 ok=false com error', async () => {
  const { status, body } = await getJson('/api/energy-data-br/status');
  assert.equal(status, 502);
  assert.equal(body.ok, false);
  assert.equal(body.configured, true);
  assert.equal(body.mode, 'hybrid');
  assert.equal(typeof body.error, 'string');
});

test('GET /api/energy-data-br/carga-serie com área inválida → 400 INVALID_QUERY', async () => {
  const { status, body } = await getJson('/api/energy-data-br/carga-serie?area=XX');
  assert.equal(status, 400);
  assert.equal(body.code, 'INVALID_QUERY');
});

test('GET /api/energy-data-br/carga-serie válida sem edb → 502 ENERGY_DATA_BR_UNAVAILABLE', async () => {
  const { status, body } = await getJson('/api/energy-data-br/carga-serie?area=S');
  assert.equal(status, 502);
  assert.equal(body.code, 'ENERGY_DATA_BR_UNAVAILABLE');
});

test('POST /api/assistant/qwen com body inválido → 400 INVALID_PROMPT', async () => {
  const { status, body } = await postJson('/api/assistant/qwen', {});
  assert.equal(status, 400);
  assert.equal(body.code, 'INVALID_PROMPT');
});

test('POST /api/assistant/qwen sem Qwen configurado → 503 QWEN_UPSTREAM_UNAVAILABLE', async () => {
  const { status, body } = await postJson('/api/assistant/qwen', { prompt: 'Olá' });
  assert.equal(status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'QWEN_UPSTREAM_UNAVAILABLE');
});

test('POST /api/mcp initialize + tools/list expõe as 6 ferramentas do grid', async () => {
  const init = await postJson('/api/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(init.status, 200);
  const initResult = init.body.result as Record<string, unknown>;
  assert.equal(initResult.protocolVersion, '2024-11-05');

  const list = await postJson('/api/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.status, 200);
  const tools = (list.body.result as Record<string, unknown>).tools as Array<
    Record<string, unknown>
  >;
  assert.ok(Array.isArray(tools));
  const names = tools.map((t) => String(t.name));
  assert.equal(names.length, 6);
  for (const expected of [
    'search_global_infra_and_places',
    'get_ons_realtime_balance',
    'get_ons_solar_capacity',
    'get_sinmaps_counts',
    'get_sintegre_api_status',
    'run_vuc_validation',
  ]) {
    assert.ok(names.includes(expected), `tools/list deve conter ${expected}`);
  }
});

test('POST /api/mcp com método desconhecido → 400 JSON-RPC -32600', async () => {
  const { status, body } = await postJson('/api/mcp', {
    jsonrpc: '2.0',
    id: 3,
    method: 'metodo/inexistente',
  });
  assert.equal(status, 400);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, -32600);
});

test('POST /api/mcp tools/call sem nome → 400 JSON-RPC -32602', async () => {
  const { status, body } = await postJson('/api/mcp', {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {},
  });
  assert.equal(status, 400);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, -32602);
});

test('POST /api/mcp tools/call get_sintegre_api_status (determinístico, sem rede)', async () => {
  const { status, body } = await postJson('/api/mcp', {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'get_sintegre_api_status', arguments: {} },
  });
  assert.equal(status, 200);
  const result = body.result as Record<string, unknown>;
  const structured = result.structuredContent as Record<string, unknown>;
  assert.equal(structured.sintegreConfigured, false);
  assert.equal(structured.totalApis, 12);
});

test('Validações de query → 400 INVALID_QUERY (smart, oim, carga, ckan)', async () => {
  const cases = [
    '/api/search/smart?q=a',
    '/api/search/smart?q=Itaipu&mode=invalido',
    '/api/oim/search?q=a',
    `/api/oim/search?q=${'a'.repeat(101)}`,
    '/api/ons/carga?cod_areacarga=XX',
    '/api/ons/carga?cod_areacarga=SECO&days=99',
    '/api/ons/ckan/packages?rows=99',
  ];
  for (const p of cases) {
    const { status, body } = await getJson(p);
    assert.equal(status, 400, `${p} deve responder 400`);
    assert.equal(body.code, 'INVALID_QUERY', `${p} deve responder INVALID_QUERY`);
  }
});

test('Validações SINDAT → 400 tipado (layer, table, query de tabela)', async () => {
  const layer = await getJson('/api/sinmaps/geojson/9');
  assert.equal(layer.status, 400);
  assert.equal(layer.body.code, 'INVALID_LAYER_ID');

  const table = await getJson('/api/sinmaps/table/99');
  assert.equal(table.status, 400);
  assert.equal(table.body.code, 'INVALID_TABLE_ID');

  const tableQuery = await getJson('/api/sinmaps/table/1?limit=999');
  assert.equal(tableQuery.status, 400);
  assert.equal(tableQuery.body.code, 'INVALID_QUERY');
});

test('Rate limit geral: rajada em /api/health → 429 RATE_LIMITED', async () => {
  let limitedBody: Record<string, unknown> | null = null;
  let retryAfter: string | null = null;
  for (let i = 0; i < 140 && !limitedBody; i++) {
    const res = await fetch(`${fx.baseUrl}/api/health`);
    if (res.status === 429) {
      retryAfter = res.headers.get('retry-after');
      limitedBody = (await res.json()) as Record<string, unknown>;
    } else {
      await res.arrayBuffer();
    }
  }
  assert.ok(limitedBody, 'a rajada deve disparar o rate limiter geral (120/min)');
  assert.equal(limitedBody.code, 'RATE_LIMITED');
  assert.equal(limitedBody.status, 429);
  assert.ok(retryAfter && Number(retryAfter) >= 1, 'Retry-After deve ser >= 1');
});
