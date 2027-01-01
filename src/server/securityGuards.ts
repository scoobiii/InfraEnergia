/**
 * Security, rate-limiting, caching, and upstream policy guards for OpenInfraMap ONS SIN.
 * Pure, dependency-free TypeScript module designed for direct unit testing with node:test.
 */

export const ALLOWED_UPSTREAM_HOSTS: ReadonlySet<string> = new Set([
  'sig.ons.org.br',
  'apicarga.ons.org.br',
  'dados.ons.org.br',
  'ons-aws-prod-opendata.s3.amazonaws.com',
  'integra.ons.org.br',
  'openinframap.org',
  'dadosabertos.aneel.gov.br',
  'photon.komoot.io',
  'nominatim.openstreetmap.org',
  'geo.infrasa.gov.br',
  'gishub.anp.gov.br',
]);

export interface UrlValidationResult {
  ok: boolean;
  url?: URL;
  reason?: string;
}

const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

export function isPrivateOrReservedIp(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (PRIVATE_HOSTNAMES.has(clean)) return true;

  // IPv4 dotted-quad check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((n) => Number(n));
    if (octets.some((o) => o < 0 || o > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  // IPv6 loopback / private / link-local / IPv4-mapped check
  if (clean.includes(':')) {
    if (clean === '::1' || clean === '::' || clean.startsWith('::ffff:127.')) return true;
    if (clean.startsWith('::ffff:10.') || clean.startsWith('::ffff:192.168.')) return true;
    if (clean.startsWith('::ffff:169.254.')) return true;
    if (/^::ffff:172\.(1[6-9]|2\d|3[0-1])\./.test(clean)) return true;
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
  }

  return false;
}

export function validateUpstreamUrl(
  rawUrl: string,
  allowlist: ReadonlySet<string> = ALLOWED_UPSTREAM_HOSTS
): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'URL inválida.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Protocolo bloqueado: ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Credenciais embutidas na URL não são permitidas.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrReservedIp(host)) {
    return { ok: false, reason: `Endereço privado ou reservado bloqueado: ${host}` };
  }
  if (!allowlist.has(host)) {
    return { ok: false, reason: `Host fora da allowlist: ${host}` };
  }
  return { ok: true, url: parsed };
}

/**
 * Validates an operator-configured OpenAI-compatible Qwen endpoint.
 * Allows HTTPS public hosts OR explicit HTTP loopback (llama-server/Ollama local).
 * Always blocks cloud metadata endpoints and private LAN ranges over plain HTTP.
 */
export function validateQwenEndpointUrl(rawUrl: string): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'QWEN_API_URL inválida.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Credenciais embutidas na URL não são permitidas.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';

  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === 'metadata.goog') {
    return { ok: false, reason: `Endpoint de metadados bloqueado: ${host}` };
  }

  if (parsed.protocol === 'https:') {
    if (isPrivateOrReservedIp(host) && !isLoopback) {
      return { ok: false, reason: `Endereço interno bloqueado em QWEN_API_URL: ${host}` };
    }
    return { ok: true, url: parsed };
  }

  if (parsed.protocol === 'http:' && isLoopback) {
    return { ok: true, url: parsed };
  }

  return {
    ok: false,
    reason: 'QWEN_API_URL exige HTTPS ou loopback local (http://localhost / http://127.0.0.1).',
  };
}

export interface CacheStats {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
}

interface LruEntry<T> {
  data: T;
  fetchedAt: string;
  expiresAt: number;
}

/**
 * Bounded LRU + TTL cache to prevent unbounded memory growth in long-running Node processes.
 */
export class LruTtlCache<T = unknown> {
  private readonly store = new Map<string, LruEntry<T>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options?: { maxEntries?: number; defaultTtlMs?: number }) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? 256);
    this.defaultTtlMs = Math.max(1_000, options?.defaultTtlMs ?? 10 * 60 * 1000);
  }

  get(key: string, now = Date.now()): LruEntry<T> | null {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (now > entry.expiresAt) {
      this.store.delete(key);
      this.misses += 1;
      return null;
    }
    // Promote to most recently used
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry;
  }

  set(key: string, data: T, ttlMs = this.defaultTtlMs, now = Date.now()): LruEntry<T> {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.pruneExpired(now);
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
        this.evictions += 1;
      }
    }
    const entry: LruEntry<T> = {
      data,
      fetchedAt: new Date(now).toISOString(),
      expiresAt: now + Math.max(1_000, ttlMs),
    };
    this.store.set(key, entry);
    return entry;
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.expiresAt) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  stats(): CacheStats {
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  resetAtMs: number;
}

/**
 * Bounded in-memory sliding-window rate limiter keyed by client identifier (IP / route group).
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private lastPruneAt = 0;

  constructor(options: { maxRequests: number; windowMs: number; maxKeys?: number }) {
    this.maxRequests = Math.max(1, options.maxRequests);
    this.windowMs = Math.max(1_000, options.windowMs);
    this.maxKeys = Math.max(100, options.maxKeys ?? 5_000);
  }

  check(key: string, now = Date.now()): RateLimitResult {
    if (now - this.lastPruneAt > this.windowMs) {
      this.prune(now);
      this.lastPruneAt = now;
    }

    const cutoff = now - this.windowMs;
    const prev = this.buckets.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0];
      const resetAtMs = oldest + this.windowMs;
      const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      this.buckets.set(key, active);
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        retryAfterSec,
        resetAtMs,
      };
    }

    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) this.buckets.delete(oldestKey);
    }

    active.push(now);
    this.buckets.set(key, active);
    const resetAtMs = active[0] + this.windowMs;
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSec: 0,
      resetAtMs,
    };
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [key, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }
  }
}

/**
 * Serializes async calls with a strict minimum spacing between starts.
 * Used to comply with OSMF Nominatim's 1 req/sec global usage policy.
 */
export class SerialIntervalQueue {
  private readonly minIntervalMs: number;
  private readonly maxPending: number;
  private tail: Promise<void> = Promise.resolve();
  private lastStartAt = 0;
  private pending = 0;

  constructor(minIntervalMs: number, maxPending = 8) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.maxPending = Math.max(1, maxPending);
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending >= this.maxPending) {
      return Promise.reject(new Error('NOMINATIM_QUEUE_FULL'));
    }
    this.pending += 1;

    const run = async (): Promise<T> => {
      try {
        const waitMs = Math.max(0, this.lastStartAt + this.minIntervalMs - Date.now());
        if (waitMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        }
        this.lastStartAt = Date.now();
        return await task();
      } finally {
        this.pending -= 1;
      }
    };

    const resultPromise = this.tail.then(run, run);
    this.tail = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  }

  getPendingCount(): number {
    return this.pending;
  }
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

export function isSameOriginRequest(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  forwardedHostHeader?: string | undefined
): boolean {
  if (!originHeader) return true; // Non-browser / server-to-server requests (MCP Python harness)
  let originHost: string;
  try {
    originHost = new URL(originHeader).host.toLowerCase();
  } catch {
    return false;
  }
  const candidates = [hostHeader, forwardedHostHeader]
    .filter((h): h is string => Boolean(h))
    .flatMap((h) => h.split(','))
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (candidates.length === 0) return false;
  return candidates.includes(originHost);
}

/**
 * Generates a neutral RFC-safe CSV cell value mitigating spreadsheet formula injection (=, +, -, @).
 */
export function sanitizeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r;]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}
