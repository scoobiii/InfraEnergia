/**
 * Integração HTTP — Fase 1 (§3.1, auth).
 *
 * REQUIRE_API_AUTH é lido como constante no boot do server.ts; por isso este
 * arquivo roda em processo próprio e fixa a env ANTES do import dinâmico.
 * Sem mock: nenhuma chamada usa token — apenas a ausência dele.
 *
 * Executar: npm run test:integration
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { findFreePort } from '../helpers/edbFixture.ts';
import type { TestServerFixture } from '../helpers/httpServer.ts';

let fx: TestServerFixture;

before(async () => {
  process.env.REQUIRE_API_AUTH = 'true';
  delete process.env.QWEN_API_URL;
  delete process.env.QWEN_API_KEY;
  delete process.env.ONS_SINTEGRE_USERNAME;
  delete process.env.ONS_SINTEGRE_PASSWORD;
  const deadPort = await findFreePort();
  process.env.ENERGY_DATA_BR_BASE_URL = `http://127.0.0.1:${deadPort}`;
  process.env.ENERGY_DATA_BR_MODE = 'hybrid';
  const { startTestServer } = await import('../helpers/httpServer.ts');
  fx = await startTestServer();
});

after(async () => {
  await fx?.close();
  delete process.env.REQUIRE_API_AUTH;
});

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

test('GET /api/health continua público com REQUIRE_API_AUTH=true', async () => {
  const res = await fetch(`${fx.baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.requireApiAuth, true);
});

test('POST /api/mcp sem Authorization → 401 AUTH_REQUIRED', async () => {
  const { status, body } = await postJson('/api/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  assert.equal(status, 401);
  assert.equal(body.code, 'AUTH_REQUIRED');
});

test('POST /api/vuc/validate sem Authorization → 401 AUTH_REQUIRED', async () => {
  const { status, body } = await postJson('/api/vuc/validate', {});
  assert.equal(status, 401);
  assert.equal(body.code, 'AUTH_REQUIRED');
});

test('POST /api/assistant/qwen sem Authorization → 401 AUTH_REQUIRED', async () => {
  const { status, body } = await postJson('/api/assistant/qwen', { prompt: 'Olá' });
  assert.equal(status, 401);
  assert.equal(body.code, 'AUTH_REQUIRED');
});

test('POST /api/ons/apis/:slug/probe sem Authorization → 401 AUTH_REQUIRED', async () => {
  const { status, body } = await postJson('/api/ons/apis/Carga/probe', {});
  assert.equal(status, 401);
  assert.equal(body.code, 'AUTH_REQUIRED');
});
