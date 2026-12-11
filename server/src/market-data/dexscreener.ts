import { RateLimiter, TtlCache, fetchJson } from './http.js';
import {
  searchResponseSchema,
  tokenBoostSchema,
  tokenPairsResponseSchema,
  tokenProfileSchema,
  type DexPair,
  type DexTokenBoost,
  type DexTokenProfile,
} from './types.js';

export interface DexScreenerOptions {
  baseUrl?: string;
  requestsPerMinute?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface DexScreenerClient {
  latestTokenProfiles(): Promise<DexTokenProfile[]>;
  latestBoosts(): Promise<DexTokenBoost[]>;
  pairsForMints(mints: string[]): Promise<DexPair[]>;
  search(query: string): Promise<DexPair[]>;
  stats(): { cachedEntries: number; rateLimitAvailable: number };
}

const MAX_MINTS_PER_CALL = 30;

export function createDexScreenerClient(opts: DexScreenerOptions = {}): DexScreenerClient {
  const baseUrl = (opts.baseUrl ?? process.env.DEXSCREENER_BASE_URL ?? 'https://api.dexscreener.com').replace(/\/$/, '');
  const limiter = new RateLimiter(opts.requestsPerMinute ?? Number(process.env.DEXSCREENER_REQUESTS_PER_MINUTE ?? 240));
  const cache = new TtlCache(600);
  const fetchImpl = opts.fetchImpl ?? fetch;

  async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get<T>(key);
    if (hit !== undefined) return hit;
    const value = await load();
    cache.set(key, value, ttlMs);
    return value;
  }

  return {
    async latestTokenProfiles() {
      return cached('profiles', 60_000, async () => {
        const raw = await fetchJson<unknown>(`${baseUrl}/token-profiles/latest/v1`, { limiter, fetchImpl });
        const parsed = tokenProfileSchema.array().safeParse(raw);
        if (!parsed.success) throw new Error(`token-profiles schema mismatch: ${parsed.error.message}`);
        return parsed.data;
      });
    },

    async latestBoosts() {
      return cached('boosts', 60_000, async () => {
        const raw = await fetchJson<unknown>(`${baseUrl}/token-boosts/latest/v1`, { limiter, fetchImpl });
        const parsed = tokenBoostSchema.array().safeParse(raw);
        if (!parsed.success) throw new Error(`token-boosts schema mismatch: ${parsed.error.message}`);
        return parsed.data;
      });
    },

    async pairsForMints(mints) {
      const unique = [...new Set(mints.filter(isLikelyMint))].slice(0, 120);
      const out: DexPair[] = [];
      for (let i = 0; i < unique.length; i += MAX_MINTS_PER_CALL) {
        const batch = unique.slice(i, i + MAX_MINTS_PER_CALL);
        const key = `pairs:${batch.join(',')}`;
        const pairs = await cached(key, 20_000, async () => {
          const raw = await fetchJson<unknown>(`${baseUrl}/latest/dex/tokens/${batch.join(',')}`, {
            limiter,
            fetchImpl,
          });
          const parsed = tokenPairsResponseSchema.safeParse(raw);
          if (!parsed.success) throw new Error(`token pairs schema mismatch: ${parsed.error.message}`);
          return parsed.data.pairs ?? [];
        });
        out.push(...pairs);
      }
      return out;
    },

    async search(query) {
      const q = query.trim();
      if (!q) return [];
      return cached(`search:${q}`, 30_000, async () => {
        const raw = await fetchJson<unknown>(`${baseUrl}/latest/dex/search?q=${encodeURIComponent(q)}`, {
          limiter,
          fetchImpl,
        });
        const parsed = searchResponseSchema.safeParse(raw);
        if (!parsed.success) throw new Error(`search schema mismatch: ${parsed.error.message}`);
        return parsed.data.pairs ?? [];
      });
    },

    stats() {
      return { cachedEntries: 0, rateLimitAvailable: limiter.available };
    },
  };
}

export function isLikelyMint(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}
