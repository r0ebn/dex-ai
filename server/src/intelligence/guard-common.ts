/**
 * Shared plumbing for the 2.0 guard clients (RugCheck, Solana Tracker, Monid):
 * database-backed usage budgets, a per-mint verdict cache, and one small JSON
 * fetch with a timeout. Credentials are read from the environment by the client
 * that owns them and are never logged, stored or returned here.
 */
import type { Db } from '../db/client.js';

export function recordUsage(db: Db, provider: string, ok: boolean, detail: string | null, now = new Date()): void {
  db.prepare(`INSERT INTO provider_usage (provider, called_at, ok, detail) VALUES (?, ?, ?, ?)`).run(
    provider,
    now.toISOString(),
    ok ? 1 : 0,
    detail,
  );
}

/** Calls since an ISO instant. Budgets count attempts, because providers do. */
export function usageSince(db: Db, provider: string, sinceIso: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM provider_usage WHERE provider = ? AND called_at >= ?`)
    .get(provider, sinceIso) as { n: number };
  return row.n;
}

export const monthStartIso = (now = new Date()): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
export const dayStartIso = (now = new Date()): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();

export function readGuardCache<T>(db: Db, provider: string, mint: string, ttlMs: number, now = new Date()): T | null {
  const row = db
    .prepare(`SELECT fetched_at, payload_json FROM token_guard_cache WHERE token_mint = ? AND provider = ?`)
    .get(mint, provider) as { fetched_at: string; payload_json: string } | undefined;
  if (!row || now.getTime() - Date.parse(row.fetched_at) > ttlMs) return null;
  try {
    return JSON.parse(row.payload_json) as T;
  } catch {
    return null;
  }
}

export function writeGuardCache(db: Db, provider: string, mint: string, payload: unknown, now = new Date()): void {
  db.prepare(
    `INSERT INTO token_guard_cache (token_mint, provider, fetched_at, payload_json) VALUES (?, ?, ?, ?)
     ON CONFLICT(token_mint, provider) DO UPDATE SET fetched_at = excluded.fetched_at, payload_json = excluded.payload_json`,
  ).run(mint, provider, now.toISOString(), JSON.stringify(payload));
}

export class GuardHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GuardHttpError';
  }
}

/** One JSON request, bounded. Error text carries the status only, never a URL with a key. */
export async function fetchGuardJson(
  url: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; headers?: Record<string, string>; method?: string; body?: unknown } = {},
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8_000);
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: opts.method ?? 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'dex-ai-autonomous-trader/0.2', ...(opts.headers ?? {}) },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    if (!res.ok) throw new GuardHttpError(res.status, `HTTP ${res.status}`);
    return (await res.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

export const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
export const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const asNum = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
export const asStr = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
