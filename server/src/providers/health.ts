/**
 * Provider health registry. Every outbound provider call records its outcome here so the
 * console can distinguish "provider working, no data" from "provider broken" — and so a
 * failure is never presented as fresh data.
 *
 * Nothing secret goes in here: providers are recorded by name and method only. A URL is
 * never stored, because provider URLs can carry a query-string API key.
 */
import { TtlCache } from '../market-data/http.js';

export type ProviderState = 'ok' | 'degraded' | 'down' | 'unknown';

export interface ProviderStatus {
  provider: string;
  operation: string;
  state: ProviderState;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  cooldownUntil: string | null;
}

interface Entry extends Omit<ProviderStatus, 'state' | 'cooldownUntil'> {
  cooldownUntilMs: number | null;
}

const entries = new Map<string, Entry>();
const DEGRADED_FAILURES = 2;

/** Remove anything that could carry a credential (query strings, api keys, long hex). */
export function redactProviderError(message: string): string {
  return message
    .replace(/https?:\/\/[^\s"']+/g, (url) => url.replace(/[?#].*$/, ''))
    .replace(/\b(api[-_]?key|token|authorization)\b\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .slice(0, 300);
}

function entry(provider: string, operation: string): Entry {
  const key = `${provider}:${operation}`;
  let e = entries.get(key);
  if (!e) {
    e = {
      provider,
      operation,
      successes: 0,
      failures: 0,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      lastLatencyMs: null,
      cooldownUntilMs: null,
    };
    entries.set(key, e);
  }
  return e;
}

/** `now` is injectable so tests can age entries without sleeping. */
export function recordSuccess(provider: string, operation: string, latencyMs: number, now = Date.now()): void {
  const e = entry(provider, operation);
  e.successes += 1;
  e.consecutiveFailures = 0;
  e.lastSuccessAt = new Date(now).toISOString();
  e.lastLatencyMs = Math.max(0, Math.round(latencyMs));
  e.lastError = null;
  e.cooldownUntilMs = null;
}

export function recordFailure(
  provider: string,
  operation: string,
  error: unknown,
  opts: { cooldownMs?: number; now?: number } = {},
): void {
  const now = opts.now ?? Date.now();
  const e = entry(provider, operation);
  e.failures += 1;
  e.consecutiveFailures += 1;
  e.lastFailureAt = new Date(now).toISOString();
  e.lastError = redactProviderError(error instanceof Error ? error.message : String(error));
  if (opts.cooldownMs && opts.cooldownMs > 0) e.cooldownUntilMs = now + opts.cooldownMs;
}

export function cooldownRemainingMs(provider: string, operation: string, now = Date.now()): number {
  const e = entries.get(`${provider}:${operation}`);
  if (!e?.cooldownUntilMs) return 0;
  return Math.max(0, e.cooldownUntilMs - now);
}

function stateOf(e: Entry, now: number): ProviderState {
  if (e.cooldownUntilMs && e.cooldownUntilMs > now) return 'down';
  if (e.consecutiveFailures >= DEGRADED_FAILURES) return 'degraded';
  if (e.lastSuccessAt) return 'ok';
  if (e.lastFailureAt) return 'degraded';
  return 'unknown';
}

export function providerHealthReport(now = Date.now()): ProviderStatus[] {
  return [...entries.values()]
    .map((e) => ({
      provider: e.provider,
      operation: e.operation,
      state: stateOf(e, now),
      successes: e.successes,
      failures: e.failures,
      consecutiveFailures: e.consecutiveFailures,
      lastSuccessAt: e.lastSuccessAt,
      lastFailureAt: e.lastFailureAt,
      lastError: e.lastError,
      lastLatencyMs: e.lastLatencyMs,
      cooldownUntil: e.cooldownUntilMs && e.cooldownUntilMs > now ? new Date(e.cooldownUntilMs).toISOString() : null,
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.operation.localeCompare(b.operation));
}

export function clearProviderHealth(): void {
  entries.clear();
}

/**
 * Single-flight + TTL cache, shared by the provider clients. A hit that is past `staleAfterMs`
 * is still returned, but flagged, so callers can label it stale instead of passing it off as live.
 */
export interface CacheHit<T> {
  value: T;
  ageMs: number;
  stale: boolean;
}

export class ProviderCache {
  private readonly store = new TtlCache(1_000);
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly maxAgeMs: (key: string) => number) {}

  async load<T>(key: string, load: () => Promise<T>, staleAfterMs?: number): Promise<CacheHit<T>> {
    const hit = this.store.get<{ value: T; at: number }>(key);
    const now = Date.now();
    if (hit) {
      const ageMs = now - hit.at;
      return { value: hit.value, ageMs, stale: staleAfterMs !== undefined && ageMs > staleAfterMs };
    }

    const running = this.inflight.get(key) as Promise<{ value: T; at: number }> | undefined;
    if (running) {
      const shared = await running;
      const ageMs = Date.now() - shared.at;
      return { value: shared.value, ageMs, stale: staleAfterMs !== undefined && ageMs > staleAfterMs };
    }

    const promise = (async () => {
      const value = await load();
      const at = Date.now();
      this.store.set(key, { value, at }, this.maxAgeMs(key));
      return { value, at };
    })();
    this.inflight.set(key, promise);
    try {
      const done = await promise;
      return { value: done.value, ageMs: Date.now() - done.at, stale: false };
    } finally {
      this.inflight.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
    this.inflight.clear();
  }
}
