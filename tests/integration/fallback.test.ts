/**
 * Integração HTTP — Fase 1 (§3.2, fallback).
 *
 * Processo próprio SEM energy-data-br no ar (porta morta): o app precisa
 * cair para o ONS ao vivo e rotular a origem. Cache vazio no boot garante
 * que o fallback é exercitado de verdade. Zero mock.
 *
 * Executar: npm run test:integration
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
  const deadPort = await findFreePort();
  process.env.ENERGY_DATA_BR_BASE_URL = `http://127.0.0.1:${deadPort}`;
  process.env.ENERGY_DATA_BR_MODE = 'hybrid';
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

test('GET /api/energy-data-br/status com edb fora → 502 ok=false com error', async () => {
  const { status, body } = await getJson('/api/energy-data-br/status');
  assert.equal(status, 502);
  assert.equal(body.ok, false);
  assert.equal(typeof body.error, 'string');
});

test('GET /api/ons/energia-agora sem edb → dataSource ons-live, fallbackUsed=true', async () => {
  const { status, body } = await getJson('/api/ons/energia-agora');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'ons-live');
  assert.equal(body.fallbackUsed, true);
  const series = body.series as unknown[];
  assert.ok(Array.isArray(series) && series.length > 0);
  assert.ok(String(body.sourceUrl).includes('ons-aws-prod-opendata.s3.amazonaws.com'));
});

test('GET /api/ons/hidrologia sem edb → EAR ao vivo do S3 ONS', async () => {
  const { status, body } = await getJson('/api/ons/hidrologia');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'ons-live');
  assert.equal(body.fallbackUsed, true);
  const earSeries = body.earSeries as unknown[];
  assert.ok(Array.isArray(earSeries) && earSeries.length > 0);
  assert.ok(String(body.earSourceUrl).includes('ons-aws-prod-opendata.s3.amazonaws.com'));
  const reservoirs = body.reservoirsGeoJson as { features?: unknown[] };
  assert.ok((reservoirs.features ?? []).length > 0);
});

test('GET /api/ons/capacidade-solar sem edb → CSV ao vivo do ONS', async () => {
  const { status, body } = await getJson('/api/ons/capacidade-solar');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'ons-live');
  assert.equal(body.fallbackUsed, true);
  assert.ok(Number(body.ufvUnits) > 0);
  assert.ok(Number(body.ufvMw) > 0);
});

test('GET /api/energy-data-br/carga-serie sem edb → 502 ENERGY_DATA_BR_UNAVAILABLE', async () => {
  const { status, body } = await getJson('/api/energy-data-br/carga-serie?area=S');
  assert.equal(status, 502);
  assert.equal(body.code, 'ENERGY_DATA_BR_UNAVAILABLE');
});

test('GET /api/energy-data-br/capacidade sem edb → 502 ENERGY_DATA_BR_UNAVAILABLE', async () => {
  const { status, body } = await getJson('/api/energy-data-br/capacidade');
  assert.equal(status, 502);
  assert.equal(body.code, 'ENERGY_DATA_BR_UNAVAILABLE');
});
