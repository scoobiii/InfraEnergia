#!/usr/bin/env node
/**
 * Smoke automatizado pós-deploy (Fase 2 do plano de testes) — zero mock.
 *
 * Sobe o energy-data-br real (cópia temporária do SQLite) e o InfraEnergia
 * em modo produção, exercita as rotas críticas via HTTP real, derruba o
 * edb e comprova o fallback ONS ao vivo. Imprime tabela
 * rota → status → dataSource → ms e sai com código ≠ 0 na primeira falha.
 *
 * Uso:
 *   node scripts/smoke.mjs            # sobe, testa, derruba (gate <60s)
 *   node scripts/smoke.mjs --keep-up  # deixa os serviços no ar (8000/3100)
 *
 * Requer: dist/ buildado (npm run build) e ../energy-data-br ao lado do
 * repo (ou EDB_DIR/EDB_SOURCE_DB). Respeita PYTHON (default python3).
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const keepUp = process.argv.includes('--keep-up');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const edbDir = process.env.EDB_DIR
  ? path.resolve(process.env.EDB_DIR)
  : path.join(path.resolve(root, '..'), 'energy-data-br');
const python = process.env.PYTHON || 'python3';

const results = [];
let children = [];
let tmpDir = null;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr !== 'string' ? addr.port : null;
      srv.close(() => (port ? resolve(port) : reject(new Error('sem porta livre'))));
    });
  });
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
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

async function waitForOk(url, timeoutMs = 90_000) {
  const started = Date.now();
  let last = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`serviço não respondeu em ${url} (${last})`);
}

async function check(label, url, validate) {
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    const body = await res.json().catch(() => ({}));
    const ms = Date.now() - started;
    const verdict = validate(res.status, body);
    const ok = verdict === true;
    results.push({ label, status: res.status, dataSource: body.dataSource ?? '—', ms, ok, detail: ok ? '' : String(verdict) });
    if (!ok) throw new Error(`${label}: ${String(verdict)}`);
  } catch (err) {
    if (!results.some((r) => r.label === label)) {
      results.push({ label, status: 'ERR', dataSource: '—', ms: Date.now() - started, ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
    throw err;
  }
}

function printTable() {
  console.log('\nSMOKE — InfraEnergia + energy-data-br (rede real, zero mock)');
  console.log('rota'.padEnd(44), 'status'.padEnd(7), 'dataSource'.padEnd(16), 'ms'.padStart(7), '  resultado');
  console.log('-'.repeat(92));
  for (const r of results) {
    console.log(
      r.label.padEnd(44),
      String(r.status).padEnd(7),
      String(r.dataSource).padEnd(16),
      String(r.ms).padStart(7),
      r.ok ? 'OK' : `FALHOU — ${r.detail}`
    );
  }
}

async function main() {
  const sourceDb = process.env.EDB_SOURCE_DB || path.join(edbDir, 'energy-data-br.sqlite');
  if (!existsSync(path.join(root, 'dist', 'index.html'))) {
    throw new Error('dist/ ausente — rode `npm run build` antes do smoke.');
  }
  if (!existsSync(path.join(edbDir, 'energy_data_br', 'cli.py'))) {
    throw new Error(
      `Código do energy-data-br não encontrado em ${edbDir}. ` +
        'Clone scoobiii/energy-data-br ao lado do InfraEnergia (../energy-data-br) ou defina EDB_DIR.'
    );
  }

  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'edb-smoke-'));
  const tmpDb = path.join(tmpDir, 'energy-data-br.sqlite');
  if (existsSync(sourceDb)) {
    cpSync(sourceDb, tmpDb);
  } else {
    // SQLite não é versionado: em checkout limpo (CI), cria via sync real do ONS.
    console.log('SQLite do edb ausente — sincronizando cobertura real do ONS (pode levar ~30s)...');
    await new Promise((resolve, reject) => {
      const sync = spawn(
        python,
        ['-m', 'energy_data_br.cli', 'sync-cobertura', '--dataset', 'all', '--db', tmpDb],
        { cwd: edbDir, env: { ...process.env, PYTHONPATH: edbDir }, stdio: 'inherit' }
      );
      sync.once('error', reject);
      sync.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`sync-cobertura falhou (${code})`))
      );
    });
  }

  const edbPort = keepUp ? 8000 : await findFreePort();
  const appPort = keepUp ? 3100 : await findFreePort();
  const edbBase = `http://127.0.0.1:${edbPort}`;
  const appBase = `http://127.0.0.1:${appPort}`;

  const edbChild = spawn(
    python,
    ['-m', 'energy_data_br.cli', 'serve', '--host', '127.0.0.1', '--port', String(edbPort)],
    {
      cwd: tmpDir,
      env: { ...process.env, PYTHONPATH: edbDir },
      detached: true,
      stdio: 'ignore',
    }
  );
  children.push(edbChild);
  await waitForOk(`${edbBase}/cobertura/capacidade`);

  const appChild = spawn('npx', ['tsx', 'server.ts'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(appPort),
      ENERGY_DATA_BR_BASE_URL: edbBase,
      ENERGY_DATA_BR_MODE: 'hybrid',
    },
    detached: true,
    stdio: 'ignore',
  });
  children.push(appChild);
  await waitForOk(`${appBase}/api/health`);

  await check('GET /api/health', `${appBase}/api/health`, (s, b) =>
    s === 200 && b.ok === true && b.energyDataBr?.configured === true
      ? true
      : 'health sem ok/energyDataBr.configured'
  );
  await check('GET /api/energy-data-br/status', `${appBase}/api/energy-data-br/status`, (s, b) =>
    s === 200 && b.ok === true ? true : 'status do edb não-ok'
  );
  await check('GET /api/ons/energia-agora (edb)', `${appBase}/api/ons/energia-agora`, (s, b) =>
    s === 200 && b.dataSource === 'energy-data-br' && Array.isArray(b.series) && b.series.length > 0
      ? true
      : `esperado dataSource=energy-data-br com séries, veio ${b.dataSource ?? s}`
  );
  await check('GET /api/ons/hidrologia (edb)', `${appBase}/api/ons/hidrologia`, (s, b) =>
    s === 200 &&
    b.dataSource === 'energy-data-br' &&
    Array.isArray(b.earSeries) &&
    b.earSeries.length > 0 &&
    (b.reservoirsGeoJson?.features?.length ?? 0) > 0
      ? true
      : 'hidrologia sem EAR/reservatórios do edb'
  );
  await check('GET /api/ons/capacidade-solar (edb)', `${appBase}/api/ons/capacidade-solar`, (s, b) =>
    s === 200 && b.dataSource === 'energy-data-br' && Number(b.ufvUnits) > 0
      ? true
      : 'capacidade solar sem UFV do edb'
  );
  await check('GET /api/ons/carga?SECO&days=2', `${appBase}/api/ons/carga?cod_areacarga=SECO&days=2`, (s, b) =>
    s === 200 && Array.isArray(b.verificada) && b.verificada.length > 0
      ? true
      : 'carga SECO sem verificada'
  );
  await check('GET /api/ons/ckan/packages?rows=5', `${appBase}/api/ons/ckan/packages?rows=5`, (s, b) =>
    s === 200 && Number(b.count) > 0 ? true : 'CKAN sem pacotes'
  );
  await check('GET /api/sinmaps/summary', `${appBase}/api/sinmaps/summary`, (s, b) =>
    s === 200 && Array.isArray(b.layers) && b.layers.length > 0 ? true : 'SINDAT summary vazio'
  );
  await check('GET /api/oim/tilejson', `${appBase}/api/oim/tilejson`, (s, b) =>
    s === 200 && b.tilejson && Array.isArray(b.tilejson.tiles) ? true : 'tilejson ausente'
  );

  // Fallback: derruba SÓ o edb e comprova o ONS ao vivo.
  await stopChild(edbChild);
  children = children.filter((c) => c !== edbChild);
  // O app em produção cacheia o balanço (TTL 10min): para comprovar o
  // fallback de verdade, sobe um app NOVO (cache vazio) sem o edb no ar.
  await stopChild(appChild);
  children = children.filter((c) => c !== appChild);
  const appPort2 = keepUp ? appPort : await findFreePort();
  const appBase2 = `http://127.0.0.1:${appPort2}`;
  const appChild2 = spawn('npx', ['tsx', 'server.ts'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(appPort2),
      ENERGY_DATA_BR_BASE_URL: edbBase,
      ENERGY_DATA_BR_MODE: 'hybrid',
    },
    detached: true,
    stdio: 'ignore',
  });
  children.push(appChild2);
  await waitForOk(`${appBase2}/api/health`);
  await check('GET /api/ons/energia-agora (fallback)', `${appBase2}/api/ons/energia-agora`, (s, b) =>
    s === 200 && b.dataSource === 'ons-live' && b.fallbackUsed === true
      ? true
      : `esperado fallback ons-live, veio dataSource=${b.dataSource} fallbackUsed=${b.fallbackUsed}`
  );
  await check('GET /api/rota-que-nao-existe', `${appBase2}/api/rota-que-nao-existe`, (s, b) =>
    s === 404 && b.code === 'API_ROUTE_NOT_FOUND' ? true : '404 tipado ausente'
  );

  console.log(`\nSmoke OK: ${results.length}/${results.length} verificações em edb:${edbPort} app:${appPort}`);
  if (keepUp) {
    console.log(`Serviços mantidos no ar (--keep-up): app=${appBase} edb=${edbBase} (edb derrubado p/ o teste de fallback)`);
  }
}

main()
  .catch((err) => {
    console.error(`\nSmoke FALHOU: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    printTable();
    if (!keepUp) {
      for (const child of children) await stopChild(child);
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    }
  });
