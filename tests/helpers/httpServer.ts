/**
 * Fixture HTTP para testes de integração (Fase 0 do plano de testes).
 *
 * Sobe o app real (`createApp()` de server.ts) em porta efêmera e expõe a
 * base URL para `fetch` real — sem mock de rede. O chamador é responsável
 * por `close()` no teardown.
 *
 * Uso:
 *   const fx = await startTestServer();
 *   const res = await fetch(`${fx.baseUrl}/api/health`);
 *   await fx.close();
 */
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../server.ts';

export interface TestServerFixture {
  baseUrl: string;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

export async function startTestServer(): Promise<TestServerFixture> {
  if (!process.env.BETTER_AUTH_SECRET || process.env.BETTER_AUTH_SECRET.trim().length < 32) {
    process.env.BETTER_AUTH_SECRET = crypto.randomBytes(32).toString('hex');
  }
  if (!process.env.SQLITE_DB_PATH) {
    process.env.SQLITE_DB_PATH = path.join(
      os.tmpdir(),
      `openinframap-int-${process.pid}.sqlite`
    );
  }
  const app = await createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Não foi possível determinar a porta efêmera do servidor de teste.');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // fetch keep-alive pode segurar o close; encerra conexões ociosas.
        server.closeIdleConnections?.();
      }),
  };
}
