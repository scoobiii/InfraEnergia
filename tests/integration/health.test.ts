/**
 * Integração HTTP — Fase 0: sobe o app real em porta efêmera e exercita
 * rotas determinísticas via fetch real (sem mock, sem upstream de rede).
 *
 * Executar: RUN_SERVER=false NODE_ENV=production npx tsx --test tests/integration/health.test.ts
 * ou via `npm run test:integration`.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startTestServer, type TestServerFixture } from '../helpers/httpServer.ts';

let fx: TestServerFixture;

before(async () => {
  fx = await startTestServer();
});

after(async () => {
  await fx?.close();
});

test('GET /api/health responde ok com bloco energyDataBr e hosts da allowlist', async () => {
  const res = await fetch(`${fx.baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.nominatimPolicy, 'explicit_submit_only_1rps_queue');

  const edb = body.energyDataBr as Record<string, unknown>;
  assert.ok(edb, 'health deve expor o bloco energyDataBr');
  assert.equal(typeof edb.configured, 'boolean');
  assert.ok(['hybrid', 'energy-data-br', 'direct'].includes(String(edb.mode)));

  const hosts = body.allowedHosts as string[];
  assert.ok(Array.isArray(hosts));
  assert.ok(hosts.includes('sig.ons.org.br'));
  assert.ok(hosts.includes('apicarga.ons.org.br'));
  assert.ok(!hosts.includes('127.0.0.1'), 'loopback não deve entrar na allowlist pública');

  assert.equal(typeof body.timestamp, 'string');
  assert.ok(!Number.isNaN(Date.parse(String(body.timestamp))));
});

test('GET /api/rota-inexistente retorna 404 JSON tipado (não HTML)', async () => {
  const res = await fetch(`${fx.baseUrl}/api/rota-que-nao-existe`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, 'API_ROUTE_NOT_FOUND');
  assert.equal(body.status, 404);
  assert.equal(typeof body.error, 'string');
});
