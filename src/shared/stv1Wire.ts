export type HarnessWireFormat = 'stv1' | 'json';

export type HarnessAxis = 'GRID' | 'SIN' | 'OIM' | 'VUC' | 'SYS';

export interface WireComparisonStats {
  jsonBytes: number;
  stv1Bytes: number;
  reductionPct: number;
  jsonEstTokens: number;
  stv1EstTokens: number;
}

export interface RuntimeResourceSnapshot {
  platform: string;
  arch: string;
  nodeVersion: string;
  cpuCount: number;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  totalMemMb: number;
  freeMemMb: number;
  usedMemMb: number;
  usedMemPct: number;
  processRssMb: number;
  processHeapUsedMb: number;
  uptimeSec: number;
  detectedEnv: 'ci-runner' | 'cloud' | 'local';
  runtimeLabel: string;
}

export interface HarnessUsageMetrics {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimated: boolean;
}

const AXIS_BY_TOOL: Record<string, HarnessAxis> = {
  search_global_infra_and_places: 'OIM',
  get_ons_realtime_balance: 'SIN',
  get_ons_solar_capacity: 'SIN',
  get_sinmaps_counts: 'GRID',
  get_sintegre_api_status: 'GRID',
  run_vuc_validation: 'VUC',
};

export function resolveHarnessAxis(methodOrTool: string): HarnessAxis {
  const key = methodOrTool.trim();
  if (key in AXIS_BY_TOOL) return AXIS_BY_TOOL[key];
  if (key === 'initialize' || key === 'tools/list') return 'SYS';
  return 'GRID';
}

function sanitizeWireToken(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(/[\r\n|;]+/g, ' ').trim();
}

/**
 * Encodes an MCP call into the compact STv1 M2M wire format used by the
 * DeepSeek Harness -> Qwen2.5-Coder 0.5B bridge:
 *   STv1|<axis>|<fn>|<k=v;...>|p=<profile>
 */
export function encodeStv1Wire(
  fnName: string,
  args: Record<string, unknown> = {},
  profile = 'active-workspace'
): string {
  const axis = resolveHarnessAxis(fnName).toLowerCase();
  const safeFn = sanitizeWireToken(fnName) || 'unknown';
  const safeProfile = sanitizeWireToken(profile) || 'active-workspace';
  const entries = Object.keys(args)
    .sort()
    .filter((k) => args[k] !== undefined && args[k] !== null && sanitizeWireToken(args[k]) !== '')
    .map((k) => `${sanitizeWireToken(k)}=${sanitizeWireToken(args[k])}`);
  const body = entries.length > 0 ? entries.join(';') : '_';
  return `STv1|${axis}|${safeFn}|${body}|p=${safeProfile}`;
}

export function encodeCompactJsonWire(
  method: 'initialize' | 'tools/list' | 'tools/call',
  params: Record<string, unknown> = {},
  id: string | number = 1
): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(trimmed, 'utf8') / 4));
}

export function computeWireComparisonStats(stv1Wire: string, compactJson: string): WireComparisonStats {
  const stv1Bytes = utf8ByteLength(stv1Wire);
  const jsonBytes = utf8ByteLength(compactJson);
  const reductionPct =
    jsonBytes > 0 ? Math.max(0, Number((((jsonBytes - stv1Bytes) / jsonBytes) * 100).toFixed(1))) : 0;
  return {
    jsonBytes,
    stv1Bytes,
    reductionPct,
    jsonEstTokens: Math.max(0, Math.ceil(jsonBytes / 4)),
    stv1EstTokens: Math.max(0, Math.ceil(stv1Bytes / 4)),
  };
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength;
  }
  return Buffer.byteLength(text, 'utf8');
}

export function formatBytesMb(mb: number): string {
  if (!Number.isFinite(mb) || mb < 0) return '—';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1).replace('.', ',')} GB`;
  return `${Math.round(mb)} MB`;
}

export function formatUptimeCompact(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2).replace('.', ',')} s`;
  return `${Math.round(ms)} ms`;
}

export function normalizeUsageFromUpstream(raw: unknown): HarnessUsageMetrics {
  if (!raw || typeof raw !== 'object') {
    return { promptTokens: null, completionTokens: null, totalTokens: null, estimated: false };
  }
  const rec = raw as Record<string, unknown>;
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  const promptTokens = num(rec.prompt_tokens);
  const completionTokens = num(rec.completion_tokens);
  const totalTokens =
    num(rec.total_tokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  return { promptTokens, completionTokens, totalTokens, estimated: false };
}

export function detectRuntimeEnvironmentLabel(env: Record<string, string | undefined>): {
  detectedEnv: 'ci-runner' | 'cloud' | 'local';
  runtimeLabel: string;
} {
  const explicit = (env.QWEN_RUNTIME_LABEL || '').trim();
  const isCi = env.CI === 'true' || env.GITHUB_ACTIONS === 'true';
  const isCloud = Boolean(env.K_SERVICE || env.CLOUD_RUN_JOB);
  const detectedEnv: 'ci-runner' | 'cloud' | 'local' = isCi
    ? 'ci-runner'
    : isCloud
      ? 'cloud'
      : 'local';
  if (explicit) return { detectedEnv, runtimeLabel: explicit };
  if (detectedEnv === 'ci-runner') return { detectedEnv, runtimeLabel: 'CI Runner' };
  if (detectedEnv === 'cloud') return { detectedEnv, runtimeLabel: 'Google AI Studio / Cloud' };
  return { detectedEnv, runtimeLabel: 'Local / IBM Server System x' };
}
