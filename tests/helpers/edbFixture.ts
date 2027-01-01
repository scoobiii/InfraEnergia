/**
 * Fixture do energy-data-br REAL para testes de integração (zero mock).
 *
 * Copia o SQLite de produção do workspace para um diretório temporário,
 * sobe `python3 -m energy_data_br.cli serve` em porta efêmera com cwd no
 * diretório temporário (o server.py resolve `energy-data-br.sqlite` pelo
 * cwd) e expõe a base URL. O banco original nunca é tocado.
 *
 * Variáveis opcionais:
 *   EDB_DIR          caminho do repo energy-data-br (default: ../energy-data-br)
 *   EDB_SOURCE_DB    caminho do SQLite fonte (default: <EDB_DIR>/energy-data-br.sqlite)
 *   PYTHON           interpretador Python (default: python3)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface EdbFixture {
  baseUrl: string;
  port: number;
  dir: string;
  stop: () => Promise<void>;
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Não foi possível reservar uma porta efêmera.'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function resolveEdbDir(): string {
  if (process.env.EDB_DIR) return path.resolve(process.env.EDB_DIR);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const infraRoot = path.resolve(here, '../..');
  return path.join(path.resolve(infraRoot, '..'), 'energy-data-br');
}

function runToExit(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Comando falhou (${code}): ${cmd} ${args.join(' ')}`));
    });
  });
}

async function waitForOk(url: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`energy-data-br não respondeu em ${url} (${lastError})`);
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill('SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  });
}

export async function startEdbFixture(opts: { sync?: boolean } = {}): Promise<EdbFixture> {
  const edbDir = resolveEdbDir();
  const sourceDb = process.env.EDB_SOURCE_DB || path.join(edbDir, 'energy-data-br.sqlite');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'edb-fixture-'));
  const dbCopy = path.join(dir, 'energy-data-br.sqlite');

  const python = process.env.PYTHON || 'python3';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH
      ? `${edbDir}${path.delimiter}${process.env.PYTHONPATH}`
      : edbDir,
  };

  const edbPackageExists = existsSync(path.join(edbDir, 'energy_data_br', 'cli.py'));
  if (!edbPackageExists) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `Código do energy-data-br não encontrado em ${edbDir}. ` +
        'Clone scoobiii/energy-data-br ao lado do InfraEnergia (../energy-data-br) ou defina EDB_DIR.'
    );
  }

  // O SQLite NÃO é versionado: se não houver banco fonte (ex.: CI com
  // checkout limpo), cria um temporário via sync-cobertura real do ONS.
  const mustSync = opts.sync || !existsSync(sourceDb);
  if (existsSync(sourceDb)) {
    cpSync(sourceDb, dbCopy);
  }
  if (mustSync) {
    await runToExit(
      python,
      ['-m', 'energy_data_br.cli', 'sync-cobertura', '--dataset', 'all', '--db', dbCopy],
      { cwd: edbDir, env }
    );
  }

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    python,
    ['-m', 'energy_data_br.cli', 'serve', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2_000);
  });
  try {
    await waitForOk(`${baseUrl}/cobertura/capacidade`, 60_000);
  } catch (err) {
    await stopChild(child);
    rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `Falha ao subir o fixture do energy-data-br: ${err instanceof Error ? err.message : String(err)}\n${stderrTail}`
    );
  }

  return {
    baseUrl,
    port,
    dir,
    stop: async () => {
      await stopChild(child);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
