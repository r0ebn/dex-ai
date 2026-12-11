import { z } from 'zod';
import { RateLimiter, TtlCache } from '../../market-data/http.js';
import { recordFailure, recordSuccess } from '../../providers/health.js';
import { ProviderError, isValidMint, type MarketProvider } from './types.js';
import { classifyHttpStatus, isRetryableStatus } from './http-status.js';

/**
 * Jupiter Price API v3 and Token API v2 client, read-only.
 *
 * The key is sent in the `x-api-key` header only: never in a query string (which would land in a
 * proxy log), never in an error message, never in a health row. Every self-hosted install brings
 * its OWN key (the free plan is 1 request/second per organisation, so a shared key would be a
 * shared throttle and a leaked secret). Without a key the client still runs, keyless, at
 * Jupiter's published keyless limit of 0.5 requests/second — slower, honest, and labelled
 * `keyed: false` everywhere it is reported. Passing `apiKey: null` explicitly disables it.
 *
 * Jupiter is authoritative for price, token metadata, liquidity, 24h volume and market cap. It is
 * deliberately not used for candles or pool series: it publishes neither.
 */

export const JUPITER_DEFAULT_BASE_URL = 'https://api.jup.ag';
/** Free plan floor is 1 request/second; the developer plan raises it. Set JUPITER_RPM to yours. */
export const JUPITER_DEFAULT_RPM = 60;
/** Jupiter's published keyless limit: 0.5 requests/second. A keyless client never exceeds it. */
export const JUPITER_KEYLESS_RPM = 30;
/** Price v3 accepts 50 ids per request; the Token search takes up to 100. Batches stay at 50. */
export const JUPITER_MAX_BATCH = 50;
/** Scheduling tick that merges concurrent per-mint lookups into one batched request. */
export const COALESCE_WINDOW_MS = 15;

const PRICE_TTL_MS = 15_000;
const TOKEN_TTL_MS = 60_000;
const TRENDING_TTL_MS = 120_000;
/** A 429 whose reset is further out than this is a quota window, not a burst limit. */
const QUOTA_WINDOW_MS = 60 * 60 * 1000;
const MAX_RETRY_WAIT_MS = 10_000;

const priceEntrySchema = z
  .object({
    usdPrice: z.number(),
    liquidity: z.number().nullish(),
    priceChange24h: z.number().nullish(),
    blockId: z.number().nullish(),
    decimals: z.number().nullish(),
  })
  .passthrough();

const priceResponseSchema = z.record(z.string(), priceEntrySchema.nullable());

const tokenStatsSchema = z
  .object({
    buyVolume: z.number().nullish(),
    sellVolume: z.number().nullish(),
    numBuys: z.number().nullish(),
    numSells: z.number().nullish(),
    numTraders: z.number().nullish(),
    priceChange: z.number().nullish(),
  })
  .passthrough();

const tokenSchema = z
  .object({
    id: z.string(),
    symbol: z.string().nullish(),
    name: z.string().nullish(),
    decimals: z.number().nullish(),
    liquidity: z.number().nullish(),
    mcap: z.number().nullish(),
    fdv: z.number().nullish(),
    holderCount: z.number().nullish(),
    organicScore: z.number().nullish(),
    usdPrice: z.number().nullish(),
    priceBlockId: z.number().nullish(),
    mintAuthority: z.string().nullish(),
    freezeAuthority: z.string().nullish(),
    audit: z
      .object({
        topHoldersPercentage: z.number().nullish(),
        mintAuthorityDisabled: z.boolean().nullish(),
        freezeAuthorityDisabled: z.boolean().nullish(),
      })
      .passthrough()
      .nullish(),
    stats5m: tokenStatsSchema.nullish(),
    stats1h: tokenStatsSchema.nullish(),
    stats24h: tokenStatsSchema.nullish(),
  })
  .passthrough();

const tokenListSchema = z.array(tokenSchema);

export interface JupiterPrice {
  mint: string;
  priceUsd: number;
  liquidityUsd: number | null;
  priceChange24h: number | null;
  at: string;
}

export interface JupiterToken {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  holderCount: number | null;
  volume24hUsd: number | null;
  buys24h: number | null;
  sells24h: number | null;
  uniqueWallets24h: number | null;
  organicScore: number | null;
  topHoldersPercent: number | null;
  mintAuthorityDisabled: boolean | null;
  freezeAuthorityDisabled: boolean | null;
  at: string;
}

export interface JupiterStats {
  requests: number;
  errors: number;
  cacheHits: number;
  lastLatencyMs: number | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
  rateLimitedUntil: string | null;
  observedLimitPerSecond: number | null;
}

export interface JupiterOptions {
  apiKey?: string | null;
  baseUrl?: string;
  rpm?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetryWaitMs?: number;
}

export interface JupiterClient {
  readonly configured: true;
  /** True when this install's own API key is in use; false = keyless at 0.5 requests/second. */
  readonly keyed: boolean;
  prices(mints: string[]): Promise<JupiterPrice[]>;
  tokens(mints: string[]): Promise<JupiterToken[]>;
  trending(limit: number): Promise<JupiterToken[]>;
  stats(): JupiterStats;
}

function readEnv(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key]?.trim();
  return raw ? raw : null;
}

/** Presence check that never returns, logs or formats the value itself. */
export function jupiterApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return readEnv(env, 'JUPITER_API_KEY');
}

export function jupiterConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return jupiterApiKey(env) !== null;
}

function parseRpm(env: NodeJS.ProcessEnv): number {
  const raw = Number(readEnv(env, 'JUPITER_RPM') ?? '');
  if (Number.isFinite(raw) && raw >= 1 && raw <= 6000) return Math.floor(raw);
  return JUPITER_DEFAULT_RPM;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One process-wide Jupiter request gate, shared by market data, quotes and swap building.
 * Jupiter's limit is per organisation (keyless 0.5/s, free key 1/s), not per endpoint, so three
 * polite clients with private limiters would still be three times over the line together.
 */
let sharedGate: RateLimiter | null = null;
export function jupiterRequestGate(env: NodeJS.ProcessEnv = process.env): RateLimiter {
  if (!sharedGate) {
    const keyed = jupiterApiKey(env) !== null;
    const rpm = keyed ? parseRpm(env) : Math.min(parseRpm(env), JUPITER_KEYLESS_RPM);
    sharedGate = new RateLimiter(rpm, Math.max(1, Math.min(5, Math.ceil(rpm / 12))));
  }
  return sharedGate;
}

/** Auth header for any Jupiter call: this install's own key when set, nothing when keyless. */
export function jupiterAuthHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const key = jupiterApiKey(env);
  return key ? { 'x-api-key': key } : {};
}

interface JupiterClientState {
  stats: JupiterStats;
  cache: TtlCache;
  inflight: Map<string, Promise<unknown>>;
  limiter: RateLimiter;
  pausedUntil: number;
}

export function createJupiterClient(opts: JupiterOptions = {}, env: NodeJS.ProcessEnv = process.env): JupiterClient | null {
  // Explicit null disables Jupiter; a simply-absent key means keyless, not dead.
  if (opts.apiKey === null) return null;
  const apiKey: string | null = opts.apiKey === undefined ? jupiterApiKey(env) : opts.apiKey;

  const baseUrl = (opts.baseUrl ?? readEnv(env, 'JUPITER_BASE_URL') ?? JUPITER_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const requestedRpm = opts.rpm ?? parseRpm(env);
  // The keyless ceiling is Jupiter's, not a preference: JUPITER_RPM cannot raise a keyless client.
  const rpm = apiKey ? requestedRpm : Math.min(requestedRpm, JUPITER_KEYLESS_RPM);
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxRetryWaitMs = opts.maxRetryWaitMs ?? MAX_RETRY_WAIT_MS;

  const state: JupiterClientState = {
    stats: {
      requests: 0,
      errors: 0,
      cacheHits: 0,
      lastLatencyMs: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      lastErrorCode: null,
      rateLimitedUntil: null,
      observedLimitPerSecond: null,
    },
    cache: new TtlCache(500),
    inflight: new Map(),
    // An explicitly-sized client (tests, a paid plan probe) keeps its own bucket; the default
    // client shares the process gate with quotes and swaps.
    limiter: opts.rpm === undefined && opts.apiKey === undefined ? jupiterRequestGate(env) : new RateLimiter(rpm, Math.max(1, Math.min(5, Math.ceil(rpm / 12)))),
    pausedUntil: 0,
  };

  function recordPause(untilMs: number): void {
    state.pausedUntil = Math.max(state.pausedUntil, untilMs);
    state.stats.rateLimitedUntil = new Date(state.pausedUntil).toISOString();
  }

  async function call<T>(path: string, schema: z.ZodType<T>, capability: string): Promise<T> {
    if (now() < state.pausedUntil) {
      const waitMs = state.pausedUntil - now();
      throw new ProviderError(
        'jupiter',
        'rate_limited',
        `Jupiter paused for ${Math.ceil(waitMs / 1000)}s after a rate-limit response`,
        429,
        waitMs,
      );
    }
    await state.limiter.acquire();
    const started = now();
    state.stats.requests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        signal: controller.signal,
        headers: { accept: 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}), 'user-agent': 'dex-ai-autonomous-trader/0.1' },
      });
      state.stats.lastLatencyMs = now() - started;
      observeRateHeaders(res);
      const text = await res.text();
      const statusClass = classifyHttpStatus(res.status);
      if (statusClass === 'unauthorized') {
        throw new ProviderError('jupiter', 'auth', `Jupiter rejected the API key (HTTP ${res.status})`, res.status);
      }
      if (statusClass === 'throttled') {
        const resetMs = Number(res.headers.get('x-ratelimit-reset') ?? '');
        const resetAt = Number.isFinite(resetMs) && resetMs > 0 ? (resetMs < 1e12 ? resetMs * 1000 : resetMs) : null;
        const waitMs = resetAt ? Math.max(0, resetAt - now()) : maxRetryWaitMs;
        // A reset far in the future is a quota window; a near one is a burst limit.
        const code = waitMs > QUOTA_WINDOW_MS ? 'quota_exhausted' : 'rate_limited';
        recordPause(now() + Math.min(waitMs, QUOTA_WINDOW_MS));
        throw new ProviderError('jupiter', code, `Jupiter rate limit reached (retry in ${Math.ceil(waitMs / 1000)}s)`, res.status, waitMs);
      }
      if (statusClass === 'absent') {
        throw new ProviderError('jupiter', 'missing', 'Jupiter returned no data for this request', res.status);
      }
      if (!res.ok) {
        throw new ProviderError('jupiter', statusClass === 'server' ? 'network' : 'invalid', `Jupiter HTTP ${res.status}`, res.status);
      }
      if (!text) throw new ProviderError('jupiter', 'missing', 'Jupiter returned an empty body', res.status);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ProviderError('jupiter', 'invalid', 'Jupiter returned a non-JSON body', res.status);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        throw new ProviderError('jupiter', 'invalid', `Jupiter payload shape mismatch: ${parsed.error.issues[0]?.message ?? 'unknown'}`, res.status);
      }
      state.stats.lastSuccessAt = new Date(now()).toISOString();
      recordSuccess('jupiter', capability, now() - started);
      return parsed.data;
    } catch (err) {
      if (err instanceof ProviderError) {
        state.stats.errors += 1;
        state.stats.lastErrorAt = new Date(now()).toISOString();
        state.stats.lastError = err.message;
        state.stats.lastErrorCode = err.code;
        recordFailure('jupiter', capability, err.message, {
          cooldownMs: err.code === 'auth' ? 10 * 60_000 : err.code === 'rate_limited' ? 60_000 : 30_000,
        });
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        const timeoutErr = new ProviderError('jupiter', 'network', 'Jupiter request timed out', null);
        state.stats.errors += 1;
        state.stats.lastError = timeoutErr.message;
        state.stats.lastErrorCode = timeoutErr.code;
        recordFailure('jupiter', capability, timeoutErr.message, { cooldownMs: 30_000 });
        throw timeoutErr;
      }
      const networkErr = new ProviderError('jupiter', 'network', `Jupiter request failed: ${(err as Error).message}`, null);
      state.stats.errors += 1;
      state.stats.lastError = networkErr.message;
      state.stats.lastErrorCode = networkErr.code;
      recordFailure('jupiter', capability, networkErr.message, { cooldownMs: 30_000 });
      throw networkErr;
    } finally {
      clearTimeout(timer);
    }
  }

  function observeRateHeaders(res: Response): void {
    const current = Number(res.headers.get('x-ratelimit-current') ?? '');
    const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? '');
    // current + remaining is the size of the plan's per-second bucket.
    if (Number.isFinite(current) && Number.isFinite(remaining) && current >= 0 && remaining >= 0) {
      const limit = current + remaining;
      if (limit > 0) state.stats.observedLimitPerSecond = Math.max(state.stats.observedLimitPerSecond ?? 0, limit);
    }
  }

  async function cached<T>(key: string, ttlMs: number, run: () => Promise<T>): Promise<T> {
    const hit = state.cache.get<T>(key);
    if (hit !== undefined) {
      state.stats.cacheHits += 1;
      return hit;
    }
    const pending = state.inflight.get(key) as Promise<T> | undefined;
    if (pending) {
      state.stats.cacheHits += 1;
      return pending;
    }
    const promise = run()
      .then((value) => {
        state.cache.set(key, value, ttlMs);
        return value;
      })
      .finally(() => state.inflight.delete(key));
    state.inflight.set(key, promise);
    return promise;
  }

  function chunk(mints: string[]): string[][] {
    const out: string[][] = [];
    for (let i = 0; i < mints.length; i += JUPITER_MAX_BATCH) out.push(mints.slice(i, i + JUPITER_MAX_BATCH));
    return out;
  }

  /**
   * Coalescing batcher. A scan asks about one mint at a time; Jupiter's price and token endpoints
   * take up to JUPITER_MAX_BATCH ids in a single request. Requests that arrive inside the same
   * short window are merged into one call and the answers are split back out per mint, so a
   * 25-token fan-out costs one request instead of 25. The window is a scheduling tick, not a
   * staleness allowance: the merged call happens immediately, and a caller that is the only one
   * waiting pays one tick of latency at most.
   */
  interface Waiter<T> {
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
  }
  const batches = new Map<string, Map<string, Waiter<never>[]>>();
  const batchTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function coalesce<T>(kind: string, mint: string, fetchBatch: (mints: string[]) => Promise<Map<string, T>>): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      let queue = batches.get(kind);
      if (!queue) {
        queue = new Map();
        batches.set(kind, queue);
      }
      const waiting = (queue.get(mint) ?? []) as unknown as Waiter<T | undefined>[];
      waiting.push({ resolve, reject });
      queue.set(mint, waiting as unknown as Waiter<never>[]);
      if (batchTimers.has(kind)) return;

      const timer = setTimeout(() => {
        batchTimers.delete(kind);
        const pending = batches.get(kind);
        batches.delete(kind);
        if (!pending) return;
        const mints = [...pending.keys()];
        fetchBatch(mints)
          .then((values) => {
            for (const [key, waiters] of pending) {
              const value = values.get(key);
              for (const waiter of waiters as unknown as Waiter<T | undefined>[]) {
                // A mint the provider does not know is absent from the result, not an error: the
                // caller sees it dropped, exactly as an unbatched lookup behaved.
                waiter.resolve(value);
              }
            }
          })
          .catch((err: unknown) => {
            for (const waiters of pending.values()) {
              for (const waiter of waiters) waiter.reject(err);
            }
          });
      }, COALESCE_WINDOW_MS);
      timer.unref?.();
      batchTimers.set(kind, timer);
    });
  }

  async function fetchPrices(mints: string[]): Promise<Map<string, JupiterPrice>> {
    const at = new Date(now()).toISOString();
    const results = await Promise.all(
      chunk(mints).map((batch) =>
        cached(`price:${batch.join(',')}`, PRICE_TTL_MS, () =>
          call(`/price/v3?ids=${encodeURIComponent(batch.join(','))}`, priceResponseSchema, 'price'),
        ),
      ),
    );
    const out = new Map<string, JupiterPrice>();
    for (const body of results) {
      for (const [mint, entry] of Object.entries(body)) {
        if (!entry) continue;
        const row: JupiterPrice = {
          mint,
          priceUsd: entry.usdPrice,
          liquidityUsd: entry.liquidity ?? null,
          priceChange24h: entry.priceChange24h ?? null,
          at,
        };
        out.set(mint, row);
        // Keyed per mint as well: a later call for one mint is a cache hit, and a mint that
        // arrived with a batch does not have to be re-asked on its own.
        state.cache.set(`price:mint:${mint}`, row, PRICE_TTL_MS);
      }
    }
    return out;
  }

  async function fetchTokens(mints: string[]): Promise<Map<string, JupiterToken>> {
    const at = new Date(now()).toISOString();
    const results = await Promise.all(
      chunk(mints).map((batch) =>
        cached(`tokens:${batch.join(',')}`, TOKEN_TTL_MS, () =>
          call(`/tokens/v2/search?query=${encodeURIComponent(batch.join(','))}`, tokenListSchema, 'metadata'),
        ),
      ),
    );
    const out = new Map<string, JupiterToken>();
    for (const body of results) {
      for (const t of body) {
        const row: JupiterToken = {
          mint: t.id,
          symbol: t.symbol ?? null,
          name: t.name ?? null,
          decimals: t.decimals ?? null,
          priceUsd: t.usdPrice ?? null,
          liquidityUsd: t.liquidity ?? null,
          marketCapUsd: t.mcap ?? null,
          fdvUsd: t.fdv ?? null,
          holderCount: t.holderCount ?? null,
          volume24hUsd: t.stats24h ? (t.stats24h.buyVolume ?? 0) + (t.stats24h.sellVolume ?? 0) : null,
          buys24h: t.stats24h?.numBuys ?? null,
          sells24h: t.stats24h?.numSells ?? null,
          uniqueWallets24h: t.stats24h?.numTraders ?? null,
          organicScore: t.organicScore ?? null,
          topHoldersPercent: t.audit?.topHoldersPercentage ?? null,
          mintAuthorityDisabled: t.mintAuthority === null ? true : null,
          freezeAuthorityDisabled: t.freezeAuthority === null ? true : null,
          at,
        };
        out.set(t.id, row);
        state.cache.set(`token:mint:${t.id}`, row, TOKEN_TTL_MS);
      }
    }
    return out;
  }

  return {
    configured: true,
    keyed: apiKey !== null,

    async prices(mints) {
      const valid = [...new Set(mints.filter(isValidMint))];
      if (valid.length === 0) return [];
      const rows = await Promise.all(
        valid.map((mint) => {
          const hit = state.cache.get<JupiterPrice>(`price:mint:${mint}`);
          if (hit) {
            state.stats.cacheHits += 1;
            return hit;
          }
          return coalesce<JupiterPrice>('price', mint, fetchPrices);
        }),
      );
      return rows.filter((row): row is JupiterPrice => row !== undefined);
    },

    async tokens(mints) {
      const valid = [...new Set(mints.filter(isValidMint))];
      if (valid.length === 0) return [];
      const rows = await Promise.all(
        valid.map((mint) => {
          const hit = state.cache.get<JupiterToken>(`token:mint:${mint}`);
          if (hit) {
            state.stats.cacheHits += 1;
            return hit;
          }
          return coalesce<JupiterToken>('token', mint, fetchTokens);
        }),
      );
      return rows.filter((row): row is JupiterToken => row !== undefined);
    },

    async trending(limit) {
      const body = await cached(`trending:${limit}`, TRENDING_TTL_MS, () =>
        call('/tokens/v2/toptrending/24h', tokenListSchema, 'intelligence'),
      );
      const at = new Date(now()).toISOString();
      return body.slice(0, limit).map((t) => ({
        mint: t.id,
        symbol: t.symbol ?? null,
        name: t.name ?? null,
        decimals: t.decimals ?? null,
        priceUsd: t.usdPrice ?? null,
        liquidityUsd: t.liquidity ?? null,
        marketCapUsd: t.mcap ?? null,
        fdvUsd: t.fdv ?? null,
        holderCount: t.holderCount ?? null,
        volume24hUsd: t.stats24h ? (t.stats24h.buyVolume ?? 0) + (t.stats24h.sellVolume ?? 0) : null,
        buys24h: t.stats24h?.numBuys ?? null,
        sells24h: t.stats24h?.numSells ?? null,
        uniqueWallets24h: t.stats24h?.numTraders ?? null,
        organicScore: t.organicScore ?? null,
        topHoldersPercent: t.audit?.topHoldersPercentage ?? null,
        mintAuthorityDisabled: t.mintAuthority === null ? true : null,
        freezeAuthorityDisabled: t.freezeAuthority === null ? true : null,
        at: at,
      }));
    },

    stats() {
      return { ...state.stats };
    },
  };
}

let singleton: JupiterClient | null | undefined;

/** Process-wide client. `undefined` means "not resolved yet"; `null` means "not configured". */
export function getJupiterClient(opts: JupiterOptions = {}, env: NodeJS.ProcessEnv = process.env): JupiterClient | null {
  if (singleton === undefined || opts.apiKey !== undefined || opts.baseUrl !== undefined) {
    singleton = createJupiterClient(opts, env);
  }
  return singleton;
}

export function resetJupiterClient(): void {
  singleton = undefined;
}

export const JUPITER_PROVIDER: MarketProvider = 'jupiter';
