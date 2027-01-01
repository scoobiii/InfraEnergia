import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import type { ApiAccessMode } from '../shared/onsCatalog.ts';
import {
  buildDeterministicAssetDocId,
  clampStr,
  sanitizeApiHistoryPayload,
  sanitizeArea,
  sanitizeDays,
  sanitizeLayerPrefs,
  sanitizeSavedAssetPayload,
  sanitizeSearchHistoryPayload,
  sanitizeTab,
  sanitizeVoltageFilter,
  type SessionTabId,
  type SubsystemCode,
  type VoltageFilterId,
} from '../lib/sessionValidation.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type DatabaseEngine = 'sqlite' | 'postgresql';

export interface AppDatabaseHandle {
  engine: DatabaseEngine;
  label: string;
  sqlite?: DatabaseSync;
  pgPool?: Pool;
  close: () => Promise<void>;
}

export interface StoredUserPreferences {
  ownerId: string;
  displayName: string;
  email: string;
  photoURL?: string;
  lastTab: SessionTabId;
  preferredArea: SubsystemCode;
  preferredDays: 3 | 7 | 14;
  voltageFilter: VoltageFilterId;
  sintegreUsernameHint: string;
  layerPrefs: Record<string, boolean>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface StoredApiHistoryItem {
  id: string;
  ownerId: string;
  apiSlug: string;
  accessMode: ApiAccessMode;
  ok: boolean;
  httpStatus: number;
  code: string;
  latencyMs: number;
  recordCount: number | null;
  sourceUrl: string;
  message: string;
  createdAtMs: number;
}

export interface StoredSavedAssetItem {
  id: string;
  ownerId: string;
  sourceLabel: string;
  title: string;
  subtitle: string;
  equipmentCode: string;
  voltageKv: number | null;
  createdAtMs: number;
}

export interface StoredSearchHistoryItem {
  id: string;
  ownerId: string;
  scope: 'ckan' | 'sinmaps';
  query: string;
  resultCount: number;
  createdAtMs: number;
}

const DEFAULT_LAYER_PREFS: Record<string, boolean> = {
  ons0: true,
  ons1: true,
  ons2: true,
  ons3: true,
  reservoirs: true,
  oimPower: true,
  oimTelecom: false,
  oimPetroleum: false,
  oimWater: false,
  oimEthanolPipelines: true,
  oimEthanolPlants: false,
};

export function resolveSqliteFilePath(envPath = process.env.SQLITE_DB_PATH): string {
  const configured = (envPath || '').trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.resolve(__dirname, '../../data/infraenergia.sqlite');
}

export function isPostgresUrl(url: string | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim().toLowerCase();
  return trimmed.startsWith('postgres://') || trimmed.startsWith('postgresql://');
}

let activeDb: AppDatabaseHandle | null = null;

export function createAppDatabase(options?: {
  databaseUrl?: string;
  sqlitePath?: string;
}): AppDatabaseHandle {
  const dbUrl = (options?.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (isPostgresUrl(dbUrl)) {
    const pgPool = new Pool({
      connectionString: dbUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
    });
    return {
      engine: 'postgresql',
      label: 'PostgreSQL (DATABASE_URL)',
      pgPool,
      close: async () => {
        await pgPool.end();
      },
    };
  }

  const sqlitePath = options?.sqlitePath ?? resolveSqliteFilePath();
  if (sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  }
  const sqlite = new DatabaseSync(sqlitePath);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  return {
    engine: 'sqlite',
    label: sqlitePath === ':memory:' ? 'SQLite (memory)' : `SQLite WAL (${path.basename(sqlitePath)})`,
    sqlite,
    close: async () => {
      sqlite.close();
    },
  };
}

export function getAppDatabase(): AppDatabaseHandle {
  if (!activeDb) {
    activeDb = createAppDatabase();
  }
  return activeDb;
}

const SQLITE_DOMAIN_DDL = `
CREATE TABLE IF NOT EXISTS user_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  last_tab TEXT NOT NULL DEFAULT 'map',
  preferred_area TEXT NOT NULL DEFAULT 'SECO',
  preferred_days INTEGER NOT NULL DEFAULT 7,
  voltage_filter TEXT NOT NULL DEFAULT 'all',
  sintegre_username_hint TEXT NOT NULL DEFAULT '',
  layer_prefs_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_history (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  api_slug TEXT NOT NULL,
  access_mode TEXT NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER NOT NULL,
  code TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  record_count INTEGER,
  source_url TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_history_owner_created ON api_history(owner_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS saved_assets (
  owner_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  source_label TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  equipment_code TEXT NOT NULL DEFAULT '',
  voltage_kv REAL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS idx_saved_assets_owner_created ON saved_assets(owner_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS search_history (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  query TEXT NOT NULL,
  result_count INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_history_owner_created ON search_history(owner_id, created_at_ms DESC);
`;

const POSTGRES_DOMAIN_DDL = `
CREATE TABLE IF NOT EXISTS user_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  last_tab TEXT NOT NULL DEFAULT 'map',
  preferred_area TEXT NOT NULL DEFAULT 'SECO',
  preferred_days INTEGER NOT NULL DEFAULT 7,
  voltage_filter TEXT NOT NULL DEFAULT 'all',
  sintegre_username_hint TEXT NOT NULL DEFAULT '',
  layer_prefs_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_history (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  api_slug TEXT NOT NULL,
  access_mode TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  http_status INTEGER NOT NULL,
  code TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  record_count INTEGER,
  source_url TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_history_owner_created ON api_history(owner_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS saved_assets (
  owner_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  source_label TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  equipment_code TEXT NOT NULL DEFAULT '',
  voltage_kv DOUBLE PRECISION,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS idx_saved_assets_owner_created ON saved_assets(owner_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS search_history (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  query TEXT NOT NULL,
  result_count INTEGER NOT NULL,
  created_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_history_owner_created ON search_history(owner_id, created_at_ms DESC);
`;

export async function runDomainMigrations(db: AppDatabaseHandle): Promise<void> {
  if (db.engine === 'postgresql' && db.pgPool) {
    await db.pgPool.query(POSTGRES_DOMAIN_DDL);
    return;
  }
  if (db.sqlite) {
    db.sqlite.exec(SQLITE_DOMAIN_DDL);
  }
}

function parseLayerPrefsJson(raw: unknown): Record<string, boolean> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return sanitizeLayerPrefs(raw as Record<string, boolean>);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return sanitizeLayerPrefs(parsed as Record<string, boolean>);
      }
    } catch {
      return { ...DEFAULT_LAYER_PREFS };
    }
  }
  return { ...DEFAULT_LAYER_PREFS };
}

export async function loadOrCreateUserPreferences(
  db: AppDatabaseHandle,
  user: { id: string; name?: string | null; email: string; image?: string | null }
): Promise<StoredUserPreferences> {
  const now = Date.now();
  if (db.engine === 'postgresql' && db.pgPool) {
    const existing = await db.pgPool.query(
      'SELECT * FROM user_preferences WHERE owner_id = $1 LIMIT 1',
      [user.id]
    );
    if (existing.rows[0]) {
      const r = existing.rows[0] as Record<string, unknown>;
      return {
        ownerId: user.id,
        displayName: clampStr(user.name || user.email, 120),
        email: clampStr(user.email, 200),
        photoURL: user.image ?? undefined,
        lastTab: sanitizeTab(r.last_tab),
        preferredArea: sanitizeArea(r.preferred_area),
        preferredDays: sanitizeDays(r.preferred_days),
        voltageFilter: sanitizeVoltageFilter(r.voltage_filter),
        sintegreUsernameHint: String(r.sintegre_username_hint ?? ''),
        layerPrefs: parseLayerPrefsJson(r.layer_prefs_json),
        createdAtMs: Number(r.created_at_ms ?? now),
        updatedAtMs: Number(r.updated_at_ms ?? now),
      };
    }
    await db.pgPool.query(
      `INSERT INTO user_preferences
         (owner_id, last_tab, preferred_area, preferred_days, voltage_filter, sintegre_username_hint, layer_prefs_json, created_at_ms, updated_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
       ON CONFLICT (owner_id) DO NOTHING`,
      [user.id, 'map', 'SECO', 7, 'all', '', JSON.stringify(DEFAULT_LAYER_PREFS), now, now]
    );
    return {
      ownerId: user.id,
      displayName: clampStr(user.name || user.email, 120),
      email: clampStr(user.email, 200),
      photoURL: user.image ?? undefined,
      lastTab: 'map',
      preferredArea: 'SECO',
      preferredDays: 7,
      voltageFilter: 'all',
      sintegreUsernameHint: '',
      layerPrefs: { ...DEFAULT_LAYER_PREFS },
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  const sqlite = db.sqlite!;
  const row = sqlite
    .prepare('SELECT * FROM user_preferences WHERE owner_id = ? LIMIT 1')
    .get(user.id) as Record<string, unknown> | undefined;
  if (row) {
    return {
      ownerId: user.id,
      displayName: clampStr(user.name || user.email, 120),
      email: clampStr(user.email, 200),
      photoURL: user.image ?? undefined,
      lastTab: sanitizeTab(row.last_tab),
      preferredArea: sanitizeArea(row.preferred_area),
      preferredDays: sanitizeDays(row.preferred_days),
      voltageFilter: sanitizeVoltageFilter(row.voltage_filter),
      sintegreUsernameHint: String(row.sintegre_username_hint ?? ''),
      layerPrefs: parseLayerPrefsJson(row.layer_prefs_json),
      createdAtMs: Number(row.created_at_ms ?? now),
      updatedAtMs: Number(row.updated_at_ms ?? now),
    };
  }

  sqlite
    .prepare(
      `INSERT OR IGNORE INTO user_preferences
         (owner_id, last_tab, preferred_area, preferred_days, voltage_filter, sintegre_username_hint, layer_prefs_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(user.id, 'map', 'SECO', 7, 'all', '', JSON.stringify(DEFAULT_LAYER_PREFS), now, now);

  return {
    ownerId: user.id,
    displayName: clampStr(user.name || user.email, 120),
    email: clampStr(user.email, 200),
    photoURL: user.image ?? undefined,
    lastTab: 'map',
    preferredArea: 'SECO',
    preferredDays: 7,
    voltageFilter: 'all',
    sintegreUsernameHint: '',
    layerPrefs: { ...DEFAULT_LAYER_PREFS },
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export async function updateUserPreferences(
  db: AppDatabaseHandle,
  ownerId: string,
  userMeta: { name?: string | null; email: string; image?: string | null },
  patch: Partial<{
    lastTab: SessionTabId;
    preferredArea: SubsystemCode;
    preferredDays: 3 | 7 | 14;
    voltageFilter: VoltageFilterId;
    sintegreUsernameHint: string;
    layerPrefs: Record<string, boolean>;
  }>
): Promise<StoredUserPreferences> {
  const current = await loadOrCreateUserPreferences(db, { id: ownerId, ...userMeta });
  const next = {
    lastTab: patch.lastTab !== undefined ? sanitizeTab(patch.lastTab) : current.lastTab,
    preferredArea:
      patch.preferredArea !== undefined ? sanitizeArea(patch.preferredArea) : current.preferredArea,
    preferredDays:
      patch.preferredDays !== undefined ? sanitizeDays(patch.preferredDays) : current.preferredDays,
    voltageFilter:
      patch.voltageFilter !== undefined
        ? sanitizeVoltageFilter(patch.voltageFilter)
        : current.voltageFilter,
    sintegreUsernameHint:
      patch.sintegreUsernameHint !== undefined
        ? clampStr(patch.sintegreUsernameHint, 120)
        : current.sintegreUsernameHint,
    layerPrefs:
      patch.layerPrefs !== undefined
        ? sanitizeLayerPrefs(patch.layerPrefs)
        : current.layerPrefs,
  };
  const now = Date.now();
  if (db.engine === 'postgresql' && db.pgPool) {
    await db.pgPool.query(
      `UPDATE user_preferences
         SET last_tab = $2,
             preferred_area = $3,
             preferred_days = $4,
             voltage_filter = $5,
             sintegre_username_hint = $6,
             layer_prefs_json = $7::jsonb,
             updated_at_ms = $8
       WHERE owner_id = $1`,
      [
        ownerId,
        next.lastTab,
        next.preferredArea,
        next.preferredDays,
        next.voltageFilter,
        next.sintegreUsernameHint,
        JSON.stringify(next.layerPrefs),
        now,
      ]
    );
  } else {
    db.sqlite!.prepare(
      `UPDATE user_preferences
         SET last_tab = ?,
             preferred_area = ?,
             preferred_days = ?,
             voltage_filter = ?,
             sintegre_username_hint = ?,
             layer_prefs_json = ?,
             updated_at_ms = ?
       WHERE owner_id = ?`
    ).run(
      next.lastTab,
      next.preferredArea,
      next.preferredDays,
      next.voltageFilter,
      next.sintegreUsernameHint,
      JSON.stringify(next.layerPrefs),
      now,
      ownerId
    );
  }
  return { ...current, ...next, updatedAtMs: now };
}

export async function insertApiHistory(
  db: AppDatabaseHandle,
  ownerId: string,
  input: {
    apiSlug: string;
    accessMode: ApiAccessMode;
    ok: boolean;
    httpStatus: number;
    code: string;
    latencyMs: number;
    recordCount: number | null;
    sourceUrl: string;
    message: string;
  }
): Promise<StoredApiHistoryItem> {
  const clean = sanitizeApiHistoryPayload({ ownerId, ...input });
  const id = crypto.randomUUID();
  const createdAtMs = Date.now();
  if (db.engine === 'postgresql' && db.pgPool) {
    await db.pgPool.query(
      `INSERT INTO api_history
         (id, owner_id, api_slug, access_mode, ok, http_status, code, latency_ms, record_count, source_url, message, created_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        ownerId,
        clean.apiSlug,
        clean.accessMode,
        clean.ok,
        clean.httpStatus,
        clean.code,
        clean.latencyMs,
        clean.recordCount,
        clean.sourceUrl,
        clean.message,
        createdAtMs,
      ]
    );
  } else {
    db.sqlite!.prepare(
      `INSERT INTO api_history
         (id, owner_id, api_slug, access_mode, ok, http_status, code, latency_ms, record_count, source_url, message, created_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      ownerId,
      clean.apiSlug,
      clean.accessMode,
      clean.ok ? 1 : 0,
      clean.httpStatus,
      clean.code,
      clean.latencyMs,
      clean.recordCount,
      clean.sourceUrl,
      clean.message,
      createdAtMs
    );
  }
  return {
    id,
    ownerId,
    apiSlug: clean.apiSlug,
    accessMode: clean.accessMode,
    ok: clean.ok,
    httpStatus: clean.httpStatus,
    code: clean.code,
    latencyMs: clean.latencyMs,
    recordCount: clean.recordCount,
    sourceUrl: clean.sourceUrl,
    message: clean.message,
    createdAtMs,
  };
}

export async function listApiHistory(
  db: AppDatabaseHandle,
  ownerId: string,
  maxRows = 30
): Promise<StoredApiHistoryItem[]> {
  const rows =
    db.engine === 'postgresql' && db.pgPool
      ? (
          await db.pgPool.query(
            'SELECT * FROM api_history WHERE owner_id = $1 ORDER BY created_at_ms DESC LIMIT $2',
            [ownerId, maxRows]
          )
        ).rows
      : (db.sqlite!.prepare(
          'SELECT * FROM api_history WHERE owner_id = ? ORDER BY created_at_ms DESC LIMIT ?'
        ).all(ownerId, maxRows) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_id),
    apiSlug: String(r.api_slug),
    accessMode: (r.access_mode as ApiAccessMode) ?? 'sintegre_auth',
    ok: Boolean(r.ok),
    httpStatus: Number(r.http_status ?? 0),
    code: String(r.code ?? ''),
    latencyMs: Number(r.latency_ms ?? 0),
    recordCount: r.record_count === null || r.record_count === undefined ? null : Number(r.record_count),
    sourceUrl: String(r.source_url ?? ''),
    message: String(r.message ?? ''),
    createdAtMs: Number(r.created_at_ms ?? 0),
  }));
}

export async function deleteApiHistoryEntry(
  db: AppDatabaseHandle,
  ownerId: string,
  id: string
): Promise<boolean> {
  if (db.engine === 'postgresql' && db.pgPool) {
    const res = await db.pgPool.query('DELETE FROM api_history WHERE owner_id = $1 AND id = $2', [
      ownerId,
      id,
    ]);
    return (res.rowCount ?? 0) > 0;
  }
  const res = db.sqlite!.prepare('DELETE FROM api_history WHERE owner_id = ? AND id = ?').run(
    ownerId,
    id
  );
  return Number(res.changes) > 0;
}

export async function upsertSavedAsset(
  db: AppDatabaseHandle,
  ownerId: string,
  input: {
    sourceLabel: string;
    title: string;
    subtitle?: string;
    equipmentCode?: string;
    voltageKv?: number | null;
  }
): Promise<StoredSavedAssetItem> {
  const clean = sanitizeSavedAssetPayload({ ownerId, ...input });
  const id = buildDeterministicAssetDocId(clean.title, clean.equipmentCode);
  const createdAtMs = Date.now();
  if (db.engine === 'postgresql' && db.pgPool) {
    await db.pgPool.query(
      `INSERT INTO saved_assets
         (owner_id, id, source_label, title, subtitle, equipment_code, voltage_kv, created_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (owner_id, id) DO UPDATE
         SET source_label = EXCLUDED.source_label,
             title = EXCLUDED.title,
             subtitle = EXCLUDED.subtitle,
             equipment_code = EXCLUDED.equipment_code,
             voltage_kv = EXCLUDED.voltage_kv,
             created_at_ms = EXCLUDED.created_at_ms`,
      [
        ownerId,
        id,
        clean.sourceLabel,
        clean.title,
        clean.subtitle,
        clean.equipmentCode,
        clean.voltageKv,
        createdAtMs,
      ]
    );
  } else {
    db.sqlite!.prepare(
      `INSERT INTO saved_assets
         (owner_id, id, source_label, title, subtitle, equipment_code, voltage_kv, created_at_ms)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(owner_id, id) DO UPDATE SET
         source_label = excluded.source_label,
         title = excluded.title,
         subtitle = excluded.subtitle,
         equipment_code = excluded.equipment_code,
         voltage_kv = excluded.voltage_kv,
         created_at_ms = excluded.created_at_ms`
    ).run(
      ownerId,
      id,
      clean.sourceLabel,
      clean.title,
      clean.subtitle,
      clean.equipmentCode,
      clean.voltageKv,
      createdAtMs
    );
  }
  return {
    id,
    ownerId,
    sourceLabel: clean.sourceLabel,
    title: clean.title,
    subtitle: clean.subtitle,
    equipmentCode: clean.equipmentCode,
    voltageKv: clean.voltageKv,
    createdAtMs,
  };
}

export async function listSavedAssets(
  db: AppDatabaseHandle,
  ownerId: string,
  maxRows = 50
): Promise<StoredSavedAssetItem[]> {
  const rows =
    db.engine === 'postgresql' && db.pgPool
      ? (
          await db.pgPool.query(
            'SELECT * FROM saved_assets WHERE owner_id = $1 ORDER BY created_at_ms DESC LIMIT $2',
            [ownerId, maxRows]
          )
        ).rows
      : (db.sqlite!.prepare(
          'SELECT * FROM saved_assets WHERE owner_id = ? ORDER BY created_at_ms DESC LIMIT ?'
        ).all(ownerId, maxRows) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_id),
    sourceLabel: String(r.source_label),
    title: String(r.title),
    subtitle: String(r.subtitle ?? ''),
    equipmentCode: String(r.equipment_code ?? ''),
    voltageKv: r.voltage_kv === null || r.voltage_kv === undefined ? null : Number(r.voltage_kv),
    createdAtMs: Number(r.created_at_ms ?? 0),
  }));
}

export async function deleteSavedAssetEntry(
  db: AppDatabaseHandle,
  ownerId: string,
  id: string
): Promise<boolean> {
  if (db.engine === 'postgresql' && db.pgPool) {
    const res = await db.pgPool.query('DELETE FROM saved_assets WHERE owner_id = $1 AND id = $2', [
      ownerId,
      id,
    ]);
    return (res.rowCount ?? 0) > 0;
  }
  const res = db.sqlite!.prepare('DELETE FROM saved_assets WHERE owner_id = ? AND id = ?').run(
    ownerId,
    id
  );
  return Number(res.changes) > 0;
}

export async function insertSearchHistory(
  db: AppDatabaseHandle,
  ownerId: string,
  input: { scope: 'ckan' | 'sinmaps'; query: string; resultCount: number }
): Promise<StoredSearchHistoryItem> {
  const clean = sanitizeSearchHistoryPayload({ ownerId, ...input });
  const id = crypto.randomUUID();
  const createdAtMs = Date.now();
  if (db.engine === 'postgresql' && db.pgPool) {
    await db.pgPool.query(
      `INSERT INTO search_history (id, owner_id, scope, query, result_count, created_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, ownerId, clean.scope, clean.query, clean.resultCount, createdAtMs]
    );
  } else {
    db.sqlite!.prepare(
      `INSERT INTO search_history (id, owner_id, scope, query, result_count, created_at_ms)
       VALUES (?,?,?,?,?,?)`
    ).run(id, ownerId, clean.scope, clean.query, clean.resultCount, createdAtMs);
  }
  return {
    id,
    ownerId,
    scope: clean.scope,
    query: clean.query,
    resultCount: clean.resultCount,
    createdAtMs,
  };
}

export async function listSearchHistory(
  db: AppDatabaseHandle,
  ownerId: string,
  maxRows = 25
): Promise<StoredSearchHistoryItem[]> {
  const rows =
    db.engine === 'postgresql' && db.pgPool
      ? (
          await db.pgPool.query(
            'SELECT * FROM search_history WHERE owner_id = $1 ORDER BY created_at_ms DESC LIMIT $2',
            [ownerId, maxRows]
          )
        ).rows
      : (db.sqlite!.prepare(
          'SELECT * FROM search_history WHERE owner_id = ? ORDER BY created_at_ms DESC LIMIT ?'
        ).all(ownerId, maxRows) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_id),
    scope: r.scope === 'sinmaps' ? 'sinmaps' : 'ckan',
    query: String(r.query ?? ''),
    resultCount: Number(r.result_count ?? 0),
    createdAtMs: Number(r.created_at_ms ?? 0),
  }));
}

export async function deleteSearchHistoryEntry(
  db: AppDatabaseHandle,
  ownerId: string,
  id: string
): Promise<boolean> {
  if (db.engine === 'postgresql' && db.pgPool) {
    const res = await db.pgPool.query(
      'DELETE FROM search_history WHERE owner_id = $1 AND id = $2',
      [ownerId, id]
    );
    return (res.rowCount ?? 0) > 0;
  }
  const res = db.sqlite!.prepare('DELETE FROM search_history WHERE owner_id = ? AND id = ?').run(
    ownerId,
    id
  );
  return Number(res.changes) > 0;
}
