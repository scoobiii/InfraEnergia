import type { ApiAccessMode, OnsApiProbeResult } from '../shared/onsCatalog';
import type { AppUser } from './authClient';
import type {
  SessionTabId,
  SubsystemCode,
  VoltageFilterId,
} from './sessionValidation';

export interface UserSessionRecord {
  ownerId: string;
  displayName: string;
  email: string;
  photoURL?: string;
  lastTab: SessionTabId;
  preferredArea: SubsystemCode;
  preferredDays: 3 | 7 | 14;
  voltageFilter: VoltageFilterId;
  sintegreUsernameHint?: string;
  layerPrefs?: Record<string, boolean>;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
}

export interface ApiHistoryItem {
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
  createdAtMs: number | null;
}

export interface SavedAssetItem {
  id: string;
  ownerId: string;
  sourceLabel: string;
  title: string;
  subtitle: string;
  equipmentCode: string;
  voltageKv: number | null;
  createdAtMs: number | null;
}

export interface SearchHistoryItem {
  id: string;
  ownerId: string;
  scope: 'ckan' | 'sinmaps';
  query: string;
  resultCount: number;
  createdAtMs: number | null;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  const body = (await resp.json().catch(() => null)) as { error?: string } | null;
  if (!resp.ok) {
    throw new Error(body?.error || `HTTP ${resp.status} em ${url}`);
  }
  return body as T;
}

export async function loadOrCreateUserSession(_user: AppUser): Promise<UserSessionRecord> {
  const res = await apiJson<{ session: UserSessionRecord }>('/api/session', { method: 'GET' });
  return res.session;
}

export async function updateUserSessionPreferences(
  _uid: string,
  patch: Partial<{
    lastTab: SessionTabId;
    preferredArea: SubsystemCode;
    preferredDays: 3 | 7 | 14;
    voltageFilter: VoltageFilterId;
    sintegreUsernameHint: string;
    layerPrefs: Record<string, boolean>;
  }>
): Promise<void> {
  await apiJson('/api/session/preferences', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function recordApiProbeHistory(
  _uid: string,
  accessMode: ApiAccessMode,
  probe: OnsApiProbeResult
): Promise<string> {
  const res = await apiJson<{ item: ApiHistoryItem }>('/api/session/api-history', {
    method: 'POST',
    body: JSON.stringify({
      apiSlug: probe.slug,
      accessMode,
      ok: probe.ok,
      httpStatus: probe.status,
      code: probe.code,
      latencyMs: probe.latencyMs,
      recordCount: probe.recordCount,
      sourceUrl: probe.sourceUrl,
      message: probe.message,
    }),
  });
  return res.item.id;
}

export async function fetchApiProbeHistory(_uid: string): Promise<ApiHistoryItem[]> {
  const res = await apiJson<{ items: ApiHistoryItem[] }>('/api/session/api-history', {
    method: 'GET',
  });
  return res.items;
}

export async function deleteApiProbeHistory(_uid: string, entryId: string): Promise<void> {
  await apiJson(`/api/session/api-history/${encodeURIComponent(entryId)}`, {
    method: 'DELETE',
  });
}

export async function saveUserAsset(
  _uid: string,
  input: {
    sourceLabel: string;
    title: string;
    subtitle?: string;
    equipmentCode?: string;
    voltageKv?: number | null;
  }
): Promise<string> {
  const res = await apiJson<{ item: SavedAssetItem }>('/api/session/saved-assets', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.item.id;
}

export async function fetchSavedAssets(_uid: string): Promise<SavedAssetItem[]> {
  const res = await apiJson<{ items: SavedAssetItem[] }>('/api/session/saved-assets', {
    method: 'GET',
  });
  return res.items;
}

export async function removeSavedAsset(_uid: string, assetId: string): Promise<void> {
  await apiJson(`/api/session/saved-assets/${encodeURIComponent(assetId)}`, {
    method: 'DELETE',
  });
}

export async function recordSearchHistory(
  _uid: string,
  scope: 'ckan' | 'sinmaps',
  queryText: string,
  resultCount: number
): Promise<string> {
  const res = await apiJson<{ item: SearchHistoryItem }>('/api/session/search-history', {
    method: 'POST',
    body: JSON.stringify({ scope, query: queryText, resultCount }),
  });
  return res.item.id;
}

export async function fetchSearchHistory(_uid: string): Promise<SearchHistoryItem[]> {
  const res = await apiJson<{ items: SearchHistoryItem[] }>('/api/session/search-history', {
    method: 'GET',
  });
  return res.items;
}

export async function deleteSearchHistory(_uid: string, entryId: string): Promise<void> {
  await apiJson(`/api/session/search-history/${encodeURIComponent(entryId)}`, {
    method: 'DELETE',
  });
}
