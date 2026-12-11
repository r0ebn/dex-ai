/**
 * Helius wallet API client (free tier): balances, history, transfers, balance-at.
 *
 * The API key is sent in the `X-Api-Key` header, never in the URL, so it cannot leak through a
 * logged URL, an error message, a provider health entry or the browser. Every failure is typed
 * and carries a redacted message.
 *
 * Endpoints that the free tier does not cover (`/identity`, `/funded-by`) are not called at all.
 */
import { RateLimiter } from '../market-data/http.js';
import { ProviderCache, recordFailure, recordSuccess } from '../providers/health.js';

export type HeliusEndpoint = 'balances' | 'history' | 'transfers' | 'balance-at';

export const HELIUS_WALLET_PATHS: Record<HeliusEndpoint, string> = {
  balances: 'balances',
  history: 'history',
  transfers: 'transfers',
  'balance-at': 'balance-at',
};

export class ProviderUnavailableError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

/**
 * A caller mistake (a missing or contradictory parameter), not a provider failure. It is never
 * recorded in the provider health registry, because the provider was not asked anything.
 */
export class HeliusValidationError extends Error {
  constructor(
    message: string,
    readonly missing: string[] = [],
  ) {
    super(message);
    this.name = 'HeliusValidationError';
  }
}

export function heliusConfigured(): boolean {
  return Boolean(process.env.HELIUS_API_KEY?.trim());
}

const baseUrl = () => (process.env.HELIUS_API_BASE_URL?.trim() || 'https://api.helius.xyz').replace(/\/$/, '');

/** The Helius free plan allows 2 wallet-API requests per second. */
export const HELIUS_FREE_RATE_PER_SECOND = 2;

/**
 * `HELIUS_RATE_LIMIT` is requests **per second**, matching how the plan limit is published
 * (`HELIUS_RATE_LIMIT=2`). It is deliberately not per minute: reading `2` as 2/min would make
 * every token need minutes of history. A burst of one keeps the client under the limit even in
 * a worst-case rolling second.
 */
export function heliusRatePerSecond(): number {
  const raw = Number(process.env.HELIUS_RATE_LIMIT?.trim());
  return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : HELIUS_FREE_RATE_PER_SECOND;
}

const limiters = new Map<number, RateLimiter>();
function limiterFor(perSecond: number): RateLimiter {
  let limiter = limiters.get(perSecond);
  if (!limiter) {
    limiter = new RateLimiter(perSecond * 60, 1);
    limiters.set(perSecond, limiter);
  }
  return limiter;
}

const TTL: Record<HeliusEndpoint, number> = {
  balances: 60_000,
  transfers: 5 * 60_000,
  history: 5 * 60_000,
  'balance-at': 60 * 60_000,
};

const cache = new ProviderCache((key) => {
  const endpoint = key.split('|')[0] as HeliusEndpoint;
  return TTL[endpoint] ?? 60_000;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export interface HeliusCallOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  attempts?: number;
  /** Skip the response cache. */
  noCache?: boolean;
  now?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface HeliusEnvelope {
  data?: unknown;
  error?: string;
  message?: string;
}

/**
 * One wallet-page request. Throws `ProviderUnavailableError` when the key is missing or the
 * provider refuses; it never returns an empty page in place of an error.
 */
export async function heliusWallet<T>(
  wallet: string,
  endpoint: HeliusEndpoint,
  query: Record<string, string | number> = {},
  opts: HeliusCallOptions = {},
): Promise<T> {
  const key = process.env.HELIUS_API_KEY?.trim();
  if (!key) {
    throw new ProviderUnavailableError('helius wallet API: HELIUS_API_KEY is not configured', 'helius-wallet');
  }

  const search = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)] as [string, string]));
  const url = `${baseUrl()}/v1/wallet/${encodeURIComponent(wallet)}/${HELIUS_WALLET_PATHS[endpoint]}${search.size ? `?${search.toString()}` : ''}`;

  const load = async (): Promise<T> => {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const sleeper = opts.sleepImpl ?? sleep;
    const attempts = opts.attempts ?? 2;
    const timeoutMs = opts.timeoutMs ?? 12_000;
    let lastError: ProviderUnavailableError | undefined;

    for (let tries = 0; tries < attempts; tries += 1) {
      await limiterFor(heliusRatePerSecond()).acquire();
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          signal: controller.signal,
          headers: { 'content-type': 'application/json', 'x-api-key': key },
        });
        const body = (await res.json().catch(() => null)) as HeliusEnvelope | T | null;

        if (res.status === 429) {
          const wait = Math.min(parseRetryAfter(res.headers.get('retry-after'), (opts.now ?? Date.now)()) ?? 1_000, 20_000);
          lastError = new ProviderUnavailableError(`helius ${endpoint}: rate limited (Retry-After ${Math.round(wait / 1000)}s)`, 'helius-wallet', 429);
          recordFailure('helius-wallet', endpoint, lastError);
          await sleeper(wait);
          continue;
        }

        if (res.status >= 500) {
          lastError = new ProviderUnavailableError(`helius ${endpoint}: HTTP ${res.status}`, 'helius-wallet', res.status);
          recordFailure('helius-wallet', endpoint, lastError);
          if (tries < attempts - 1) await sleeper(400 * 2 ** tries);
          continue;
        }

        if (!res.ok) {
          lastError = new ProviderUnavailableError(`helius ${endpoint}: HTTP ${res.status}`, 'helius-wallet', res.status);
          recordFailure('helius-wallet', endpoint, lastError);
          throw lastError;
        }

        const envelope = body as HeliusEnvelope | null;
        if (envelope && typeof envelope === 'object' && typeof envelope.error === 'string') {
          lastError = new ProviderUnavailableError(`helius ${endpoint}: ${envelope.error.slice(0, 160)}`, 'helius-wallet');
          recordFailure('helius-wallet', endpoint, lastError);
          throw lastError;
        }

        recordSuccess('helius-wallet', endpoint, Date.now() - started, (opts.now ?? Date.now)());
        return body as T;
      } catch (err) {
        if (err instanceof ProviderUnavailableError) throw err;
        lastError = new ProviderUnavailableError(
          `helius ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
          'helius-wallet',
        );
        recordFailure('helius-wallet', endpoint, lastError);
        if (tries < attempts - 1) await sleeper(400 * 2 ** tries);
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError ?? new ProviderUnavailableError(`helius ${endpoint}: unavailable`, 'helius-wallet');
  };

  if (opts.noCache) return load();
  const hit = await cache.load(`${endpoint}|${wallet}|${search.toString()}`, load);
  return hit.value;
}

export interface HeliusTransfer {
  signature: string;
  timestamp: number;
  direction: 'in' | 'out';
  counterparty: string | null;
  amount: number;
  mint: string;
  symbol: string | null;
}

export interface HeliusTransferPage {
  data: HeliusTransfer[];
  pagination?: { hasMore?: boolean; nextCursor?: string | null };
}

export interface HeliusHistoryEntry {
  signature: string;
  timestamp: number;
  error: unknown | null;
  fee: number | null;
  balanceChanges: { mint: string; amount: number }[];
}

export interface HeliusHistoryPage {
  data: HeliusHistoryEntry[];
  pagination?: { hasMore?: boolean; nextCursor?: string | null };
}

export interface HeliusBalancesPage {
  data: { mint: string; balance: number | string; decimals: number | null; symbol: string | null }[];
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Normalise the transfers page; unknown shapes yield an empty list rather than garbage. */
export function normalizeTransfers(raw: unknown): HeliusTransfer[] {
  const page = raw as { data?: unknown } | null;
  const rows = Array.isArray(page?.data) ? page!.data : [];
  const out: HeliusTransfer[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const mint = typeof row.mint === 'string' ? row.mint : null;
    const amount = num(row.amount) ?? num(row.tokenAmount);
    const timestamp = num(row.timestamp);
    const direction = row.direction === 'in' || row.direction === 'out' ? row.direction : null;
    if (!mint || amount === null || timestamp === null || !direction) continue;
    out.push({
      signature: typeof row.signature === 'string' ? row.signature : '',
      timestamp,
      direction,
      counterparty: typeof row.counterparty === 'string' ? row.counterparty : typeof row.from === 'string' ? row.from : null,
      amount,
      mint,
      symbol: typeof row.symbol === 'string' ? row.symbol : null,
    });
  }
  return out;
}

export async function walletTransfers(
  wallet: string,
  opts: HeliusCallOptions & { mint?: string; limit?: number } = {},
): Promise<HeliusTransfer[]> {
  const query: Record<string, string | number> = { limit: opts.limit ?? 100 };
  if (opts.mint) query.mint = opts.mint;
  const page = await heliusWallet<HeliusTransferPage>(wallet, 'transfers', query, opts);
  const transfers = normalizeTransfers(page);
  return opts.mint ? transfers.filter((t) => t.mint === opts.mint) : transfers;
}

export function normalizeHistory(raw: unknown): HeliusHistoryEntry[] {
  const page = raw as { data?: unknown } | null;
  const rows = Array.isArray(page?.data) ? page!.data : [];
  const out: HeliusHistoryEntry[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const timestamp = num(row.timestamp);
    if (typeof row.signature !== 'string' || timestamp === null) continue;
    const changes = Array.isArray(row.balanceChanges)
      ? (row.balanceChanges as Record<string, unknown>[])
          .map((c) => ({ mint: typeof c.mint === 'string' ? c.mint : '', amount: num(c.amount) ?? 0 }))
          .filter((c) => c.mint !== '')
      : [];
    out.push({ signature: row.signature, timestamp, error: row.error ?? null, fee: num(row.fee), balanceChanges: changes });
  }
  return out;
}

export async function walletHistory(wallet: string, opts: HeliusCallOptions & { limit?: number } = {}): Promise<HeliusHistoryEntry[]> {
  const page = await heliusWallet<HeliusHistoryPage>(wallet, 'history', { limit: opts.limit ?? 100 }, opts);
  return normalizeHistory(page);
}

export function normalizeBalances(raw: unknown): HeliusBalancesPage['data'] {
  const page = raw as { data?: unknown } | null;
  const rows = Array.isArray(page?.data) ? page!.data : [];
  const out: HeliusBalancesPage['data'] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const mint = typeof row.mint === 'string' ? row.mint : null;
    const balance = num(row.balance);
    if (!mint || balance === null) continue;
    out.push({
      mint,
      balance,
      decimals: num(row.decimals),
      symbol: typeof row.symbol === 'string' ? row.symbol : null,
    });
  }
  return out;
}

export function clearHeliusCache(): void {
  cache.clear();
  limiters.clear();
}

export interface HeliusBalanceAt {
  wallet: string;
  mint: string;
  isNative: boolean;
  balance: number | null;
  balanceRaw: string | null;
  decimals: number | null;
  asOf: { slot: number | null; blockTime: number | null; signature: string | null };
}

/**
 * Helius needs a wallet, a mint and **exactly one** of `time` (unix seconds) or `datetime`.
 * The check happens before any HTTP call so a missing parameter is a caller error, not a
 * provider failure, and so it can never be mistaken for "the wallet held nothing".
 */
export function validateBalanceAtQuery(
  wallet: string | undefined,
  opts: { mint?: string; time?: number; datetime?: string },
): Record<string, string | number> {
  const missing: string[] = [];
  if (!wallet?.trim()) missing.push('wallet');
  const mint = opts.mint?.trim();
  if (!mint) missing.push('mint');
  const hasTime = opts.time !== undefined && opts.time !== null;
  const hasDatetime = Boolean(opts.datetime?.trim());
  if (!hasTime && !hasDatetime) missing.push('time or datetime');
  if (missing.length > 0) {
    throw new HeliusValidationError(
      `helius balance-at: missing required ${missing.join(', ')} — needs a wallet address, a mint, and exactly one of time (unix seconds) or datetime`,
      missing,
    );
  }
  if (hasTime && hasDatetime) {
    throw new HeliusValidationError('helius balance-at: provide exactly one of time or datetime, not both', ['time or datetime']);
  }
  if (hasTime && (!Number.isInteger(opts.time) || (opts.time as number) <= 0)) {
    throw new HeliusValidationError('helius balance-at: time must be a positive integer of unix seconds', ['time']);
  }
  if (hasDatetime && Number.isNaN(Date.parse(opts.datetime as string))) {
    throw new HeliusValidationError('helius balance-at: datetime is not a parseable date/time', ['datetime']);
  }
  return hasTime ? { mint: mint as string, time: opts.time as number } : { mint: mint as string, datetime: (opts.datetime as string).trim() };
}

/** Balance of one mint for one wallet at a past time. Unparseable fields stay `null`. */
export function normalizeBalanceAt(raw: unknown): HeliusBalanceAt {
  const row = (raw ?? {}) as Record<string, unknown>;
  const asOf = (row.asOf ?? {}) as Record<string, unknown>;
  return {
    wallet: typeof row.wallet === 'string' ? row.wallet : '',
    mint: typeof row.mint === 'string' ? row.mint : '',
    isNative: row.isNative === true,
    balance: num(row.balance),
    balanceRaw: typeof row.balanceRaw === 'string' ? row.balanceRaw : null,
    decimals: num(row.decimals),
    asOf: { slot: num(asOf.slot), blockTime: num(asOf.blockTime), signature: typeof asOf.signature === 'string' ? asOf.signature : null },
  };
}

export async function walletBalanceAt(
  wallet: string,
  opts: HeliusCallOptions & { mint?: string; time?: number; datetime?: string },
): Promise<HeliusBalanceAt> {
  const query = validateBalanceAtQuery(wallet, opts);
  const raw = await heliusWallet<unknown>(wallet, 'balance-at', query, opts);
  return normalizeBalanceAt(raw);
}
