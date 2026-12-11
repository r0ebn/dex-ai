import { z } from 'zod';
import { TtlCache } from '../../market-data/http.js';
import { recordFailure, recordSuccess } from '../../providers/health.js';
import { RateLimitedError, createGeckoBudget, getSharedGeckoBudget, type GeckoBudget } from './gecko-budget.js';
import { classifyHttpStatus } from './http-status.js';
import { ProviderError, isValidMint, type PoolInfo } from './types.js';

/**
 * GeckoTerminal pool data, read-only: liquidity, 24h volume, market cap, FDV and the pool list.
 *
 * This is the second provider in the price/metadata/liquidity/volume chain (Jupiter leads)
 * and the source for OHLCV and pool lists, which Jupiter does not publish. It
 * answers pool-shaped questions but publishes no token holder intelligence and no name/symbol
 * beyond what the pool is called, so a value taken from here is labelled as GeckoTerminal's and
 * never merged with another provider's.
 *
 * The API is keyless and rate limited per source address, so the budget lives in `gecko-budget.ts`
 * and is shared with Chart Intelligence's OHLCV client: one bucket per endpoint for the whole
 * process (GECKO_REQUESTS_PER_MINUTE, default 10 against a documented ~5–10/min keyless pool).
 * Refusing to spend what we do not have is the point: a 429 costs the same slot as a success and
 * buys nothing. A 60 s cache and single-flight dedupe on top keep a scan well inside the budget.
 */

export const GECKO_DEFAULT_BASE_URL = 'https://api.geckoterminal.com/api/v2';
export const GECKO_DEFAULT_RPM = 10;

const POOLS_TTL_MS = 60_000;
const MAX_RETRY_WAIT_MS = 8_000;
/** Longest a pool lookup queues for a shared-budget slot before the chain moves on. */
const POOL_QUEUE_WAIT_MS = 5_000;

const poolSchema = z
  .object({
    id: z.string(),
    type: z.string().optional(),
    attributes: z
      .object({
        address: z.string(),
        name: z.string().nullish(),
        base_token_price_usd: z.string().nullish(),
        reserve_in_usd: z.string().nullish(),
        market_cap_usd: z.string().nullish(),
        fdv_usd: z.string().nullish(),
        pool_created_at: z.string().nullish(),
        volume_usd: z.record(z.string(), z.string().nullish()).nullish(),
        price_change_percentage: z.record(z.string(), z.string().nullish()).nullish(),
      })
      .passthrough(),
    relationships: z
      .object({
        base_token: z.object({ data: z.object({ id: z.string() }) }).nullish(),
        quote_token: z.object({ data: z.object({ id: z.string() }) }).nullish(),
        dex: z.object({ data: z.object({ id: z.string() }) }).nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const poolsResponseSchema = z.object({
  data: z.array(poolSchema),
});

export interface GeckoPool {
  address: string;
  name: string;
  dexId: string | null;
  baseTokenId: string | null;
  quoteTokenId: string | null;
  priceUsd: number | null;
  /** Price of the requested token, whichever side of the pool it is on. */
  tokenPriceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  priceChange24hPercent: number | null;
  createdAt: string | null;
}

export interface GeckoStats {
  requests: number;
  errors: number;
  cacheHits: number;
  lastLatencyMs: number | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
  cooldownUntil: string | null;
}

export interface GeckoOptions {
  baseUrl?: string;
  rpm?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Shared egress budget; defaults to the process-wide one for this endpoint. */
  budget?: GeckoBudget;
}

export interface GeckoClient {
  pools(mint: string): Promise<GeckoPool[]>;
  /** Trending pools on the network, used for discovery when Jupiter's list is unavailable. */
  trending(limit?: number): Promise<GeckoPool[]>;
  stats(): GeckoStats;
}

function num(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function readEnv(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key]?.trim();
  return raw ? raw : null;
}

export function createGeckoClient(opts: GeckoOptions = {}, env: NodeJS.ProcessEnv = process.env): GeckoClient {
  const baseUrl = (opts.baseUrl ?? readEnv(env, 'GECKO_BASE_URL') ?? GECKO_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const rpmRaw = Number(opts.rpm ?? readEnv(env, 'GECKO_REQUESTS_PER_MINUTE') ?? '');
  const rpm = Number.isFinite(rpmRaw) && rpmRaw >= 1 && rpmRaw <= 300 ? Math.floor(rpmRaw) : GECKO_DEFAULT_RPM;
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 12_000;

  const stats: GeckoStats = {
    requests: 0,
    errors: 0,
    cacheHits: 0,
    lastLatencyMs: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    lastErrorCode: null,
    cooldownUntil: null,
  };
  // One bucket for the whole process: Chart Intelligence's OHLCV client shares it, so the two
  // together cannot exceed the rate the keyless endpoint allows. An injected transport is not this
  // host's egress, so it gets a bucket of its own.
  const budget = opts.budget ?? (opts.fetchImpl ? createGeckoBudget({ rpm }) : getSharedGeckoBudget(baseUrl, rpm));
  const cache = new TtlCache(300);
  const inflight = new Map<string, Promise<GeckoPool[]>>();

  async function call<T>(path: string, schema: z.ZodType<T>, capability: string): Promise<T> {
    try {
      // Liquidity and volume feed the score, so they queue longer than a chart does — but never
      // without bound: past this wait the capability fails and the chain moves to the next provider.
      await budget.acquire(POOL_QUEUE_WAIT_MS);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        stats.cooldownUntil = new Date(now() + err.waitMs).toISOString();
        throw new ProviderError('geckoterminal', 'rate_limited', err.message, 429, err.waitMs);
      }
      throw err;
    }
    const started = now();
    stats.requests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'dex-ai-autonomous-trader/0.1' },
      });
      stats.lastLatencyMs = now() - started;
      const statusClass = classifyHttpStatus(res.status);
      if (statusClass === 'throttled') {
        const retryAfter = Number(res.headers.get('retry-after') ?? '');
        // `retry-after: 0` is what the keyless endpoint actually sends; honouring it literally
        // means retrying into the same exhausted bucket, so a non-positive value gets the backoff.
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MS) : MAX_RETRY_WAIT_MS;
        budget.trip(waitMs);
        stats.cooldownUntil = new Date(now() + waitMs).toISOString();
        throw new ProviderError('geckoterminal', 'rate_limited', `GeckoTerminal rate limit reached`, res.status, waitMs);
      }
      if (statusClass === 'unauthorized') {
        throw new ProviderError('geckoterminal', 'auth', `GeckoTerminal refused the request (HTTP ${res.status})`, res.status);
      }
      if (statusClass === 'absent') {
        throw new ProviderError('geckoterminal', 'missing', 'GeckoTerminal has no pool for this token', res.status);
      }
      if (!res.ok) {
        throw new ProviderError(
          'geckoterminal',
          statusClass === 'server' ? 'network' : 'invalid',
          `GeckoTerminal HTTP ${res.status}`,
          res.status,
        );
      }
      const text = await res.text();
      const parsed = text ? schema.safeParse(safeJson(text)) : { success: false as const, error: null };
      if (!parsed.success) {
        throw new ProviderError('geckoterminal', 'invalid', 'GeckoTerminal payload shape mismatch', res.status);
      }
      stats.lastSuccessAt = new Date(now()).toISOString();
      recordSuccess('geckoterminal', capability, now() - started);
      return parsed.data;
    } catch (err) {
      const providerErr =
        err instanceof ProviderError
          ? err
          : new ProviderError(
              'geckoterminal',
              err instanceof Error && err.name === 'AbortError' ? 'network' : 'network',
              err instanceof Error ? err.message : String(err),
            );
      stats.errors += 1;
      stats.lastErrorAt = new Date(now()).toISOString();
      stats.lastError = providerErr.message;
      stats.lastErrorCode = providerErr.code;
      recordFailure('geckoterminal', capability, providerErr.message, {
        cooldownMs: providerErr.code === 'rate_limited' ? 60_000 : 30_000,
      });
      throw providerErr;
    } finally {
      clearTimeout(timer);
    }
  }

  function safeJson(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  return {
    async pools(mint) {
      if (!isValidMint(mint)) {
        throw new ProviderError('geckoterminal', 'invalid', 'GeckoTerminal needs a valid Solana mint', null);
      }
      const hit = cache.get<GeckoPool[]>(mint);
      if (hit) {
        stats.cacheHits += 1;
        return hit;
      }
      const pending = inflight.get(mint);
      if (pending) {
        stats.cacheHits += 1;
        return pending;
      }
      const promise = call(`/networks/solana/tokens/${mint}/pools?page=1`, poolsResponseSchema, 'pools')
        .then((body) => {
          const rows: GeckoPool[] = body.data.map(toGeckoPool);
          cache.set(mint, rows, POOLS_TTL_MS);
          return rows;
        })
        .finally(() => inflight.delete(mint));
      inflight.set(mint, promise);
      return promise;
    },

    async trending(limit = 20) {
      // Discovery is one list for the whole network, not a per-token lookup, so it is cached and
      // coalesced under a single key: a scan cycle asks once however many callers there are.
      const cacheKey = '__trending__';
      const hit = cache.get<GeckoPool[]>(cacheKey);
      if (hit) {
        stats.cacheHits += 1;
        return hit.slice(0, limit);
      }
      const pending = inflight.get(cacheKey);
      if (pending) {
        stats.cacheHits += 1;
        return (await pending).slice(0, limit);
      }
      const promise = call('/networks/solana/trending_pools?page=1', poolsResponseSchema, 'discovery')
        .then((body) => {
          const rows = body.data.map(toGeckoPool);
          cache.set(cacheKey, rows, POOLS_TTL_MS);
          return rows;
        })
        .finally(() => inflight.delete(cacheKey));
      inflight.set(cacheKey, promise);
      return (await promise).slice(0, limit);
    },

    stats() {
      return { ...stats };
    },
  };
}

/** Maps one pool row. Shared by the token and network endpoints, which publish the same shape. */
export function toGeckoPool(p: z.infer<typeof poolSchema>): GeckoPool {
  return {
    address: p.attributes.address,
    name: p.attributes.name ?? p.attributes.address,
    dexId: p.relationships?.dex?.data?.id ?? null,
    baseTokenId: p.relationships?.base_token?.data?.id.split('_').pop() ?? null,
    quoteTokenId: p.relationships?.quote_token?.data?.id.split('_').pop() ?? null,
    priceUsd: num(p.attributes.base_token_price_usd),
    tokenPriceUsd: num((p.attributes as Record<string, unknown>).token_price_usd as string | undefined),
    liquidityUsd: num(p.attributes.reserve_in_usd),
    volume24hUsd: num(p.attributes.volume_usd?.h24),
    marketCapUsd: num(p.attributes.market_cap_usd),
    fdvUsd: num(p.attributes.fdv_usd),
    priceChange24hPercent: num(p.attributes.price_change_percentage?.h24),
    createdAt: p.attributes.pool_created_at ?? null,
  };
}

export interface GeckoAggregate {
  pool: GeckoPool;
  pools: GeckoPool[];
  /** Deepest pool that holds the requested mint as its base token. */
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  priceUsd: number | null;
}

/**
 * Picks the deepest pool that holds the requested mint, on either side. A token is often the
 * quote side of its own deepest pool (USDC is), so matching only the base token would report the
 * token as having no liquidity at all. The price used is the provider's price *of the requested
 * token*, not the base token's price.
 */
export function aggregatePools(mint: string, pools: GeckoPool[]): GeckoAggregate | null {
  const own = pools.filter((p) => p.baseTokenId === mint || p.quoteTokenId === mint);
  if (own.length === 0) return null;
  const sorted = [...own].sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
  const best = sorted[0] as GeckoPool;
  const ownPrice = best.tokenPriceUsd ?? (best.baseTokenId === mint ? best.priceUsd : null);
  return {
    pool: best,
    pools: sorted,
    liquidityUsd: best.liquidityUsd,
    volume24hUsd: best.volume24hUsd,
    marketCapUsd: best.marketCapUsd,
    fdvUsd: best.fdvUsd,
    priceUsd: ownPrice,
  };
}

export function toPoolInfo(pool: GeckoPool): PoolInfo {
  return {
    address: pool.address,
    name: pool.name,
    liquidityUsd: pool.liquidityUsd,
    volume24hUsd: pool.volume24hUsd,
    priceUsd: pool.priceUsd,
  };
}

let singleton: GeckoClient | undefined;

export function getGeckoClient(opts: GeckoOptions = {}, env: NodeJS.ProcessEnv = process.env): GeckoClient {
  if (!singleton || opts.baseUrl !== undefined || opts.rpm !== undefined) singleton = createGeckoClient(opts, env);
  return singleton;
}

export function resetGeckoClient(): void {
  singleton = undefined;
}
