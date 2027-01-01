/**
 * energyDataBrClient.ts — cliente do serviço `energy-data-br` (ETL Python/SQLite)
 * como fonte histórica/cobertura do InfraEnergia, com fallback ONS ao vivo.
 *
 * Configuração (env, somente servidor):
 *   ENERGY_DATA_BR_BASE_URL  default http://127.0.0.1:8000
 *   ENERGY_DATA_BR_MODE      hybrid (default) | energy-data-br | direct
 *   ENERGY_DATA_BR_TOKEN     opcional (Bearer), se o upstream exigir
 *   ENERGY_DATA_BR_TIMEOUT_MS default 8000
 *
 * Segurança: este cliente NÃO usa safeUpstreamFetch/ALLOWED_UPSTREAM_HOSTS
 * porque o upstream é um serviço interno configurado pelo operador (pode ser
 * loopback). Em compensação, a URL é montada somente a partir da base
 * configurada + caminhos fixos validados; nenhum parâmetro do usuário entra
 * como host. HTTPS é exigido fora de loopback.
 */
import type { OnsBalancePoint, OnsEarPoint } from '../shared/onsCatalog.ts';
import type {
  OnsSolarCapacityReport,
  OnsSolarSubsystemStat,
} from '../utils/vucValidator.ts';

export type EnergyDataBrMode = 'hybrid' | 'energy-data-br' | 'direct';
export type DataSourceId = 'energy-data-br' | 'ons-live';

export interface EnergyDataBrConfig {
  baseUrl: string;
  mode: EnergyDataBrMode;
  token: string;
  timeoutMs: number;
  configured: boolean;
}

export interface SourceMeta {
  dataSource: DataSourceId;
  sourceUrl: string;
  /** instante mais recente dos dados retornados (ISO ou texto da fonte) */
  asOf: string | null;
  fallbackUsed: boolean;
  fallbackReason?: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function getEnergyDataBrConfig(
  env: Record<string, string | undefined> = process.env
): EnergyDataBrConfig {
  const rawBase = (env.ENERGY_DATA_BR_BASE_URL || 'http://127.0.0.1:8000').trim().replace(/\/+$/, '');
  const modeRaw = (env.ENERGY_DATA_BR_MODE || 'hybrid').trim().toLowerCase();
  const mode: EnergyDataBrMode =
    modeRaw === 'energy-data-br' || modeRaw === 'direct' ? modeRaw : 'hybrid';
  const timeoutMs = Math.max(500, Math.min(30_000, Number(env.ENERGY_DATA_BR_TIMEOUT_MS || 8000) || 8000));
  let configured = false;
  try {
    const u = new URL(rawBase);
    const isLoopback = LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
    configured = Boolean(u.hostname) && (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback)) && !u.username && !u.password;
  } catch {
    configured = false;
  }
  return {
    baseUrl: rawBase,
    mode,
    token: (env.ENERGY_DATA_BR_TOKEN || '').trim(),
    timeoutMs,
    configured,
  };
}

/** Monta URL do upstream apenas com caminho fixo + query validada. */
export function buildEnergyDataBrUrl(
  cfg: EnergyDataBrConfig,
  path: string,
  query: Record<string, string | number | undefined> = {}
): string {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') qs.set(k, String(v));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return `${base}${path.startsWith('/') ? path : `/${path}`}${suffix}`;
}

async function fetchJson(
  url: string,
  cfg: EnergyDataBrConfig,
  fetchImpl: FetchLike
): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  const resp = await fetchImpl(url, { headers, signal: AbortSignal.timeout(cfg.timeoutMs) });
  if (!resp.ok) throw new Error(`energy-data-br HTTP ${resp.status} em ${url}`);
  return resp.json() as Promise<unknown>;
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

/* ------------------------- mapeamentos (puro, testável) ------------------------- */

export interface CoberturaBalancoRow {
  cod_subsistema?: unknown;
  din_instante?: unknown;
  val_ger_hidraulica?: unknown;
  val_ger_termica?: unknown;
  val_ger_eolica?: unknown;
  val_ger_fotovoltaica?: unknown;
  val_ger_mmgd?: unknown;
  val_carga?: unknown;
}

/** /cobertura/balanco (energy-data-br) -> OnsBalancePoint[] (contrato atual). */
export function mapBalancoToOnsPoints(payload: unknown): OnsBalancePoint[] {
  const rows = (payload as { subsistemas?: CoberturaBalancoRow[] })?.subsistemas;
  if (!Array.isArray(rows)) return [];
  const points: OnsBalancePoint[] = [];
  for (const r of rows) {
    const sub = str(r.cod_subsistema);
    const instante = str(r.din_instante);
    if (!sub || !instante) continue;
    points.push({
      id_subsistema: sub,
      nom_subsistema: sub,
      din_instante: instante,
      val_gerhidraulica: num(r.val_ger_hidraulica),
      val_gertermica: num(r.val_ger_termica),
      val_gereolica: num(r.val_ger_eolica),
      val_gersolar: num(r.val_ger_fotovoltaica),
      val_carga: num(r.val_carga),
      // energy-data-br não guarda intercâmbio/mmGD separados neste dataset
      val_intercambio: 0,
    });
  }
  return points;
}

export interface CoberturaEarRow {
  cod_subsistema?: unknown;
  din_referencia?: unknown;
  val_ear_percent?: unknown;
  val_earmwh?: unknown;
}

/** /cobertura/hidrologia.ear (energy-data-br) -> OnsEarPoint[] */
export function mapEarToOnsPoints(payload: unknown): OnsEarPoint[] {
  const rows = (payload as { ear?: CoberturaEarRow[] })?.ear;
  if (!Array.isArray(rows)) return [];
  const points: OnsEarPoint[] = [];
  for (const r of rows) {
    const sub = str(r.cod_subsistema);
    const data = str(r.din_referencia);
    if (!sub || !data) continue;
    points.push({
      id_subsistema: sub,
      nom_subsistema: sub,
      ear_data: data,
      ear_max_subsistema: 0,
      ear_verif_subsistema_mwmes: num(r.val_earmwh),
      ear_verif_subsistema_percentual: num(r.val_ear_percent),
    });
  }
  return points;
}

export interface CoberturaCapacidadeRow {
  cod_subsistema?: unknown;
  tipo?: unknown;
  capacidade_mw?: unknown;
  usinas?: unknown;
}

export type SolarCapacityFromCobertura = OnsSolarCapacityReport;

function isSolarTipo(tipo: string): boolean {
  const tt = tipo.toUpperCase();
  return tt.includes('FOTOVOLT') || tt === 'UFV' || tt.includes('SOLAR');
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/**
 * /cobertura/capacidade (energy-data-br: linhas por cod_subsistema + tipo,
 * com capacidade_mw e usinas) -> OnsSolarCapacityReport, mesmo contrato de
 * computeOnsSolarCapacity (ONS ao vivo). O upstream de cobertura nao guarda
 * UF nem usinas individuais, entao byState/samplePlants ficam vazios.
 */
export function mapCapacidadeToSolar(payload: unknown): SolarCapacityFromCobertura | null {
  if (!Array.isArray(payload)) return null;
  let totalMw = 0;
  let totalUnits = 0;
  let ufvMw = 0;
  let ufvUnits = 0;
  const bySub = new Map<string, OnsSolarSubsystemStat>();
  for (const raw of payload as CoberturaCapacidadeRow[]) {
    const mw = num(raw.capacidade_mw);
    const units = num(raw.usinas);
    totalMw += mw;
    totalUnits += units;
    if (!isSolarTipo(str(raw.tipo))) continue;
    ufvMw += mw;
    ufvUnits += units;
    const sub = str(raw.cod_subsistema) || 'N/D';
    const cur = bySub.get(sub) ?? { subsystem: sub, mw: 0, units: 0 };
    cur.mw += mw;
    cur.units += units;
    bySub.set(sub, cur);
  }
  if (ufvUnits <= 0 && ufvMw <= 0) return null;
  return {
    totalUnits,
    totalMw: round1(totalMw),
    ufvUnits,
    ufvMw: round1(ufvMw),
    byState: [],
    bySubsystem: Array.from(bySub.values())
      .map((s) => ({ ...s, mw: round1(s.mw) }))
      .sort((a, b) => b.mw - a.mw),
    samplePlants: [],
  };
}

/* ------------------------------ chamadas com fallback ------------------------------ */

export interface WithSource<T> {
  data: T;
  meta: SourceMeta;
}

/**
 * Executa `primary` (energy-data-br) respeitando o mode; em falha/vazio ou
 * mode=direct, executa `fallback` (ONS ao vivo). mode=energy-data-br nunca
 * chama o fallback — propaga o erro do upstream.
 */
export async function withFallback<T>(
  cfg: EnergyDataBrConfig,
  primary: (urlBase: string) => Promise<{ data: T; sourceUrl: string; asOf: string | null; empty?: boolean }>,
  fallback: () => Promise<T>,
  fetchImpl: FetchLike = fetch as FetchLike
): Promise<WithSource<T>> {
  void fetchImpl;
  if (cfg.mode === 'direct') {
    const data = await fallback();
    return { data, meta: { dataSource: 'ons-live', sourceUrl: '', asOf: null, fallbackUsed: false } };
  }
  if (!cfg.configured) {
    if (cfg.mode === 'energy-data-br') throw new Error('ENERGY_DATA_BR_BASE_URL inválida ou insegura.');
    const data = await fallback();
    return {
      data,
      meta: { dataSource: 'ons-live', sourceUrl: '', asOf: null, fallbackUsed: true, fallbackReason: 'ENERGY_DATA_BR_BASE_URL inválida' },
    };
  }
  try {
    const r = await primary(cfg.baseUrl);
    if (r.empty) throw new Error('energy-data-br retornou série vazia');
    return {
      data: r.data,
      meta: { dataSource: 'energy-data-br', sourceUrl: r.sourceUrl, asOf: r.asOf, fallbackUsed: false },
    };
  } catch (err) {
    if (cfg.mode === 'energy-data-br') throw err;
    const data = await fallback();
    return {
      data,
      meta: {
        dataSource: 'ons-live',
        sourceUrl: '',
        asOf: null,
        fallbackUsed: true,
        fallbackReason: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export async function fetchCoberturaBalanco(
  cfg: EnergyDataBrConfig,
  fetchImpl: FetchLike = fetch as FetchLike
): Promise<OnsBalancePoint[]> {
  const url = buildEnergyDataBrUrl(cfg, '/cobertura/balanco');
  const payload = await fetchJson(url, cfg, fetchImpl);
  return mapBalancoToOnsPoints(payload);
}

export async function fetchCoberturaHidrologiaEar(
  cfg: EnergyDataBrConfig,
  fetchImpl: FetchLike = fetch as FetchLike
): Promise<OnsEarPoint[]> {
  const url = buildEnergyDataBrUrl(cfg, '/cobertura/hidrologia');
  const payload = await fetchJson(url, cfg, fetchImpl);
  return mapEarToOnsPoints(payload);
}

export async function fetchCoberturaCapacidadeSolar(
  cfg: EnergyDataBrConfig,
  fetchImpl: FetchLike = fetch as FetchLike
): Promise<SolarCapacityFromCobertura | null> {
  const url = buildEnergyDataBrUrl(cfg, '/cobertura/capacidade');
  const payload = await fetchJson(url, cfg, fetchImpl);
  return mapCapacidadeToSolar(payload);
}

export async function fetchCargaSerie(
  cfg: EnergyDataBrConfig,
  params: { area: string; inicio?: string; fim?: string },
  fetchImpl: FetchLike = fetch as FetchLike
): Promise<unknown> {
  const url = buildEnergyDataBrUrl(cfg, '/carga/serie', params);
  return fetchJson(url, cfg, fetchImpl);
}

export async function fetchEnergyDataBrStatus(
  cfg: EnergyDataBrConfig,
  fetchImpl: FetchLike = fetch as FetchLike
): Promise<{ ok: boolean; latencyMs: number; baseUrl: string; mode: EnergyDataBrMode; configured: boolean; error?: string }> {
  const started = Date.now();
  if (!cfg.configured) {
    return { ok: false, latencyMs: 0, baseUrl: cfg.baseUrl, mode: cfg.mode, configured: false, error: 'ENERGY_DATA_BR_BASE_URL inválida ou insegura' };
  }
  try {
    const url = buildEnergyDataBrUrl(cfg, '/');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const resp = await fetchImpl(url, { headers, signal: AbortSignal.timeout(cfg.timeoutMs) });
    return { ok: resp.ok, latencyMs: Date.now() - started, baseUrl: cfg.baseUrl, mode: cfg.mode, configured: true, ...(resp.ok ? {} : { error: `HTTP ${resp.status}` }) };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, baseUrl: cfg.baseUrl, mode: cfg.mode, configured: true, error: err instanceof Error ? err.message : String(err) };
  }
}
