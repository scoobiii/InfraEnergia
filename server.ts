import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import {
  ANEEL_MMGD_ZIP_URL,
  OIM_BLACK_MARBLE_URL,
  OIM_TYPEAHEAD_URL,
  OIM_VECTOR_SOURCES,
  ONS_CAPACIDADE_GERACAO_URL,
} from './src/shared/oimLayersCatalog.ts';
import type { Feature, FeatureCollection, Point } from 'geojson';
import {
  buildAnpWfsFeatureUrl,
  buildInfrasaCorridorQueryUrl,
  enrichCorridorPipelineFeature,
  enrichEthanolTerminalFeature,
  isCorridorTerminal,
} from './src/shared/etanolDutosCatalog.ts';
import {
  ONS_API_CATALOG,
  RESTRICTED_ARCGIS_FOLDERS,
  SINDAT_BASE_URL,
  SINDAT_TABLES,
  SINMAPS_LAYERS,
  type OnsApiProbeResult,
} from './src/shared/onsCatalog.ts';
import {
  aggregateSinLatestBalance,
  parseBalanceCsv,
  parseEarCsv,
  parseReservoirsCsv,
} from './src/utils/onsParsers.ts';
import {
  computeOnsSolarCapacity,
  computeVucSummary,
  type VucCheckResult,
} from './src/utils/vucValidator.ts';
import {
  BalanceToolArgsSchema,
  JSON_RPC_ERRORS,
  JsonRpcRequestSchema,
  MCP_GRID_TOOLS,
  QwenChatRequestSchema,
  SearchToolArgsSchema,
  ToolCallParamsSchema,
  makeJsonRpcError,
  makeJsonRpcResult,
} from './src/server/mcpGridSchema.ts';
import { executeGlobalSmartSearch, type SmartSearchMode } from './src/server/smartSearchService.ts';
import {
  ALLOWED_UPSTREAM_HOSTS,
  LruTtlCache,
  SerialIntervalQueue,
  SlidingWindowRateLimiter,
  isSameOriginRequest,
  validateQwenEndpointUrl,
  validateUpstreamUrl,
} from './src/server/securityGuards.ts';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import {
  deleteApiHistoryEntry,
  deleteSavedAssetEntry,
  deleteSearchHistoryEntry,
  getAppDatabase,
  insertApiHistory,
  insertSearchHistory,
  listApiHistory,
  listSavedAssets,
  listSearchHistory,
  loadOrCreateUserPreferences,
  updateUserPreferences,
  upsertSavedAsset,
} from './src/server/appDatabase.ts';
import {
  getAuth,
  getAuthCapabilities,
  initializeAuthAndDatabase,
} from './src/server/auth.ts';
import { getSmtpConfig, SmtpNotConfiguredError } from './src/server/mailer.ts';
import {
  fetchCargaSerie,
  fetchCoberturaBalanco,
  fetchCoberturaCapacidadeSolar,
  fetchCoberturaHidrologiaEar,
  fetchEnergyDataBrStatus,
  getEnergyDataBrConfig,
  withFallback,
} from './src/server/energyDataBrClient.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_TIMEOUT_MS = 18_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 3;

const dataCache = new LruTtlCache<unknown>({
  maxEntries: 256,
  defaultTtlMs: CACHE_TTL_MS,
});

// Rate limiters (bounded sliding window per client IP)
const generalLimiter = new SlidingWindowRateLimiter({ maxRequests: 120, windowMs: 60_000 });
const searchLimiter = new SlidingWindowRateLimiter({ maxRequests: 45, windowMs: 60_000 });
const heavyLimiter = new SlidingWindowRateLimiter({ maxRequests: 18, windowMs: 60_000 });

// Strict global 1.1s pacing queue for OSMF Nominatim (max 1 req/sec across all users)
const nominatimQueue = new SerialIntervalQueue(1_100, 8);

const NOMINATIM_USER_AGENT =
  process.env.NOMINATIM_USER_AGENT?.trim() ||
  'OpenInfraMap-ONS-SIN/1.0 (+https://github.com/scoobiii/OpenInfraMap-ONS-SIN)';

const REQUIRE_API_AUTH = process.env.REQUIRE_API_AUTH === 'true';

function getCached<T>(key: string): { data: T; fetchedAt: string; expiresAt: number } | null {
  const entry = dataCache.get(key);
  if (!entry) return null;
  return entry as { data: T; fetchedAt: string; expiresAt: number };
}

function setCached<T>(
  key: string,
  data: T,
  ttlMs = CACHE_TTL_MS
): { data: T; fetchedAt: string; expiresAt: number } {
  return dataCache.set(key, data, ttlMs) as { data: T; fetchedAt: string; expiresAt: number };
}

/**
 * Performs an HTTPS-only fetch strictly confined to ALLOWED_UPSTREAM_HOSTS.
 * Re-validates redirect targets hop-by-hop to prevent open-redirect SSRF bypasses.
 */
async function safeUpstreamFetch(
  rawUrl: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<globalThis.Response> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = validateUpstreamUrl(currentUrl, ALLOWED_UPSTREAM_HOSTS);
    if (!check.ok || !check.url) {
      throw new Error(check.reason ?? 'URL upstream bloqueada.');
    }
    const resp = await fetch(check.url.toString(), {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) {
        return resp;
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Limite máximo de redirecionamentos upstream excedido.');
      }
      currentUrl = new URL(location, check.url).toString();
      continue;
    }
    return resp;
  }
  throw new Error('Falha inesperada no fluxo de redirecionamento upstream.');
}

function getSintegreConfig() {
  const baseUrl = (process.env.ONS_SINTEGRE_BASE_URL || 'https://integra.ons.org.br').replace(
    /\/+$/,
    ''
  );
  const username = process.env.ONS_SINTEGRE_USERNAME?.trim() || '';
  const password = process.env.ONS_SINTEGRE_PASSWORD?.trim() || '';
  const arcgisToken = process.env.ONS_ARCGIS_TOKEN?.trim() || '';
  return {
    baseUrl,
    username,
    password,
    sintegreConfigured: Boolean(username && password),
    arcgisTokenConfigured: Boolean(arcgisToken),
  };
}

let cachedSintegreToken: { token: string; expiresAt: number } | null = null;

async function fetchSintegreToken(): Promise<string> {
  const cfg = getSintegreConfig();
  if (!cfg.sintegreConfigured) {
    throw new Error('ONS_SINTEGRE_CREDENTIALS_MISSING');
  }
  if (cachedSintegreToken && Date.now() < cachedSintegreToken.expiresAt) {
    return cachedSintegreToken.token;
  }

  const baseCheck = validateUpstreamUrl(cfg.baseUrl, ALLOWED_UPSTREAM_HOSTS);
  if (!baseCheck.ok) {
    throw new Error(`ONS_SINTEGRE_BASE_URL inválida: ${baseCheck.reason ?? cfg.baseUrl}`);
  }

  const resp = await safeUpstreamFetch(`${cfg.baseUrl}/api/autenticar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      usuario: cfg.username,
      senha: cfg.password,
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`SINTEGRE_AUTH_FAILED:${resp.status}:${body.slice(0, 240)}`);
  }

  const json = (await resp.json()) as {
    access_token?: string;
    token?: string;
    expires_in?: number;
  };
  const token = json.access_token || json.token;
  if (!token) {
    throw new Error('SINTEGRE_AUTH_NO_TOKEN');
  }
  const ttlSec = Math.max(60, (json.expires_in ?? 300) - 30);
  cachedSintegreToken = { token, expiresAt: Date.now() + ttlSec * 1000 };
  return token;
}

const LayerIdSchema = z.coerce
  .number()
  .int()
  .refine((v): v is 0 | 1 | 2 | 3 => v >= 0 && v <= 3, {
    message: 'layerId deve estar entre 0 e 3',
  });

const TableIdSchema = z.coerce
  .number()
  .int()
  .refine((v) => v >= 1 && v <= 10, {
    message: 'tableId deve estar entre 1 e 10',
  });

const CargaQuerySchema = z.object({
  cod_areacarga: z.enum(['SECO', 'S', 'NE', 'N']).default('SECO'),
  days: z.coerce.number().int().min(1).max(30).default(7),
});

const TableQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(50000).default(0),
});

const CkanQuerySchema = z.object({
  q: z.string().trim().max(80).default('energia'),
  rows: z.coerce.number().int().min(1).max(40).default(15),
});

const ApiSlugSchema = z.string().trim().min(1).max(40);

const SmartSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(120),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lon: z.coerce.number().min(-180).max(180).optional(),
  limit: z.coerce.number().int().min(4).max(24).default(16),
  mode: z.enum(['autocomplete', 'full']).default('autocomplete'),
});

function formatDateIso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function getClientKey(req: Request, scope: string): string {
  const ip = (req.ip || req.socket.remoteAddress || 'unknown').trim();
  return `${scope}:${ip}`;
}

function createRateLimitMiddleware(limiter: SlidingWindowRateLimiter, scope: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = limiter.check(getClientKey(req, scope));
    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.status(429).json({
        error: 'Limite temporário de requisições excedido. Tente novamente em instantes.',
        code: 'RATE_LIMITED',
        status: 429,
        retryAfterSec: result.retryAfterSec,
      });
      return;
    }
    next();
  };
}

function sendError(res: Response, status: number, code: string, detail: string) {
  res.status(status).json({ error: detail, code, status });
}

interface SessionUser {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  emailVerified: boolean;
}

interface AuthedRequest extends Request {
  verifiedUser?: SessionUser;
}

async function resolveSessionUser(req: Request): Promise<SessionUser | null> {
  const session = await getAuth().api.getSession({
    headers: fromNodeHeaders(req.headers),
  });
  if (!session?.user) {
    return null;
  }
  return {
    id: session.user.id,
    email: session.user.email,
    name: session.user.name,
    image: session.user.image,
    emailVerified: Boolean(session.user.emailVerified),
  };
}

async function optionalOrRequiredAuth(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  // Enforce same-origin when Origin header is present on browser requests
  if (
    req.method !== 'GET' &&
    req.method !== 'HEAD' &&
    !isSameOriginRequest(
      req.header('origin'),
      req.header('host'),
      req.header('x-forwarded-host')
    )
  ) {
    sendError(res, 403, 'ORIGIN_MISMATCH', 'Origem da requisição não corresponde ao host do servidor.');
    return;
  }

  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      if (REQUIRE_API_AUTH) {
        sendError(res, 401, 'AUTH_REQUIRED', 'Autenticação Better Auth obrigatória nesta rota.');
        return;
      }
      next();
      return;
    }
    req.verifiedUser = user;
    next();
  } catch (err) {
    sendError(
      res,
      401,
      'INVALID_AUTH_SESSION',
      err instanceof Error ? err.message : 'Sessão inválida.'
    );
  }
}

async function requireAuthenticatedSession(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (
    req.method !== 'GET' &&
    req.method !== 'HEAD' &&
    !isSameOriginRequest(
      req.header('origin'),
      req.header('host'),
      req.header('x-forwarded-host')
    )
  ) {
    sendError(res, 403, 'ORIGIN_MISMATCH', 'Origem da requisição não corresponde ao host do servidor.');
    return;
  }
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      sendError(res, 401, 'AUTH_REQUIRED', 'Faça login para acessar sua sessão e histórico.');
      return;
    }
    const smtp = getSmtpConfig();
    if (smtp.configured && !user.emailVerified && req.method !== 'GET') {
      sendError(res, 403, 'EMAIL_NOT_VERIFIED', 'Verifique seu e-mail para salvar alterações.');
      return;
    }
    req.verifiedUser = user;
    next();
  } catch (err) {
    sendError(
      res,
      401,
      'INVALID_AUTH_SESSION',
      err instanceof Error ? err.message : 'Falha ao validar sessão.'
    );
  }
}

async function fetchAllArcGisGeoJson(layerId: 0 | 1 | 2 | 3) {
  const cacheKey = `sinmaps_layer_${layerId}`;
  const hit = getCached<{
    type: 'FeatureCollection';
    features: unknown[];
    totalCount: number;
    sourceUrl: string;
  }>(cacheKey);
  if (hit) {
    return { ...hit.data, fetchedAt: hit.fetchedAt, cached: true };
  }

  const base = `${SINDAT_BASE_URL}/MAP_FT/FeatureServer/${layerId}/query`;
  const countResp = await safeUpstreamFetch(`${base}?where=1%3D1&returnCountOnly=true&f=json`);
  if (!countResp.ok) {
    throw new Error(`ArcGIS count HTTP ${countResp.status}`);
  }
  const countJson = (await countResp.json()) as {
    count?: number;
    error?: { code: number; message: string };
  };
  if (countJson.error) {
    throw new Error(`ArcGIS ${countJson.error.code}: ${countJson.error.message}`);
  }
  const totalCount = countJson.count ?? 0;
  const pageSize = 1000;
  const features: unknown[] = [];

  for (let offset = 0; offset < totalCount; offset += pageSize) {
    const pageUrl = `${base}?where=1%3D1&outFields=*&resultOffset=${offset}&resultRecordCount=${pageSize}&f=geojson`;
    const pageResp = await safeUpstreamFetch(pageUrl);
    if (!pageResp.ok) {
      throw new Error(`ArcGIS geojson HTTP ${pageResp.status} (offset=${offset})`);
    }
    const pageJson = (await pageResp.json()) as {
      type?: string;
      features?: unknown[];
      error?: { code: number; message: string };
    };
    if (pageJson.error) {
      throw new Error(`ArcGIS ${pageJson.error.code}: ${pageJson.error.message}`);
    }
    if (Array.isArray(pageJson.features)) {
      features.push(...pageJson.features);
    }
  }

  const payload = {
    type: 'FeatureCollection' as const,
    features,
    totalCount,
    sourceUrl: `${SINDAT_BASE_URL}/MAP_FT/FeatureServer/${layerId}`,
  };
  const saved = setCached(cacheKey, payload);
  return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
}

async function fetchBalanceLive() {
  const sourceUrl =
    'https://ons-aws-prod-opendata.s3.amazonaws.com/dataset/balanco_energia_subsistema_ho/BALANCO_ENERGIA_SUBSISTEMA_2026.csv';
  const resp = await safeUpstreamFetch(sourceUrl, {}, 25_000);
  if (!resp.ok) {
    throw new Error(`ONS S3 Balance HTTP ${resp.status}`);
  }
  const csv = await resp.text();
  const series = parseBalanceCsv(csv, 96);
  const latestSin = aggregateSinLatestBalance(series);
  return { series, latestSin, sourceUrl };
}

async function fetchBalanceData() {
  const cacheKey = 'ons_balance_2026';
  const hit = getCached<{
    series: ReturnType<typeof parseBalanceCsv>;
    latestSin: ReturnType<typeof aggregateSinLatestBalance>;
    sourceUrl: string;
    dataSource?: string;
    asOf?: string | null;
    fallbackUsed?: boolean;
  }>(cacheKey);
  if (hit) {
    return { ...hit.data, fetchedAt: hit.fetchedAt, cached: true };
  }

  const cfg = getEnergyDataBrConfig();
  const { data, meta } = await withFallback(
    cfg,
    async (baseUrl) => {
      const series = await fetchCoberturaBalanco(cfg);
      const latestSin = aggregateSinLatestBalance(series);
      return {
        data: { series, latestSin, sourceUrl: `${baseUrl}/cobertura/balanco` },
        sourceUrl: `${baseUrl}/cobertura/balanco`,
        asOf: latestSin.din_instante,
        empty: series.length === 0,
      };
    },
    fetchBalanceLive
  );
  const payload = {
    ...data,
    dataSource: meta.dataSource,
    asOf: meta.asOf ?? data.latestSin.din_instante,
    fallbackUsed: meta.fallbackUsed,
    ...(meta.fallbackReason ? { fallbackReason: meta.fallbackReason } : {}),
  };
  const saved = setCached(cacheKey, payload);
  return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
}

async function fetchHydrologyData() {
  const edbCfg = getEnergyDataBrConfig();
  if (edbCfg.mode !== 'direct') {
    try {
      const earFromEdb = await fetchCoberturaHidrologiaEar(edbCfg);
      if (earFromEdb.length > 0) {
        const reservoirsSourceUrl =
          'https://ons-aws-prod-opendata.s3.amazonaws.com/dataset/reservatorio/RESERVATORIOS.csv';
        const resResp = await safeUpstreamFetch(reservoirsSourceUrl, {}, 20_000);
        if (!resResp.ok) throw new Error(`ONS S3 Reservatorios HTTP ${resResp.status}`);
        const reservoirsGeoJson = parseReservoirsCsv(await resResp.text());
        const latestDate = earFromEdb.reduce((m, r) => (r.ear_data > m ? r.ear_data : m), earFromEdb[0].ear_data);
        const payload = {
          earSeries: earFromEdb,
          latestEarBySubsystem: earFromEdb.filter((r) => r.ear_data === latestDate),
          reservoirsGeoJson,
          earSourceUrl: `${edbCfg.baseUrl}/cobertura/hidrologia`,
          reservoirsSourceUrl,
          dataSource: 'energy-data-br' as const,
          asOf: latestDate,
          fallbackUsed: false,
        };
        const saved = setCached('ons_hydrology_2026', payload);
        return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
      }
    } catch {
      // cai para o fluxo ONS ao vivo abaixo (fallback)
    }
  }
  const cacheKey = 'ons_hydrology_2026';
  const hit = getCached<{
    earSeries: ReturnType<typeof parseEarCsv>;
    latestEarBySubsystem: ReturnType<typeof parseEarCsv>;
    reservoirsGeoJson: ReturnType<typeof parseReservoirsCsv>;
    earSourceUrl: string;
    reservoirsSourceUrl: string;
  }>(cacheKey);
  if (hit) {
    return { ...hit.data, fetchedAt: hit.fetchedAt, cached: true };
  }

  const earSourceUrl =
    'https://ons-aws-prod-opendata.s3.amazonaws.com/dataset/ear_subsistema_di/EAR_DIARIO_SUBSISTEMA_2026.csv';
  const reservoirsSourceUrl =
    'https://ons-aws-prod-opendata.s3.amazonaws.com/dataset/reservatorio/RESERVATORIOS.csv';

  const [earResp, resResp] = await Promise.all([
    safeUpstreamFetch(earSourceUrl, {}, 20_000),
    safeUpstreamFetch(reservoirsSourceUrl, {}, 20_000),
  ]);

  if (!earResp.ok) throw new Error(`ONS S3 EAR HTTP ${earResp.status}`);
  if (!resResp.ok) throw new Error(`ONS S3 Reservatorios HTTP ${resResp.status}`);

  const [earCsv, resCsv] = await Promise.all([earResp.text(), resResp.text()]);
  const earSeries = parseEarCsv(earCsv, 120);
  const latestDate =
    earSeries.length > 0
      ? earSeries.reduce((m, r) => (r.ear_data > m ? r.ear_data : m), earSeries[0].ear_data)
      : '';
  const latestEarBySubsystem = earSeries.filter((r) => r.ear_data === latestDate);
  const reservoirsGeoJson = parseReservoirsCsv(resCsv);

  const payload = {
    earSeries,
    latestEarBySubsystem,
    reservoirsGeoJson,
    earSourceUrl,
    reservoirsSourceUrl,
    dataSource: 'ons-live' as const,
    asOf: latestDate || null,
    fallbackUsed: edbCfg.mode !== 'direct',
  };
  const saved = setCached(cacheKey, payload);
  return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
}

async function fetchCargaData(codArea: 'SECO' | 'S' | 'NE' | 'N', days: number) {
  const edbCfg = getEnergyDataBrConfig();
  if (edbCfg.mode !== 'direct' && codArea !== 'SECO') {
    try {
      const endD = new Date();
      const startD = new Date(endD.getTime() - days * 24 * 60 * 60 * 1000);
      const fmt = (d: Date) => d.toISOString().slice(0, 10);
      const serie = (await fetchCargaSerie(edbCfg, {
        area: codArea,
        inicio: fmt(startD),
        fim: fmt(endD),
      })) as Array<Record<string, unknown>>;
      if (Array.isArray(serie) && serie.length > 0) {
        const verificada = serie.map((r) => ({
          cod_areacarga: codArea,
          din_referenciautc: r.data ?? r.din_referenciautc ?? null,
          val_cargaglobal: r.carga ?? r.val_cargaglobal ?? null,
        }));
        const payload = {
          cod_areacarga: codArea,
          dat_inicio: fmt(startD),
          dat_fim: fmt(endD),
          verificada,
          programada: [] as unknown[],
          verificadaUrl: `${edbCfg.baseUrl}/carga/serie?area=${codArea}`,
          programadaUrl: '',
          dataSource: 'energy-data-br' as const,
          asOf: fmt(endD),
          fallbackUsed: false,
        };
        const saved = setCached(`ons_carga_${codArea}_${days}`, payload, 5 * 60 * 1000);
        return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
      }
    } catch {
      // fallback ONS ao vivo abaixo
    }
  }
  const cacheKey = `ons_carga_${codArea}_${days}`;
  const hit = getCached<{
    cod_areacarga: string;
    dat_inicio: string;
    dat_fim: string;
    verificada: unknown[];
    programada: unknown[];
    verificadaUrl: string;
    programadaUrl: string;
  }>(cacheKey);
  if (hit) {
    return { ...hit.data, fetchedAt: hit.fetchedAt, cached: true };
  }

  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  const dat_inicio = formatDateIso(start);
  const dat_fim = formatDateIso(end);

  const verificadaUrl = `https://apicarga.ons.org.br/prd/cargaverificada?dat_inicio=${dat_inicio}&dat_fim=${dat_fim}&cod_areacarga=${codArea}`;
  const programadaUrl = `https://apicarga.ons.org.br/prd/cargaprogramada?dat_inicio=${dat_inicio}&dat_fim=${dat_fim}&cod_areacarga=${codArea}`;

  const [vResp, pResp] = await Promise.all([
    safeUpstreamFetch(verificadaUrl),
    safeUpstreamFetch(programadaUrl),
  ]);

  if (!vResp.ok) throw new Error(`ONS apicarga verificada HTTP ${vResp.status}`);
  if (!pResp.ok) throw new Error(`ONS apicarga programada HTTP ${pResp.status}`);

  const [verificada, programada] = await Promise.all([
    vResp.json() as Promise<unknown[]>,
    pResp.json() as Promise<unknown[]>,
  ]);

  const payload = {
    cod_areacarga: codArea,
    dat_inicio,
    dat_fim,
    verificada: Array.isArray(verificada) ? verificada : [],
    programada: Array.isArray(programada) ? programada : [],
    verificadaUrl,
    programadaUrl,
    dataSource: 'ons-live' as const,
    asOf: dat_fim,
    fallbackUsed: edbCfg.mode !== 'direct',
  };
  const saved = setCached(cacheKey, payload, 5 * 60 * 1000);
  return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
}

function getQwenConfig() {
  const apiUrl = (process.env.QWEN_API_URL || '').trim().replace(/\/+$/, '');
  const model = (process.env.QWEN_MODEL || 'Qwen/Qwen2.5-Coder-0.5B-Instruct').trim();
  const apiKey = (process.env.QWEN_API_KEY || '').trim();
  const validation = apiUrl ? validateQwenEndpointUrl(apiUrl) : { ok: false, reason: 'unset' };
  return {
    configured: Boolean(apiUrl && validation.ok),
    invalidReason: apiUrl && !validation.ok ? validation.reason : null,
    apiUrl,
    model,
    apiKey,
  };
}

function canonicalSha256(value: unknown): string {
  const stable = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    const rec = v as Record<string, unknown>;
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(rec[k])}`)
      .join(',')}}`;
  };
  return crypto.createHash('sha256').update(stable(value)).digest('hex');
}

async function fetchOnsSolarCapacityData() {
  const cacheKey = 'ons_solar_capacity_2026';
  const hit = getCached<ReturnType<typeof computeOnsSolarCapacity>>(cacheKey);
  if (hit) {
    return {
      ...hit.data,
      sourceUrl: ONS_CAPACIDADE_GERACAO_URL,
      fetchedAt: hit.fetchedAt,
      cached: true,
    };
  }
  const edbCfg = getEnergyDataBrConfig();
  if (edbCfg.mode !== 'direct') {
    try {
      const solar = await fetchCoberturaCapacidadeSolar(edbCfg);
      if (solar) {
        const savedSolar = setCached(cacheKey, solar, 30 * 60 * 1000);
        return {
          ...savedSolar.data,
          sourceUrl: `${edbCfg.baseUrl}/cobertura/capacidade`,
          fetchedAt: savedSolar.fetchedAt,
          cached: false,
          dataSource: 'energy-data-br' as const,
          fallbackUsed: false,
        };
      }
    } catch {
      // fallback ONS ao vivo abaixo
    }
  }
  const resp = await safeUpstreamFetch(ONS_CAPACIDADE_GERACAO_URL, {}, 25_000);
  if (!resp.ok) {
    throw new Error(`ONS CAPACIDADE_GERACAO HTTP ${resp.status}`);
  }
  const csv = await resp.text();
  const report = computeOnsSolarCapacity(csv);
  const saved = setCached(cacheKey, report, 30 * 60 * 1000);
  return {
    ...saved.data,
    sourceUrl: ONS_CAPACIDADE_GERACAO_URL,
    fetchedAt: saved.fetchedAt,
    cached: false,
    dataSource: 'ons-live' as const,
    fallbackUsed: edbCfg.mode !== 'direct',
  };
}

async function fetchSinmapsSummaryData() {
  const hit = getCached<{
    layers: Array<{ id: number; key: string; label: string; count: number }>;
    tables: Array<{ id: number; label: string; category: string; count: number }>;
  }>('sinmaps_summary');
  if (hit) {
    return { ...hit.data, fetchedAt: hit.fetchedAt, cached: true };
  }
  const layerCounts = await Promise.all(
    SINMAPS_LAYERS.map(async (layer) => {
      const r = await safeUpstreamFetch(
        `${SINDAT_BASE_URL}/MAP_FT/FeatureServer/${layer.id}/query?where=1%3D1&returnCountOnly=true&f=json`
      );
      if (!r.ok) throw new Error(`SINDAT layer ${layer.id} HTTP ${r.status}`);
      const j = (await r.json()) as { count?: number };
      return { id: layer.id, key: layer.key, label: layer.label, count: j.count ?? 0 };
    })
  );
  const tableCounts = await Promise.all(
    SINDAT_TABLES.map(async (tbl) => {
      const r = await safeUpstreamFetch(
        `${SINDAT_BASE_URL}/MAP_TB/FeatureServer/${tbl.id}/query?where=1%3D1&returnCountOnly=true&f=json`
      );
      if (!r.ok) throw new Error(`SINDAT table ${tbl.id} HTTP ${r.status}`);
      const j = (await r.json()) as { count?: number };
      return { id: tbl.id, label: tbl.label, category: tbl.category, count: j.count ?? 0 };
    })
  );
  const saved = setCached('sinmaps_summary', { layers: layerCounts, tables: tableCounts });
  return { ...saved.data, fetchedAt: saved.fetchedAt, cached: false };
}

async function probeAneelMmgd() {
  const started = Date.now();
  try {
    const resp = await safeUpstreamFetch(ANEEL_MMGD_ZIP_URL, { method: 'HEAD' }, 7_000);
    return {
      ok: resp.ok,
      status: resp.status,
      code: resp.ok ? 'ANEEL_MMGD_REACHABLE' : 'ANEEL_MMGD_HTTP_ERROR',
      latencyMs: Date.now() - started,
      contentLength: resp.headers.get('content-length'),
      sourceUrl: ANEEL_MMGD_ZIP_URL,
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.message.toLowerCase().includes('timeout'));
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      code: isTimeout ? 'ANEEL_MMGD_TIMEOUT' : 'ANEEL_MMGD_UNAVAILABLE',
      latencyMs: Date.now() - started,
      contentLength: null,
      sourceUrl: ANEEL_MMGD_ZIP_URL,
      error: err instanceof Error ? err.message : 'Falha ao consultar ANEEL MMGD',
    };
  }
}

async function executeCachedSmartSearch(
  q: string,
  options: { lat?: number; lon?: number; limit?: number; mode: SmartSearchMode }
) {
  const normKey = `smart:${options.mode}:${q.toLowerCase()}:${options.lat?.toFixed(2) ?? ''}:${options.lon?.toFixed(2) ?? ''}:${options.limit ?? 16}`;
  const cached = getCached<Awaited<ReturnType<typeof executeGlobalSmartSearch>>>(normKey);
  if (cached) {
    return {
      ...cached.data,
      cached: true,
    };
  }

  const payload = await executeGlobalSmartSearch(q, safeUpstreamFetch, {
    lat: options.lat,
    lon: options.lon,
    limit: options.limit,
    mode: options.mode,
    nominatimUserAgent: NOMINATIM_USER_AGENT,
    scheduleNominatim: (task) => nominatimQueue.schedule(task),
  });

  // Cache full Nominatim responses longer (30 min) to strictly protect the 1 req/s OSMF budget
  const ttl = options.mode === 'full' ? 30 * 60 * 1000 : 5 * 60 * 1000;
  setCached(normKey, payload, ttl);
  return { ...payload, cached: false };
}

async function executeVucValidation() {
  const checks: VucCheckResult[] = [];
  const checkedAt = new Date().toISOString();
  const cfg = getSintegreConfig();

  // 1. All 6 OpenInfraMap vector tile sources
  const oimTileChecks = await Promise.all(
    OIM_VECTOR_SOURCES.map(async (src): Promise<VucCheckResult> => {
      const started = Date.now();
      const url = src.tileUrlTemplate.replace('{z}/{x}/{y}.pbf', src.probeTilePath);
      try {
        const resp = await safeUpstreamFetch(url, {}, 12_000);
        const buf = await resp.arrayBuffer();
        const kb = (buf.byteLength / 1024).toFixed(1);
        const ok = resp.ok && buf.byteLength > 0;
        return {
          id: `oim-${src.id}`,
          group: 'openinframap',
          label: src.label,
          endpoint: src.tileUrlTemplate,
          status: ok ? 'PASS' : 'FAIL',
          httpStatus: resp.status,
          measuredValue: `${kb} KB (${src.expectedLayers.length} layers)`,
          latencyMs: Date.now() - started,
          detail: ok
            ? `Tile vetorial real recebido; subcamadas: ${src.expectedLayers.join(', ')}.`
            : `Falha ao obter tile PBF (${resp.status}, ${buf.byteLength} bytes).`,
        };
      } catch (err) {
        return {
          id: `oim-${src.id}`,
          group: 'openinframap',
          label: src.label,
          endpoint: src.tileUrlTemplate,
          status: 'BLOCKED_UPSTREAM',
          httpStatus: null,
          measuredValue: 'erro',
          latencyMs: Date.now() - started,
          detail: err instanceof Error ? err.message : 'Erro ao consultar tile OIM',
        };
      }
    })
  );
  checks.push(...oimTileChecks);

  // 2. NASA Black Marble 2024 raster
  {
    const started = Date.now();
    const url = OIM_BLACK_MARBLE_URL.replace('{z}/{x}/{y}.webp', '2/1/2.webp');
    try {
      const resp = await safeUpstreamFetch(url, {}, 10_000);
      const buf = await resp.arrayBuffer();
      checks.push({
        id: 'oim-black-marble',
        group: 'openinframap',
        label: 'OIM · NASA Black Marble 2024',
        endpoint: url,
        status: resp.ok && buf.byteLength > 0 ? 'PASS' : 'FAIL',
        httpStatus: resp.status,
        measuredValue: `${(buf.byteLength / 1024).toFixed(1)} KB`,
        latencyMs: Date.now() - started,
        detail: 'Raster noturno global acessível.',
      });
    } catch (err) {
      checks.push({
        id: 'oim-black-marble',
        group: 'openinframap',
        label: 'OIM · NASA Black Marble 2024',
        endpoint: url,
        status: 'BLOCKED_UPSTREAM',
        httpStatus: null,
        measuredValue: 'erro',
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : 'Erro no raster Black Marble',
      });
    }
  }

  // 3. OIM Typeahead search
  {
    const started = Date.now();
    try {
      const resp = await safeUpstreamFetch(`${OIM_TYPEAHEAD_URL}?q=Itaipu`, {}, 8_000);
      const json = (await resp.json()) as unknown[] | { results?: unknown[] };
      const hits = Array.isArray(json) ? json : (json.results ?? []);
      checks.push({
        id: 'oim-typeahead',
        group: 'openinframap',
        label: 'OIM · Busca Global (Typeahead)',
        endpoint: OIM_TYPEAHEAD_URL,
        status: resp.ok && hits.length > 0 ? 'PASS' : 'FAIL',
        httpStatus: resp.status,
        measuredValue: `${hits.length} hits ("Itaipu")`,
        latencyMs: Date.now() - started,
        detail: 'Autocomplete global via Photon + OIM (Nominatim restrito a submit explícito).',
      });
    } catch (err) {
      checks.push({
        id: 'oim-typeahead',
        group: 'openinframap',
        label: 'OIM · Busca Global (Typeahead)',
        endpoint: OIM_TYPEAHEAD_URL,
        status: 'BLOCKED_UPSTREAM',
        httpStatus: null,
        measuredValue: 'erro',
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : 'Erro no Typeahead OIM',
      });
    }
  }

  // 4. SINmaps 4 geospatial layers + 10 SINDAT tables
  let onsTotalAssets = 0;
  try {
    const sum = await fetchSinmapsSummaryData();
    for (const layer of sum.layers) {
      onsTotalAssets += layer.count;
      checks.push({
        id: `ons-layer-${layer.id}`,
        group: 'ons_sinmaps',
        label: `SINmaps · ${layer.label}`,
        endpoint: `${SINDAT_BASE_URL}/MAP_FT/FeatureServer/${layer.id}/query?where=1%3D1&returnCountOnly=true&f=json`,
        status: layer.count > 0 ? 'PASS' : 'FAIL',
        httpStatus: 200,
        measuredValue: `${layer.count.toLocaleString('pt-BR')} ativos`,
        latencyMs: null,
        detail: `Camada pública ArcGIS FeatureServer/${layer.id}.`,
      });
    }
    const totalTableRows = sum.tables.reduce((acc, t) => acc + t.count, 0);
    const nonEmptyTables = sum.tables.filter((t) => t.count > 0).length;
    checks.push({
      id: 'ons-sindat-tables',
      group: 'ons_sinmaps',
      label: 'SINDAT · 10 Tabelas de Equipamentos',
      endpoint: `${SINDAT_BASE_URL}/MAP_TB/FeatureServer`,
      status: nonEmptyTables === sum.tables.length ? 'PASS' : 'FAIL',
      httpStatus: 200,
      measuredValue: `${nonEmptyTables}/${sum.tables.length} tabelas (${totalTableRows.toLocaleString('pt-BR')} registros)`,
      latencyMs: null,
      detail: 'Transformadores, reatores, capacitores, linhas e unidades de geração.',
    });
  } catch (err) {
    checks.push({
      id: 'ons-sinmaps-summary',
      group: 'ons_sinmaps',
      label: 'SINmaps · Camadas e Tabelas SINDAT',
      endpoint: SINDAT_BASE_URL,
      status: 'BLOCKED_UPSTREAM',
      httpStatus: 502,
      measuredValue: 'erro',
      latencyMs: null,
      detail: err instanceof Error ? err.message : 'Erro ao consultar SINDAT',
    });
  }

  // 5. ONS Open Data (Balance + Hydrology)
  try {
    const started = Date.now();
    const bal = await fetchBalanceData();
    checks.push({
      id: 'ons-balance',
      group: 'ons_opendata',
      label: 'ONS Open Data · Balanço Energia 2026',
      endpoint: bal.sourceUrl,
      status: bal.series.length > 0 ? 'PASS' : 'FAIL',
      httpStatus: 200,
      measuredValue: `${bal.series.length} registros`,
      latencyMs: Date.now() - started,
      detail: `Último instante SIN: ${bal.latestSin?.din_instante ?? 'N/D'}.`,
    });
  } catch (err) {
    checks.push({
      id: 'ons-balance',
      group: 'ons_opendata',
      label: 'ONS Open Data · Balanço Energia 2026',
      endpoint: 'https://ons-aws-prod-opendata.s3.amazonaws.com',
      status: 'BLOCKED_UPSTREAM',
      httpStatus: 502,
      measuredValue: 'erro',
      latencyMs: null,
      detail: err instanceof Error ? err.message : 'Erro no balanço ONS',
    });
  }

  try {
    const started = Date.now();
    const hydro = await fetchHydrologyData();
    checks.push({
      id: 'ons-hydro',
      group: 'ons_opendata',
      label: 'ONS Open Data · EAR + Reservatórios',
      endpoint: hydro.reservoirsSourceUrl,
      status: hydro.reservoirsGeoJson.features.length > 0 ? 'PASS' : 'FAIL',
      httpStatus: 200,
      measuredValue: `${hydro.reservoirsGeoJson.features.length} reservatórios`,
      latencyMs: Date.now() - started,
      detail: `Série EAR: ${hydro.earSeries.length} registros.`,
    });
  } catch (err) {
    checks.push({
      id: 'ons-hydro',
      group: 'ons_opendata',
      label: 'ONS Open Data · EAR + Reservatórios',
      endpoint: 'https://ons-aws-prod-opendata.s3.amazonaws.com',
      status: 'BLOCKED_UPSTREAM',
      httpStatus: 502,
      measuredValue: 'erro',
      latencyMs: null,
      detail: err instanceof Error ? err.message : 'Erro na hidrologia ONS',
    });
  }

  // 6. Solar PV centralized (ONS) + distributed (ANEEL MMGD)
  let onsUfvUnits = 0;
  let onsUfvMw = 0;
  let onsTotalGenUnits = 0;
  try {
    const started = Date.now();
    const solar = await fetchOnsSolarCapacityData();
    onsUfvUnits = solar.ufvUnits;
    onsUfvMw = solar.ufvMw;
    onsTotalGenUnits = solar.totalUnits;
    checks.push({
      id: 'pv-ons-ufv',
      group: 'solar_pv',
      label: 'Solar FV · UFVs Centralizadas (ONS)',
      endpoint: ONS_CAPACIDADE_GERACAO_URL,
      status: solar.ufvUnits > 0 ? 'PASS' : 'FAIL',
      httpStatus: 200,
      measuredValue: `${solar.ufvUnits.toLocaleString('pt-BR')} UGs (${solar.ufvMw.toLocaleString('pt-BR')} MW)`,
      latencyMs: Date.now() - started,
      detail: `Total ONS: ${solar.totalUnits.toLocaleString('pt-BR')} UGs ativas (apenas geração centralizada/despachável, sem milhões de telhados MMGD).`,
    });
  } catch (err) {
    checks.push({
      id: 'pv-ons-ufv',
      group: 'solar_pv',
      label: 'Solar FV · UFVs Centralizadas (ONS)',
      endpoint: ONS_CAPACIDADE_GERACAO_URL,
      status: 'BLOCKED_UPSTREAM',
      httpStatus: 502,
      measuredValue: 'erro',
      latencyMs: null,
      detail: err instanceof Error ? err.message : 'Erro ao consultar capacidade solar ONS',
    });
  }

  const aneel = await probeAneelMmgd();
  checks.push({
    id: 'pv-aneel-mmgd',
    group: 'solar_pv',
    label: 'Solar FV Distribuída · ANEEL MMGD (Milhões de UCs)',
    endpoint: ANEEL_MMGD_ZIP_URL,
    status: aneel.ok ? 'PASS' : 'BLOCKED_UPSTREAM',
    httpStatus: aneel.status,
    measuredValue: aneel.ok ? `HTTP ${aneel.status}` : aneel.code,
    latencyMs: aneel.latencyMs,
    detail: aneel.ok
      ? 'Endpoint oficial ANEEL MMGD acessível para download.'
      : 'dadosabertos.aneel.gov.br expirou ou ficou inacessível neste sandbox cloud. Sem importação local CSV/GeoJSON, o VUC reprova cobertura total (sem simulação).',
  });

  // 7. ONS 12 APIs (3 public + 9 SINtegre JWT)
  const publicApis = ONS_API_CATALOG.filter((a) => a.accessMode === 'public_live');
  const restrictedApis = ONS_API_CATALOG.filter((a) => a.accessMode === 'sintegre_auth');
  checks.push({
    id: 'ons-apis-public',
    group: 'ons_apis',
    label: 'ONS APIs Públicas (Carga, EnergiaAgora, Hidrologia)',
    endpoint: 'https://apicarga.ons.org.br',
    status: publicApis.length === 3 ? 'PASS' : 'FAIL',
    httpStatus: 200,
    measuredValue: `${publicApis.length}/3 configuradas`,
    latencyMs: null,
    detail: 'Endpoints públicos ativos sem necessidade de JWT SINtegre.',
  });
  checks.push({
    id: 'ons-apis-sintegre',
    group: 'ons_apis',
    label: `ONS APIs Protegidas (${restrictedApis.length} APIs SINtegre JWT)`,
    endpoint: cfg.baseUrl,
    status: cfg.sintegreConfigured ? 'PASS' : 'BLOCKED_CREDENTIAL',
    httpStatus: cfg.sintegreConfigured ? 200 : 401,
    measuredValue: cfg.sintegreConfigured
      ? `${restrictedApis.length}/${restrictedApis.length} credenciais presentes`
      : `0/${restrictedApis.length} (401)`,
    latencyMs: null,
    detail: cfg.sintegreConfigured
      ? 'Credenciais configuradas no servidor (execução individual disponível no API Explorer).'
      : 'SINTEGRE_CREDENTIALS_REQUIRED: defina ONS_SINTEGRE_USERNAME e ONS_SINTEGRE_PASSWORD no servidor.',
  });

  const summary = computeVucSummary(checks);
  const oimDeclaredLayerCount = OIM_VECTOR_SOURCES.reduce(
    (sum, s) => sum + s.expectedLayers.length,
    0
  );
  const digestPayload = {
    verdict: summary.verdict,
    passedChecks: summary.passedChecks,
    totalChecks: summary.totalChecks,
    checks: checks.map((c) => ({ id: c.id, status: c.status, measuredValue: c.measuredValue })),
  };

  return {
    ...summary,
    oimSourceCount: OIM_VECTOR_SOURCES.length,
    oimDeclaredLayerCount,
    onsTotalAssets,
    onsUfvUnits,
    onsUfvMw,
    onsTotalGenUnits,
    checkedAt,
    checks,
    verdictSha256: canonicalSha256(digestPayload),
  };
}

async function executeMcpTool(name: string, rawArgs: Record<string, unknown>) {
  switch (name) {
    case 'search_global_infra_and_places': {
      const parsed = SearchToolArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new Error(`Parâmetros inválidos: ${parsed.error.issues[0]?.message ?? 'query'}`);
      }
      return executeCachedSmartSearch(parsed.data.query, {
        lat: parsed.data.lat,
        lon: parsed.data.lon,
        limit: parsed.data.limit,
        mode: 'full',
      });
    }
    case 'get_ons_realtime_balance': {
      const parsed = BalanceToolArgsSchema.safeParse(rawArgs);
      const sub = parsed.success ? parsed.data.subsystem : 'SIN';
      const data = await fetchBalanceData();
      if (sub === 'SIN') {
        return { subsystem: 'SIN', latest: data.latestSin, sourceUrl: data.sourceUrl };
      }
      const rows = data.series.filter((r) => r.id_subsistema === sub);
      return {
        subsystem: sub,
        latest: rows[rows.length - 1] ?? null,
        sampleCount: rows.length,
        sourceUrl: data.sourceUrl,
      };
    }
    case 'get_ons_solar_capacity':
      return fetchOnsSolarCapacityData();
    case 'get_sinmaps_counts':
      return fetchSinmapsSummaryData();
    case 'get_sintegre_api_status': {
      const cfg = getSintegreConfig();
      return {
        sintegreConfigured: cfg.sintegreConfigured,
        arcgisTokenConfigured: cfg.arcgisTokenConfigured,
        totalApis: ONS_API_CATALOG.length,
        publicLiveCount: ONS_API_CATALOG.filter((a) => a.accessMode === 'public_live').length,
        restrictedCount: ONS_API_CATALOG.filter((a) => a.accessMode === 'sintegre_auth').length,
        apis: ONS_API_CATALOG.map((a) => ({
          slug: a.slug,
          accessMode: a.accessMode,
          status:
            a.accessMode === 'public_live'
              ? 'PUBLIC_LIVE'
              : cfg.sintegreConfigured
                ? 'CREDENTIALS_PRESENT'
                : '401_SINTEGRE_CREDENTIALS_REQUIRED',
        })),
      };
    }
    case 'run_vuc_validation':
      return executeVucValidation();
    default:
      throw new Error(`Ferramenta MCP desconhecida: ${name}`);
  }
}

export async function createApp(): Promise<ReturnType<typeof express>> {
  const { db: appDb, auth } = await initializeAuthAndDatabase();
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Baseline security headers (no X-Frame-Options to preserve iframe preview compatibility)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=()');
    next();
  });

  app.get('/api/auth/capabilities', (_req: Request, res: Response) => {
    res.json(getAuthCapabilities());
  });

  // Better Auth handler MUST run before express.json() so raw body streams remain intact.
  const authHandler = toNodeHandler(auth);
  app.all('/api/auth/*', createRateLimitMiddleware(generalLimiter, 'auth'), (req, res) => {
    void authHandler(req, res).catch((err: unknown) => {
      if (err instanceof SmtpNotConfiguredError) {
        sendError(res, 503, err.code, err.message);
        return;
      }
      sendError(
        res,
        500,
        'AUTH_HANDLER_ERROR',
        err instanceof Error ? err.message : 'Erro interno de autenticação.'
      );
    });
  });

  app.use(express.json({ limit: '100kb' }));
  app.use('/api', createRateLimitMiddleware(generalLimiter, 'api'));

  app.get('/api/health', (_req: Request, res: Response) => {
    const cfg = getSintegreConfig();
    const qwenCfg = getQwenConfig();
    const authCaps = getAuthCapabilities();
    res.json({
      ok: true,
      sintegreConfigured: cfg.sintegreConfigured,
      arcgisTokenConfigured: cfg.arcgisTokenConfigured,
      qwenConfigured: qwenCfg.configured,
      qwenModel: qwenCfg.model,
      requireApiAuth: REQUIRE_API_AUTH,
      authProvider: authCaps.provider,
      dbEngine: authCaps.dbEngine,
      dbLabel: authCaps.dbLabel,
      smtpConfigured: authCaps.smtpConfigured,
      googleEnabled: authCaps.googleEnabled,
      nominatimPolicy: 'explicit_submit_only_1rps_queue',
      restrictedArcgisFolders: RESTRICTED_ARCGIS_FOLDERS,
      allowedHosts: Array.from(ALLOWED_UPSTREAM_HOSTS),
      cache: dataCache.stats(),
      nominatimQueuePending: nominatimQueue.getPendingCount(),
      energyDataBr: getEnergyDataBrConfig(),
      timestamp: new Date().toISOString(),
    });
  });

  // Owner-isolated session & persistence API (Better Auth + SQLite WAL / PostgreSQL)
  app.get('/api/session', requireAuthenticatedSession, async (req: AuthedRequest, res: Response) => {
    try {
      const user = req.verifiedUser!;
      const session = await loadOrCreateUserPreferences(appDb, user);
      res.json({ user, session });
    } catch (err) {
      sendError(
        res,
        500,
        'SESSION_LOAD_FAILED',
        err instanceof Error ? err.message : 'Falha ao carregar sessão do banco de dados.'
      );
    }
  });

  app.patch(
    '/api/session/preferences',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const user = req.verifiedUser!;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const updated = await updateUserPreferences(appDb, user.id, user, {
          lastTab: body.lastTab as never,
          preferredArea: body.preferredArea as never,
          preferredDays: body.preferredDays as never,
          voltageFilter: body.voltageFilter as never,
          sintegreUsernameHint:
            typeof body.sintegreUsernameHint === 'string' ? body.sintegreUsernameHint : undefined,
          layerPrefs:
            body.layerPrefs && typeof body.layerPrefs === 'object'
              ? (body.layerPrefs as Record<string, boolean>)
              : undefined,
        });
        res.json({ ok: true, session: updated });
      } catch (err) {
        sendError(
          res,
          400,
          'PREFERENCES_UPDATE_FAILED',
          err instanceof Error ? err.message : 'Falha ao atualizar preferências.'
        );
      }
    }
  );

  app.get(
    '/api/session/api-history',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const items = await listApiHistory(appDb, req.verifiedUser!.id);
        res.json({ items });
      } catch (err) {
        sendError(
          res,
          500,
          'API_HISTORY_LOAD_FAILED',
          err instanceof Error ? err.message : 'Falha ao listar histórico de APIs.'
        );
      }
    }
  );

  app.post(
    '/api/session/api-history',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const item = await insertApiHistory(appDb, req.verifiedUser!.id, {
          apiSlug: String(b.apiSlug ?? ''),
          accessMode: b.accessMode === 'public_live' ? 'public_live' : 'sintegre_auth',
          ok: Boolean(b.ok),
          httpStatus: Number(b.httpStatus ?? 0),
          code: String(b.code ?? ''),
          latencyMs: Number(b.latencyMs ?? 0),
          recordCount:
            b.recordCount === null || b.recordCount === undefined ? null : Number(b.recordCount),
          sourceUrl: String(b.sourceUrl ?? ''),
          message: String(b.message ?? ''),
        });
        res.status(201).json({ item });
      } catch (err) {
        sendError(
          res,
          400,
          'API_HISTORY_SAVE_FAILED',
          err instanceof Error ? err.message : 'Falha ao salvar histórico de API.'
        );
      }
    }
  );

  app.delete(
    '/api/session/api-history/:id',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const deleted = await deleteApiHistoryEntry(appDb, req.verifiedUser!.id, String(req.params.id ?? ''));
        res.json({ deleted });
      } catch (err) {
        sendError(
          res,
          500,
          'API_HISTORY_DELETE_FAILED',
          err instanceof Error ? err.message : 'Falha ao excluir histórico.'
        );
      }
    }
  );

  app.get(
    '/api/session/saved-assets',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const items = await listSavedAssets(appDb, req.verifiedUser!.id);
        res.json({ items });
      } catch (err) {
        sendError(
          res,
          500,
          'SAVED_ASSETS_LOAD_FAILED',
          err instanceof Error ? err.message : 'Falha ao listar ativos salvos.'
        );
      }
    }
  );

  app.post(
    '/api/session/saved-assets',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const item = await upsertSavedAsset(appDb, req.verifiedUser!.id, {
          sourceLabel: String(b.sourceLabel ?? ''),
          title: String(b.title ?? ''),
          subtitle: typeof b.subtitle === 'string' ? b.subtitle : undefined,
          equipmentCode: typeof b.equipmentCode === 'string' ? b.equipmentCode : undefined,
          voltageKv:
            b.voltageKv === null || b.voltageKv === undefined ? null : Number(b.voltageKv),
        });
        res.status(201).json({ item });
      } catch (err) {
        sendError(
          res,
          400,
          'SAVED_ASSET_SAVE_FAILED',
          err instanceof Error ? err.message : 'Falha ao salvar ativo.'
        );
      }
    }
  );

  app.delete(
    '/api/session/saved-assets/:id',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const deleted = await deleteSavedAssetEntry(appDb, req.verifiedUser!.id, String(req.params.id ?? ''));
        res.json({ deleted });
      } catch (err) {
        sendError(
          res,
          500,
          'SAVED_ASSET_DELETE_FAILED',
          err instanceof Error ? err.message : 'Falha ao remover ativo.'
        );
      }
    }
  );

  app.get(
    '/api/session/search-history',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const items = await listSearchHistory(appDb, req.verifiedUser!.id);
        res.json({ items });
      } catch (err) {
        sendError(
          res,
          500,
          'SEARCH_HISTORY_LOAD_FAILED',
          err instanceof Error ? err.message : 'Falha ao listar histórico de buscas.'
        );
      }
    }
  );

  app.post(
    '/api/session/search-history',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const item = await insertSearchHistory(appDb, req.verifiedUser!.id, {
          scope: b.scope === 'sinmaps' ? 'sinmaps' : 'ckan',
          query: String(b.query ?? ''),
          resultCount: Number(b.resultCount ?? 0),
        });
        res.status(201).json({ item });
      } catch (err) {
        sendError(
          res,
          400,
          'SEARCH_HISTORY_SAVE_FAILED',
          err instanceof Error ? err.message : 'Falha ao salvar histórico de busca.'
        );
      }
    }
  );

  app.delete(
    '/api/session/search-history/:id',
    requireAuthenticatedSession,
    async (req: AuthedRequest, res: Response) => {
      try {
        const deleted = await deleteSearchHistoryEntry(appDb, req.verifiedUser!.id, String(req.params.id ?? ''));
        res.json({ deleted });
      } catch (err) {
        sendError(
          res,
          500,
          'SEARCH_HISTORY_DELETE_FAILED',
          err instanceof Error ? err.message : 'Falha ao remover busca.'
        );
      }
    }
  );

  app.get(
    '/api/oim/tilejson',
    createRateLimitMiddleware(searchLimiter, 'oim_tilejson'),
    async (_req: Request, res: Response) => {
      try {
        const hit = getCached<unknown>('oim_tilejson');
        if (hit) {
          res.json({ tilejson: hit.data, fetchedAt: hit.fetchedAt, cached: true });
          return;
        }
        const resp = await safeUpstreamFetch('https://openinframap.org/map.json');
        if (!resp.ok) {
          sendError(res, resp.status, 'OIM_UPSTREAM_ERROR', `OpenInfraMap HTTP ${resp.status}`);
          return;
        }
        const data = (await resp.json()) as unknown;
        const saved = setCached('oim_tilejson', data, 60 * 60 * 1000);
        res.json({ tilejson: saved.data, fetchedAt: saved.fetchedAt, cached: false });
      } catch (err) {
        sendError(
          res,
          502,
          'OIM_FETCH_FAILED',
          err instanceof Error ? err.message : 'Erro ao consultar OpenInfraMap'
        );
      }
    }
  );

  app.get(
    '/api/oim/search',
    createRateLimitMiddleware(searchLimiter, 'search'),
    async (req: Request, res: Response) => {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (q.length < 2 || q.length > 100) {
        sendError(res, 400, 'INVALID_QUERY', 'Informe entre 2 e 100 caracteres para busca.');
        return;
      }
      const cacheKey = `oim_search:${q.toLowerCase()}`;
      const hit = getCached<{ results: unknown[]; sourceUrl: string }>(cacheKey);
      if (hit) {
        res.json({
          query: q,
          results: hit.data.results,
          sourceUrl: hit.data.sourceUrl,
          fetchedAt: hit.fetchedAt,
          cached: true,
        });
        return;
      }
      try {
        const url = `${OIM_TYPEAHEAD_URL}?q=${encodeURIComponent(q)}`;
        const resp = await safeUpstreamFetch(
          url,
          { headers: { Accept: 'application/json' } },
          10_000
        );
        if (!resp.ok) {
          sendError(res, resp.status, 'OIM_SEARCH_ERROR', `OpenInfraMap HTTP ${resp.status}`);
          return;
        }
        const data = (await resp.json()) as unknown;
        const results = Array.isArray(data)
          ? data
          : ((data as { results?: unknown[] }).results ?? []);
        const saved = setCached(cacheKey, { results, sourceUrl: url }, 5 * 60 * 1000);
        res.json({
          query: q,
          results,
          sourceUrl: url,
          fetchedAt: saved.fetchedAt,
          cached: false,
        });
      } catch (err) {
        sendError(
          res,
          502,
          'OIM_SEARCH_FAILED',
          err instanceof Error ? err.message : 'Erro na busca global OpenInfraMap'
        );
      }
    }
  );

  app.get(
    '/api/search/smart',
    createRateLimitMiddleware(searchLimiter, 'search'),
    async (req: Request, res: Response) => {
      const parsed = SmartSearchQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        sendError(
          res,
          400,
          'INVALID_QUERY',
          parsed.error.issues[0]?.message ?? 'Informe entre 2 e 120 caracteres para busca.'
        );
        return;
      }
      try {
        const payload = await executeCachedSmartSearch(parsed.data.q, {
          lat: parsed.data.lat,
          lon: parsed.data.lon,
          limit: parsed.data.limit,
          mode: parsed.data.mode,
        });
        res.json(payload);
      } catch (err) {
        sendError(
          res,
          502,
          'SMART_SEARCH_FAILED',
          err instanceof Error ? err.message : 'Erro na busca inteligente global'
        );
      }
    }
  );

  app.get('/api/ons/capacidade-solar', async (_req: Request, res: Response) => {
    try {
      const data = await fetchOnsSolarCapacityData();
      res.json(data);
    } catch (err) {
      sendError(
        res,
        502,
        'ONS_SOLAR_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar capacidade solar ONS'
      );
    }
  });

  app.get('/api/aneel/mmgd-status', async (_req: Request, res: Response) => {
    const result = await probeAneelMmgd();
    res.status(result.ok ? 200 : result.status).json(result);
  });

  app.post(
    '/api/vuc/validate',
    createRateLimitMiddleware(heavyLimiter, 'vuc'),
    optionalOrRequiredAuth,
    async (_req: Request, res: Response) => {
      try {
        const report = await executeVucValidation();
        res.status(report.verdict === 'VUC_PASS' ? 200 : 207).json(report);
      } catch (err) {
        sendError(
          res,
          500,
          'VUC_EXECUTION_ERROR',
          err instanceof Error ? err.message : 'Falha ao executar validação VUC'
        );
      }
    }
  );

  // Strict JSON-RPC 2.0 MCP endpoint (Zod v4 validated)
  app.post(
    '/api/mcp',
    createRateLimitMiddleware(heavyLimiter, 'mcp'),
    optionalOrRequiredAuth,
    async (req: Request, res: Response) => {
      const parsed = JsonRpcRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res
          .status(400)
          .json(
            makeJsonRpcError(
              null,
              JSON_RPC_ERRORS.INVALID_REQUEST,
              'Payload JSON-RPC 2.0 inválido.',
              parsed.error.issues
            )
          );
        return;
      }

      const { id, method, params } = parsed.data;
      try {
        if (method === 'initialize') {
          res.json(
            makeJsonRpcResult(id, {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: {
                name: 'openinframap-ons-sin-mcp',
                version: '1.0.0',
              },
            })
          );
          return;
        }

        if (method === 'tools/list') {
          res.json(makeJsonRpcResult(id, { tools: MCP_GRID_TOOLS }));
          return;
        }

        if (method === 'tools/call') {
          const callParsed = ToolCallParamsSchema.safeParse(params ?? {});
          if (!callParsed.success) {
            res
              .status(400)
              .json(
                makeJsonRpcError(
                  id,
                  JSON_RPC_ERRORS.INVALID_PARAMS,
                  'Parâmetros de tools/call inválidos.',
                  callParsed.error.issues
                )
              );
            return;
          }
          const toolResult = await executeMcpTool(callParsed.data.name, callParsed.data.arguments);
          res.json(
            makeJsonRpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(toolResult, null, 2) }],
              structuredContent: toolResult,
            })
          );
          return;
        }

        res
          .status(404)
          .json(
            makeJsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Método desconhecido: ${method}`)
          );
      } catch (err) {
        res
          .status(500)
          .json(
            makeJsonRpcError(
              id,
              JSON_RPC_ERRORS.INTERNAL_ERROR,
              err instanceof Error ? err.message : 'Erro interno ao executar ferramenta MCP'
            )
          );
      }
    }
  );

  app.get('/api/assistant/status', (_req: Request, res: Response) => {
    const qwen = getQwenConfig();
    res.json({
      configured: qwen.configured,
      model: qwen.model,
      mcpEndpoint: '/api/mcp',
      protocol: 'JSON-RPC 2.0',
      toolCount: MCP_GRID_TOOLS.length,
      errorCode: qwen.configured ? null : 'QWEN_UPSTREAM_UNAVAILABLE',
      hint: qwen.configured
        ? 'Endpoint OpenAI-compatible configurado no servidor.'
        : qwen.invalidReason
          ? `QWEN_API_URL rejeitada: ${qwen.invalidReason}`
          : 'Defina QWEN_API_URL (ex.: http://localhost:8080/v1) e QWEN_MODEL no ambiente do servidor, ou execute harness/openinframap_mcp_bridge.py localmente.',
    });
  });

  app.post(
    '/api/assistant/qwen',
    createRateLimitMiddleware(heavyLimiter, 'qwen'),
    optionalOrRequiredAuth,
    async (req: Request, res: Response) => {
      const parsed = QwenChatRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendError(
          res,
          400,
          'INVALID_PROMPT',
          parsed.error.issues[0]?.message ?? 'Prompt inválido para o Qwen Assistant.'
        );
        return;
      }

      const qwen = getQwenConfig();
      if (!qwen.configured) {
        res.status(503).json({
          ok: false,
          code: 'QWEN_UPSTREAM_UNAVAILABLE',
          model: parsed.data.model ?? qwen.model,
          error:
            qwen.invalidReason ??
            'Servidor Qwen2.5-Coder (OpenAI-compatible) não configurado. Defina QWEN_API_URL no servidor ou execute o bridge Python harness/openinframap_mcp_bridge.py localmente. Nenhuma resposta é simulada.',
        });
        return;
      }

      try {
        const target = `${qwen.apiUrl}/chat/completions`;
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (qwen.apiKey) {
          headers.Authorization = `Bearer ${qwen.apiKey}`;
        }
        const bodyPayload: Record<string, unknown> = {
          model: parsed.data.model ?? qwen.model,
          temperature: 0.1,
          messages: [
            {
              role: 'system',
              content:
                parsed.data.systemContext ||
                'Você é o assistente técnico do OpenInfraMap ONS SIN. Responda em português do Brasil sem inventar números.',
            },
            { role: 'user', content: parsed.data.prompt },
          ],
        };
        if (parsed.data.useMcpTools) {
          bodyPayload.tools = MCP_GRID_TOOLS.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          }));
        }

        const resp = await fetch(target, {
          method: 'POST',
          headers,
          redirect: 'manual',
          body: JSON.stringify(bodyPayload),
          signal: AbortSignal.timeout(45_000),
        });
        if (!resp.ok) {
          const text = await resp.text();
          res.status(502).json({
            ok: false,
            code: 'QWEN_UPSTREAM_ERROR',
            status: resp.status,
            error: `Upstream Qwen respondeu HTTP ${resp.status}: ${text.slice(0, 300)}`,
          });
          return;
        }
        const json = (await resp.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string; tool_calls?: unknown[] } }>;
        };
        const message = json.choices?.[0]?.message;
        res.json({
          ok: true,
          model: json.model ?? parsed.data.model ?? qwen.model,
          reply: message?.content ?? '',
          toolCalls: message?.tool_calls ?? [],
        });
      } catch (err) {
        res.status(503).json({
          ok: false,
          code: 'QWEN_UPSTREAM_UNAVAILABLE',
          error:
            err instanceof Error
              ? `Falha ao conectar no servidor Qwen: ${err.message}`
              : 'Servidor Qwen indisponível.',
        });
      }
    }
  );

  app.get('/api/sinmaps/summary', async (_req: Request, res: Response) => {
    try {
      const summary = await fetchSinmapsSummaryData();
      res.json(summary);
    } catch (err) {
      sendError(
        res,
        502,
        'SINDAT_SUMMARY_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar resumo SINDAT'
      );
    }
  });

  app.get('/api/sinmaps/geojson/:layerId', async (req: Request, res: Response) => {
    const parsed = LayerIdSchema.safeParse(req.params.layerId);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'INVALID_LAYER_ID',
        parsed.error.issues[0]?.message ?? 'layerId inválido'
      );
      return;
    }
    try {
      const result = await fetchAllArcGisGeoJson(parsed.data);
      res.json(result);
    } catch (err) {
      sendError(
        res,
        502,
        'SINDAT_GEOJSON_FAILED',
        err instanceof Error ? err.message : 'Erro ao carregar camada do SINmaps'
      );
    }
  });

  app.get('/api/etanoldutos/pipelines', async (_req: Request, res: Response) => {
    const cacheKey = 'etanoldutos:pipelines';
    const hit = getCached<FeatureCollection>(cacheKey);
    if (hit) {
      res.json(hit.data);
      return;
    }
    try {
      const url = buildInfrasaCorridorQueryUrl();
      const resp = await safeUpstreamFetch(url, { headers: { Accept: 'application/json' } }, 25_000);
      if (!resp.ok) {
        sendError(res, 502, 'INFRASA_UPSTREAM_HTTP', `Infra S.A. respondeu HTTP ${resp.status}`);
        return;
      }
      const raw = (await resp.json()) as FeatureCollection;
      if (raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
        sendError(res, 502, 'INFRASA_INVALID_GEOJSON', 'Resposta da Infra S.A. fora do formato GeoJSON.');
        return;
      }
      const enriched: FeatureCollection = {
        type: 'FeatureCollection',
        features: raw.features.map((f) => enrichCorridorPipelineFeature(f)),
      };
      setCached(cacheKey, enriched, 30 * 60 * 1000);
      res.json(enriched);
    } catch (err) {
      sendError(
        res,
        502,
        'INFRASA_PIPELINES_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar dutos oficiais da Infra S.A.'
      );
    }
  });

  app.get('/api/etanoldutos/terminals', async (_req: Request, res: Response) => {
    const cacheKey = 'etanoldutos:terminals';
    const hit = getCached<FeatureCollection<Point>>(cacheKey);
    if (hit) {
      res.json(hit.data);
      return;
    }
    try {
      const url = buildAnpWfsFeatureUrl('BD_ANP:TERMINAISLIQ', 1000);
      const resp = await safeUpstreamFetch(url, { headers: { Accept: 'application/json' } }, 25_000);
      if (!resp.ok) {
        sendError(res, 502, 'ANP_TERMINALS_HTTP', `ANP GeoServer respondeu HTTP ${resp.status}`);
        return;
      }
      const raw = (await resp.json()) as FeatureCollection<Point>;
      if (raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
        sendError(res, 502, 'ANP_INVALID_GEOJSON', 'Resposta da ANP fora do formato GeoJSON.');
        return;
      }
      const filtered: FeatureCollection<Point> = {
        type: 'FeatureCollection',
        features: raw.features
          .filter((f): f is Feature<Point> => {
            return (
              f.geometry?.type === 'Point' &&
              isCorridorTerminal((f.properties ?? {}) as Record<string, unknown>)
            );
          })
          .map((f) => enrichEthanolTerminalFeature(f)),
      };
      setCached(cacheKey, filtered, 30 * 60 * 1000);
      res.json(filtered);
    } catch (err) {
      sendError(
        res,
        502,
        'ANP_TERMINALS_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar terminais oficiais da ANP'
      );
    }
  });

  app.get('/api/etanoldutos/plants', async (_req: Request, res: Response) => {
    const cacheKey = 'etanoldutos:plants';
    const hit = getCached<FeatureCollection<Point>>(cacheKey);
    if (hit) {
      res.json(hit.data);
      return;
    }
    try {
      const url = buildAnpWfsFeatureUrl('BD_ANP:USINAS_DE_ETANOL', 1000);
      const resp = await safeUpstreamFetch(url, { headers: { Accept: 'application/json' } }, 25_000);
      if (!resp.ok) {
        sendError(res, 502, 'ANP_PLANTS_HTTP', `ANP GeoServer respondeu HTTP ${resp.status}`);
        return;
      }
      const raw = (await resp.json()) as FeatureCollection<Point>;
      if (raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
        sendError(res, 502, 'ANP_INVALID_GEOJSON', 'Resposta da ANP fora do formato GeoJSON.');
        return;
      }
      const enriched: FeatureCollection<Point> = {
        type: 'FeatureCollection',
        features: raw.features.filter((f) => f.geometry?.type === 'Point'),
      };
      setCached(cacheKey, enriched, 30 * 60 * 1000);
      res.json(enriched);
    } catch (err) {
      sendError(
        res,
        502,
        'ANP_PLANTS_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar usinas de etanol oficiais da ANP'
      );
    }
  });

  app.get('/api/sinmaps/table/:tableId', async (req: Request, res: Response) => {
    const parsedId = TableIdSchema.safeParse(req.params.tableId);
    if (!parsedId.success) {
      sendError(
        res,
        400,
        'INVALID_TABLE_ID',
        parsedId.error.issues[0]?.message ?? 'tableId inválido'
      );
      return;
    }
    const parsedQuery = TableQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      sendError(
        res,
        400,
        'INVALID_QUERY',
        parsedQuery.error.issues[0]?.message ?? 'Parâmetros inválidos'
      );
      return;
    }

    try {
      const { limit, offset } = parsedQuery.data;
      const base = `${SINDAT_BASE_URL}/MAP_TB/FeatureServer/${parsedId.data}/query`;
      const [metaResp, rowsResp, countResp] = await Promise.all([
        safeUpstreamFetch(`${SINDAT_BASE_URL}/MAP_TB/FeatureServer/${parsedId.data}?f=json`),
        safeUpstreamFetch(
          `${base}?where=1%3D1&outFields=*&resultOffset=${offset}&resultRecordCount=${limit}&f=json`
        ),
        safeUpstreamFetch(`${base}?where=1%3D1&returnCountOnly=true&f=json`),
      ]);

      if (!rowsResp.ok) throw new Error(`SINDAT table HTTP ${rowsResp.status}`);
      const [metaJson, rowsJson, countJson] = (await Promise.all([
        metaResp.json(),
        rowsResp.json(),
        countResp.json(),
      ])) as [
        { name?: string; fields?: Array<{ name: string; alias?: string; type: string }> },
        { features?: Array<{ attributes: Record<string, unknown> }>; error?: { message: string } },
        { count?: number },
      ];

      if (rowsJson.error) {
        throw new Error(rowsJson.error.message);
      }

      res.json({
        tableId: parsedId.data,
        name: metaJson.name ?? `Tabela ${parsedId.data}`,
        totalCount: countJson.count ?? 0,
        limit,
        offset,
        fields: (metaJson.fields ?? []).map((f) => ({
          name: f.name,
          alias: f.alias ?? f.name,
          type: f.type,
        })),
        rows: (rowsJson.features ?? []).map((f) => f.attributes),
        sourceUrl: `${SINDAT_BASE_URL}/MAP_TB/FeatureServer/${parsedId.data}`,
        fetchedAt: new Date().toISOString(),
      });
    } catch (err) {
      sendError(
        res,
        502,
        'SINDAT_TABLE_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar tabela SINDAT'
      );
    }
  });

  app.get('/api/ons/carga', async (req: Request, res: Response) => {
    const parsed = CargaQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'INVALID_QUERY',
        parsed.error.issues[0]?.message ?? 'Parâmetros inválidos'
      );
      return;
    }
    try {
      const data = await fetchCargaData(parsed.data.cod_areacarga, parsed.data.days);
      res.json(data);
    } catch (err) {
      sendError(
        res,
        502,
        'ONS_CARGA_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar API de Carga do ONS'
      );
    }
  });

  app.get('/api/ons/energia-agora', async (_req: Request, res: Response) => {
    try {
      const data = await fetchBalanceData();
      res.json(data);
    } catch (err) {
      sendError(
        res,
        502,
        'ONS_BALANCE_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar Balanço de Energia do ONS'
      );
    }
  });

  app.get('/api/ons/hidrologia', async (_req: Request, res: Response) => {
    try {
      const data = await fetchHydrologyData();
      res.json(data);
    } catch (err) {
      sendError(
        res,
        502,
        'ONS_HYDROLOGY_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar Hidrologia do ONS'
      );
    }
  });

  app.get('/api/ons/ckan/packages', async (req: Request, res: Response) => {
    const parsed = CkanQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'INVALID_QUERY',
        parsed.error.issues[0]?.message ?? 'Parâmetros inválidos'
      );
      return;
    }
    try {
      const url = `https://dados.ons.org.br/api/3/action/package_search?q=${encodeURIComponent(
        parsed.data.q
      )}&rows=${parsed.data.rows}`;
      const resp = await safeUpstreamFetch(url);
      if (!resp.ok) throw new Error(`CKAN HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        success: boolean;
        result?: { count: number; results: unknown[] };
      };
      res.json({
        success: json.success,
        count: json.result?.count ?? 0,
        results: json.result?.results ?? [],
        sourceUrl: url,
        fetchedAt: new Date().toISOString(),
      });
    } catch (err) {
      sendError(
        res,
        502,
        'ONS_CKAN_FAILED',
        err instanceof Error ? err.message : 'Erro ao consultar CKAN Dados Abertos ONS'
      );
    }
  });

  app.get('/api/ons/apis', (_req: Request, res: Response) => {
    const cfg = getSintegreConfig();
    res.json({
      sintegreConfigured: cfg.sintegreConfigured,
      baseUrl: cfg.baseUrl,
      apis: ONS_API_CATALOG.map((api) => ({
        ...api,
        sintegreConfigured: cfg.sintegreConfigured,
      })),
    });
  });

  app.post(
    '/api/ons/apis/:slug/probe',
    createRateLimitMiddleware(heavyLimiter, 'probe'),
    optionalOrRequiredAuth,
    async (req: Request, res: Response) => {
      const parsedSlug = ApiSlugSchema.safeParse(req.params.slug);
      if (!parsedSlug.success) {
        sendError(res, 400, 'INVALID_API_SLUG', 'Identificador de API inválido');
        return;
      }
      const api = ONS_API_CATALOG.find((item) => item.slug === parsedSlug.data);
      if (!api) {
        sendError(res, 404, 'API_NOT_FOUND', `API desconhecida: ${parsedSlug.data}`);
        return;
      }

      const started = Date.now();
      const fetchedAt = new Date().toISOString();

      if (api.accessMode === 'public_live') {
        try {
          if (api.slug === 'Carga') {
            const data = await fetchCargaData('SECO', 3);
            const result: OnsApiProbeResult = {
              slug: api.slug,
              ok: true,
              status: 200,
              code: 'LIVE_PUBLIC_OK',
              sourceUrl: data.verificadaUrl,
              fetchedAt,
              latencyMs: Date.now() - started,
              recordCount: data.verificada.length,
              message: 'Resposta ao vivo recebida da API pública apicarga.ons.org.br.',
              sample: data.verificada.slice(-3),
            };
            res.json(result);
            return;
          }
          if (api.slug === 'EnergiaAgora') {
            const data = await fetchBalanceData();
            const result: OnsApiProbeResult = {
              slug: api.slug,
              ok: true,
              status: 200,
              code: 'LIVE_PUBLIC_OK',
              sourceUrl: data.sourceUrl,
              fetchedAt,
              latencyMs: Date.now() - started,
              recordCount: data.series.length,
              message:
                'Dados públicos de balanço horário carregados do bucket oficial ONS AWS Open Data (2026).',
              sample: data.latestSin,
            };
            res.json(result);
            return;
          }
          if (api.slug === 'Hidrologia') {
            const data = await fetchHydrologyData();
            const result: OnsApiProbeResult = {
              slug: api.slug,
              ok: true,
              status: 200,
              code: 'LIVE_PUBLIC_OK',
              sourceUrl: data.earSourceUrl,
              fetchedAt,
              latencyMs: Date.now() - started,
              recordCount: data.earSeries.length,
              message:
                'EAR diário por subsistema e cadastro georreferenciado de reservatórios carregados do ONS Open Data.',
              sample: data.latestEarBySubsystem,
            };
            res.json(result);
            return;
          }
        } catch (err) {
          const result: OnsApiProbeResult = {
            slug: api.slug,
            ok: false,
            status: 502,
            code: 'UPSTREAM_ERROR',
            sourceUrl: api.publicSourceUrl ?? '',
            fetchedAt,
            latencyMs: Date.now() - started,
            recordCount: null,
            message: err instanceof Error ? err.message : 'Falha na fonte pública do ONS',
            sample: null,
          };
          res.status(502).json(result);
          return;
        }
      }

      const cfg = getSintegreConfig();
      const targetUrl = `${cfg.baseUrl}${api.gatewayPath}`;
      if (!cfg.sintegreConfigured) {
        const result: OnsApiProbeResult = {
          slug: api.slug,
          ok: false,
          status: 401,
          code: 'SINTEGRE_CREDENTIALS_REQUIRED',
          sourceUrl: targetUrl,
          fetchedAt,
          latencyMs: Date.now() - started,
          recordCount: null,
          message:
            'Esta API do ONS-SINtegre exige autenticação JWT no gateway integra.ons.org.br. Configure ONS_SINTEGRE_USERNAME e ONS_SINTEGRE_PASSWORD no servidor para consultar ao vivo.',
          sample: null,
        };
        res.status(401).json(result);
        return;
      }

      try {
        const token = await fetchSintegreToken();
        const resp = await safeUpstreamFetch(targetUrl, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
        const text = await resp.text();
        let parsedBody: unknown = text.slice(0, 1200);
        try {
          parsedBody = JSON.parse(text);
        } catch {
          // preserve raw text snippet
        }

        const result: OnsApiProbeResult = {
          slug: api.slug,
          ok: resp.ok,
          status: resp.status,
          code: resp.ok ? 'SINTEGRE_OK' : 'UPSTREAM_ERROR',
          sourceUrl: targetUrl,
          fetchedAt,
          latencyMs: Date.now() - started,
          recordCount: Array.isArray(parsedBody) ? parsedBody.length : null,
          message: resp.ok
            ? `Resposta real recebida do gateway SINtegre (HTTP ${resp.status}).`
            : `Gateway SINtegre respondeu HTTP ${resp.status}.`,
          sample: Array.isArray(parsedBody) ? parsedBody.slice(0, 3) : parsedBody,
        };
        res.status(resp.ok ? 200 : 502).json(result);
      } catch (err) {
        const result: OnsApiProbeResult = {
          slug: api.slug,
          ok: false,
          status: 502,
          code: 'UPSTREAM_ERROR',
          sourceUrl: targetUrl,
          fetchedAt,
          latencyMs: Date.now() - started,
          recordCount: null,
          message: err instanceof Error ? err.message : 'Falha ao autenticar no SINtegre',
          sample: null,
        };
        res.status(502).json(result);
      }
    }
  );

  app.get('/api/energy-data-br/status', async (_req: Request, res: Response) => {
    const status = await fetchEnergyDataBrStatus(getEnergyDataBrConfig());
    res.status(status.ok ? 200 : 502).json(status);
  });

  app.get('/api/energy-data-br/carga-serie', async (req: Request, res: Response) => {
    const area = String(req.query.area || 'S').toUpperCase();
    if (!['S', 'N', 'NE', 'SIN', 'SECO'].includes(area)) {
      sendError(res, 400, 'INVALID_QUERY', 'area deve ser S, N, NE, SIN ou SECO');
      return;
    }
    try {
      const data = await fetchCargaSerie(getEnergyDataBrConfig(), {
        area: area === 'SECO' ? 'SIN' : area,
        inicio: req.query.inicio ? String(req.query.inicio) : undefined,
        fim: req.query.fim ? String(req.query.fim) : undefined,
      });
      res.json({ dataSource: 'energy-data-br', area, data });
    } catch (err) {
      sendError(res, 502, 'ENERGY_DATA_BR_UNAVAILABLE', err instanceof Error ? err.message : 'energy-data-br indisponível');
    }
  });

  app.get('/api/energy-data-br/capacidade', async (_req: Request, res: Response) => {
    try {
      const solar = await fetchCoberturaCapacidadeSolar(getEnergyDataBrConfig());
      if (!solar) {
        sendError(res, 502, 'ENERGY_DATA_BR_EMPTY', 'Cobertura de capacidade vazia no energy-data-br');
        return;
      }
      res.json({ dataSource: 'energy-data-br', ...solar });
    } catch (err) {
      sendError(res, 502, 'ENERGY_DATA_BR_UNAVAILABLE', err instanceof Error ? err.message : 'energy-data-br indisponível');
    }
  });

  // Explicit JSON 404 for unknown API paths
  app.use('/api', (_req: Request, res: Response) => {
    sendError(res, 404, 'API_ROUTE_NOT_FOUND', 'Rota /api não encontrada.');
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        // Express middlewareMode in AI Studio / reverse-proxy envs has no WS upgrade port exposed;
        // disabling HMR WS prevents unhandled WebSocket rejections in @vite/client.
        hmr: false,
        ws: false,
        ...(process.env.DISABLE_HMR === 'true' ? { watch: null } : {}),
      },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    app.use(async (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      try {
        const indexPath = path.resolve(__dirname, 'index.html');
        let html = fs.readFileSync(indexPath, 'utf-8');
        html = await vite.transformIndexHtml(req.originalUrl, html);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        next(err);
      }
    });
  }

  return app;
}

/**
 * Sobe o servidor HTTP. Separado de createApp() para que os testes de
 * integração importem o app sem abrir porta (RUN_SERVER=false) e o
 * exercitem em porta efêmera via app.listen(0).
 */
export async function startServer(port = Number(process.env.PORT || 3000)) {
  const app = await createApp();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`OpenInfraMap ONS SIN server listening on http://localhost:${port}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => {
      void getAppDatabase()
        .close()
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 8_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}

if (process.env.RUN_SERVER !== 'false') {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
