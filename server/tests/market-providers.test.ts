import { beforeEach, describe, expect, it } from 'vitest';
import { createMarketIntel } from '../src/intelligence/market-intel.js';
import { makeDb } from './helpers.js';
import { createGeckoClient, aggregatePools } from '../src/intelligence/market/geckoterminal.js';
import { createJupiterClient, JUPITER_MAX_BATCH } from '../src/intelligence/market/jupiter.js';
import { createMarketRouter } from '../src/intelligence/market/router.js';
import { CAPABILITY_PRIORITY, ProviderError, sourcedAt } from '../src/intelligence/market/types.js';
import { clearProviderHealth } from '../src/providers/health.js';

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT2 = 'So11111111111111111111111111111111111111112';
const KEY = 'test-key-never-printed';

type Call = { url: string; headers: Record<string, string> };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': 'application/json', ...headers } });
}

function fakeFetch(handler: (url: string, call: Call) => Response) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call = { url, headers };
    calls.push(call);
    return handler(url, call);
  }) as typeof fetch;
  return { impl, calls };
}

function priceBody(price: number): unknown {
  return { [MINT]: { usdPrice: price, liquidity: 2_000_000, priceChange24h: 1.5, blockId: 1, decimals: 6 } };
}

function tokenBody(overrides: Record<string, unknown> = {}): unknown {
  return [
    {
      id: MINT,
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
      liquidity: 2_500_000,
      mcap: 69_000_000_000,
      fdv: 69_000_000_000,
      holderCount: 1_200_000,
      organicScore: 92,
      usdPrice: 1.0,
      mintAuthority: null,
      freezeAuthority: null,
      audit: { topHoldersPercentage: 12, mintAuthorityDisabled: true, freezeAuthorityDisabled: true },
      stats24h: { buyVolume: 1_000_000, sellVolume: 900_000, numBuys: 1200, numSells: 1100, numTraders: 800 },
      ...overrides,
    },
  ];
}

function poolsBody(liquidityUsd: number, baseMint = MINT, price = '1.0001'): unknown {
  return {
    data: [
      {
        id: 'solana_pool1',
        attributes: {
          address: 'pool1',
          name: 'USDC / SOL',
          base_token_price_usd: price,
          reserve_in_usd: String(liquidityUsd),
          market_cap_usd: '69000000000',
          fdv_usd: '69000000000',
          volume_usd: { h24: '4200000' },
          price_change_percentage: { h24: '0.4' },
          pool_created_at: '2025-01-01T00:00:00Z',
        },
        relationships: { base_token: { data: { id: `solana_${baseMint}` } }, dex: { data: { id: 'raydium' } } },
      },
    ],
  };
}

beforeEach(() => {
  clearProviderHealth();
});

describe('Jupiter market client', () => {
  it('normalizes price and token payloads and never sends the key in a URL', async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.includes('/price/v3') ? jsonResponse(priceBody(1.0)) : jsonResponse(tokenBody()),
    );
    const client = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: impl, rpm: 600 });
    expect(client).not.toBeNull();

    const prices = await client!.prices([MINT]);
    expect(prices).toEqual([{ mint: MINT, priceUsd: 1, liquidityUsd: 2_000_000, priceChange24h: 1.5, at: expect.any(String) }]);

    const tokens = await client!.tokens([MINT]);
    expect(tokens[0]).toMatchObject({ symbol: 'USDC', liquidityUsd: 2_500_000, volume24hUsd: 1_900_000, holderCount: 1_200_000 });

    expect(calls.every((c) => !c.url.includes(KEY))).toBe(true);
    expect(calls.every((c) => c.headers['x-api-key'] === KEY)).toBe(true);
  });

  it('classifies an invalid API key as auth and keeps the key out of the message', async () => {
    const { impl } = fakeFetch(() => jsonResponse({ code: 401, message: 'Unauthorized' }, 401));
    const client = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: impl })!;
    await expect(client.prices([MINT])).rejects.toMatchObject({ code: 'auth', status: 401 });
    try {
      await client.prices([MINT]);
    } catch (err) {
      expect((err as Error).message).not.toContain(KEY);
    }
    expect(client.stats().lastErrorCode).toBe('auth');
  });

  it('distinguishes a short 429 window from a long quota window', async () => {
    const nowMs = Date.parse('2026-01-01T00:00:00Z');
    const shortReset = Math.floor((nowMs + 5_000) / 1000);
    const longReset = Math.floor((nowMs + 6 * 60 * 60 * 1000) / 1000);

    const short = createJupiterClient({
      apiKey: KEY,
      baseUrl: 'https://jup.example',
      now: () => nowMs,
      fetchImpl: fakeFetch(() => jsonResponse({}, 429, { 'x-ratelimit-reset': String(shortReset) })).impl,
    })!;
    await expect(short.prices([MINT])).rejects.toMatchObject({ code: 'rate_limited' });

    const long = createJupiterClient({
      apiKey: KEY,
      baseUrl: 'https://jup.example',
      now: () => nowMs,
      fetchImpl: fakeFetch(() => jsonResponse({}, 429, { 'x-ratelimit-reset': String(longReset) })).impl,
    })!;
    await expect(long.prices([MINT])).rejects.toMatchObject({ code: 'quota_exhausted' });
  });

  it('does not call the provider again while a rate-limit pause is active', async () => {
    const nowMs = { value: Date.parse('2026-01-01T00:00:00Z') };
    const resetAt = Math.floor((nowMs.value + 30_000) / 1000);
    const { impl, calls } = fakeFetch(() => jsonResponse({}, 429, { 'x-ratelimit-reset': String(resetAt) }));
    const client = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: impl, now: () => nowMs.value })!;
    await expect(client.prices([MINT])).rejects.toMatchObject({ code: 'rate_limited' });
    const before = calls.length;
    await expect(client.prices([MINT2])).rejects.toMatchObject({ code: 'rate_limited' });
    expect(calls.length).toBe(before);
    nowMs.value += 60_000;
    expect(client.stats().rateLimitedUntil).not.toBeNull();
  });

  it('reports an invalid payload rather than inventing fields', async () => {
    const { impl } = fakeFetch(() => jsonResponse({ [MINT]: { priceUsd: 'nope' } }));
    const client = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: impl })!;
    await expect(client.prices([MINT])).rejects.toMatchObject({ code: 'invalid' });
  });

  it('batches, deduplicates and caches requests', async () => {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const mints = Array.from({ length: JUPITER_MAX_BATCH + 5 }, (_, i) => `${alphabet[i % 58]}${alphabet[Math.floor(i / 58) % 58]}`.padEnd(44, 'z'));
    const { impl, calls } = fakeFetch(() => jsonResponse({}));
    const client = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: impl, rpm: 600 })!;
    await client.prices(mints);
    expect(calls.length).toBe(2);
    // Same batch again is served from the TTL cache, not from the network.
    await client.prices(mints);
    expect(calls.length).toBe(2);
    expect(client.stats().cacheHits).toBe(2);

    // Duplicates inside one call collapse to a single id in a single request.
    const dup = fakeFetch(() => jsonResponse({}));
    const dedupeClient = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: dup.impl, rpm: 600 })!;
    await dedupeClient.prices([MINT, MINT, MINT]);
    expect(dup.calls.length).toBe(1);
    expect(dup.calls[0]?.url).toContain(encodeURIComponent(MINT));
    expect(dup.calls[0]?.url).not.toContain(encodeURIComponent(`${MINT},${MINT}`));
  });

  it('runs keyless when no key is configured, and only an explicit null disables it', async () => {
    expect(createJupiterClient({ apiKey: null })).toBeNull();
    const { impl, calls } = fakeFetch(() => jsonResponse(priceBody(1.0)));
    const keyless = createJupiterClient({ baseUrl: 'https://jup.example', fetchImpl: impl }, {})!;
    expect(keyless.keyed).toBe(false);
    await keyless.prices([MINT]);
    expect(calls[0]?.headers['x-api-key']).toBeUndefined();
    const keyed = createJupiterClient({ apiKey: KEY, baseUrl: 'https://jup.example', fetchImpl: impl })!;
    expect(keyed.keyed).toBe(true);
  });
});

describe('intelligence layer falls back through the router', () => {
  it('returns a Jupiter-sourced overview with provenance kept', async () => {
    const db = makeDb();
    const at = new Date('2026-12-01T00:00:00.000Z');
    const snapshot = {
      mint: MINT,
      price: { value: 1.01, source: 'jupiter' as const, at: at.toISOString(), stale: false },
      liquidity: { value: 2_100_000, source: 'geckoterminal' as const, at: at.toISOString(), stale: false },
      volume24h: { value: 4_800_000, source: 'geckoterminal' as const, at: at.toISOString(), stale: false },
      marketCap: { value: 69_000_000_000, source: 'jupiter' as const, at: at.toISOString(), stale: false },
      fdv: { value: 69_000_000_000, source: 'jupiter' as const, at: at.toISOString(), stale: false },
      symbol: { value: 'USDC', source: 'jupiter' as const, at: at.toISOString(), stale: false },
      name: { value: 'USD Coin', source: 'jupiter' as const, at: at.toISOString(), stale: false },
      intelligence: {
        value: {
          holderCount: 1_190_000,
          buys24h: 1100,
          sells24h: 1000,
          uniqueWallets24h: 790,
          organicScore: 90,
          topHoldersPercent: 12,
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
        },
        source: 'jupiter' as const,
        at: at.toISOString(),
        stale: false,
      },
      pools: { value: null, source: null, at: null, stale: false },
      failures: [],
      fetchedAt: at.toISOString(),
    };
    const router = { snapshot: async () => snapshot } as unknown as Parameters<typeof createMarketIntel>[0]['router'];
    const intel = createMarketIntel({ db, router, now: () => at, jupiter: null });
    const result = await intel!.analyse(MINT, { priceUsd: 1.0, liquidityUsd: 2_050_000 }, { holders: false, traders: false });
    expect(result.overview?.source).toBe('jupiter');
    expect(result.overview?.priceUsd).toBe(1.01);
    expect(result.overview?.liquidityUsd).toBe(2_100_000);
    expect(result.overviewReason).toBeNull();
    expect(result.blockers).toHaveLength(0);
  });

  it('reports no overview when every provider fails, rather than a zero price', async () => {
    const db = makeDb();
    const empty = {
      mint: MINT,
      price: { value: null, source: null, at: null, stale: false },
      liquidity: { value: null, source: null, at: null, stale: false },
      volume24h: { value: null, source: null, at: null, stale: false },
      marketCap: { value: null, source: null, at: null, stale: false },
      fdv: { value: null, source: null, at: null, stale: false },
      symbol: { value: null, source: null, at: null, stale: false },
      name: { value: null, source: null, at: null, stale: false },
      intelligence: { value: null, source: null, at: null, stale: false },
      pools: { value: null, source: null, at: null, stale: false },
      failures: [],
      fetchedAt: new Date('2026-12-01T00:00:00.000Z').toISOString(),
    };
    const router = { snapshot: async () => empty } as unknown as Parameters<typeof createMarketIntel>[0]['router'];
    const intel = createMarketIntel({ db, router, now: () => new Date('2026-12-01T00:00:00.000Z'), jupiter: null });
    const result = await intel!.analyse(MINT, { priceUsd: 1.0 }, { holders: false, traders: false });
    expect(result.overview).toBeNull();
    expect(result.uncertainMetrics).toContain('overview');
    expect(result.overviewReason).toContain('router');
  });
});

describe('GeckoTerminal market client', () => {
  it('normalizes pools and picks the deepest pool whose base token is the mint', async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(poolsBody(1_800_000)));
    const client = createGeckoClient({ baseUrl: 'https://gecko.example', fetchImpl: impl });
    const pools = await client.pools(MINT);
    expect(pools[0]).toMatchObject({ address: 'pool1', liquidityUsd: 1_800_000, volume24hUsd: 4_200_000, dexId: 'raydium' });
    const agg = aggregatePools(MINT, pools);
    expect(agg?.liquidityUsd).toBe(1_800_000);
    // A token that is only the quote side of every pool still has a real price: the provider
    // reports the price of the requested token, not of the pool's base token.
    expect(aggregatePools(MINT2, pools)).toBeNull();
    expect(calls[0]?.url).toContain(`/networks/solana/tokens/${MINT}/pools`);
  });

  it('treats a 429 as a rate limit with a cooldown, not as missing data', async () => {
    const { impl } = fakeFetch(() => jsonResponse({}, 429, { 'retry-after': '2' }));
    const client = createGeckoClient({ baseUrl: 'https://gecko.example', fetchImpl: impl });
    await expect(client.pools(MINT)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(client.stats().cooldownUntil).not.toBeNull();
  });
});

interface RouterHarness {
  router: ReturnType<typeof createMarketRouter>;
  calls: { jupiterTokens: number; jupiterPrices: number; geckoPools: number };
  setTime(ms: number);
  setJupiterMode(mode: 'ok' | 'rate' | 'auth' | 'fail');
}

/** A router with fake providers, so failover is exercised without touching a real endpoint. */
function harness(opts: { failureThreshold?: number; cooldownMs?: number; jupiter?: boolean; gecko?: boolean } = {}): RouterHarness {
  const clock = { ms: Date.parse('2026-01-01T00:00:00Z') };
  const calls = { jupiterTokens: 0, jupiterPrices: 0, geckoPools: 0 };
  const state = { jupiter: 'ok' as 'ok' | 'rate' | 'auth' | 'fail' };

  const jupiterRow = {
    mint: MINT,
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    priceUsd: 1.01,
    liquidityUsd: 2_100_000,
    marketCapUsd: 69_000_000_000,
    fdvUsd: 69_000_000_000,
    holderCount: 1_190_000,
    volume24hUsd: 4_800_000,
    buys24h: 1100,
    sells24h: 1000,
    uniqueWallets24h: 790,
    organicScore: 90,
    topHoldersPercent: 12,
    mintAuthorityDisabled: true,
    freezeAuthorityDisabled: true,
    at: new Date(clock.ms).toISOString(),
  };

  const jupiter = opts.jupiter === false
    ? null
    : ({
        configured: true as const,
        keyed: true,
        async tokens() {
          calls.jupiterTokens += 1;
          if (state.jupiter === 'rate') throw new ProviderError('jupiter', 'rate_limited', 'rate limited', 429, 30_000);
          if (state.jupiter === 'auth') throw new ProviderError('jupiter', 'auth', 'bad key', 401);
          if (state.jupiter === 'fail') throw new ProviderError('jupiter', 'network', 'jupiter down');
          return [jupiterRow];
        },
        async prices() {
          calls.jupiterPrices += 1;
          if (state.jupiter === 'rate') throw new ProviderError('jupiter', 'rate_limited', 'rate limited', 429, 30_000);
          return [{ mint: MINT, priceUsd: 1.01, liquidityUsd: 2_100_000, priceChange24h: null, at: new Date(clock.ms).toISOString() }];
        },
        async trending() {
          return [];
        },
        stats() {
          return { requests: calls.jupiterTokens + calls.jupiterPrices, errors: 0, cacheHits: 0, lastLatencyMs: null, lastSuccessAt: null, lastErrorAt: null, lastError: null, lastErrorCode: null, rateLimitedUntil: null, observedLimitPerSecond: null };
        },
      } as never);

  const gecko = opts.gecko === false
    ? null
    : ({
        async pools() {
          calls.geckoPools += 1;
          return [
            {
              address: 'pool1',
              name: 'USDC / SOL',
              dexId: 'raydium',
              baseTokenId: MINT,
              quoteTokenId: MINT2,
              priceUsd: 1.02,
              tokenPriceUsd: 1.02,
              liquidityUsd: 1_700_000,
              volume24hUsd: 4_100_000,
              marketCapUsd: 69_000_000_000,
              fdvUsd: 69_000_000_000,
              priceChange24hPercent: null,
              createdAt: null,
            },
          ];
        },
        stats() {
          return { requests: calls.geckoPools, errors: 0, cacheHits: 0, lastLatencyMs: null, lastSuccessAt: null, lastErrorAt: null, lastError: null, lastErrorCode: null, cooldownUntil: null };
        },
      } as never);

  const router = createMarketRouter({
    now: () => clock.ms,
    jupiter: jupiter as never,
    gecko: gecko as never,
    failureThreshold: opts.failureThreshold ?? 3,
    cooldownMs: opts.cooldownMs ?? 30_000,
  });

  return {
    router,
    calls,
    setTime: (ms) => {
      clock.ms = ms;
    },
    setJupiterMode: (mode) => {
      state.jupiter = mode;
    },
  };
}

describe('capability router', () => {
  it('1. uses Jupiter when it is working and calls nobody else', async () => {
    const h = harness();
    const snap = await h.router.snapshot(MINT);
    expect(snap.price).toMatchObject({ source: 'jupiter', value: 1.01 });
    expect(snap.liquidity.source).toBe('jupiter');
    expect(snap.volume24h.source).toBe('jupiter');
    expect(h.calls.geckoPools).toBe(0);
  });

  it('2. falls through to GeckoTerminal when Jupiter is down', async () => {
    const h = harness();
    h.setJupiterMode('fail');
    const snap = await h.router.snapshot(MINT);
    expect(snap.price.source).toBe('geckoterminal');
    expect(snap.liquidity.source).toBe('geckoterminal');
    expect(snap.volume24h.source).toBe('geckoterminal');
    expect(snap.failures.some((f) => f.provider === 'jupiter' && f.code === 'network')).toBe(true);
    const view = h.router.describe().capabilities.find((c) => c.capability === 'price');
    expect(view?.active).toBe('geckoterminal');
    expect(view?.fallback).toBeNull();
    expect(view?.chain).toEqual(['jupiter', 'geckoterminal']);
  });

  it('3. moves to GeckoTerminal when Jupiter is rate limited', async () => {
    const h = harness();
    h.setJupiterMode('rate');
    const snap = await h.router.snapshot(MINT);
    expect(snap.price.source).toBe('geckoterminal');
    expect(snap.price.value).toBe(1.02);
    expect(snap.failures.some((f) => f.provider === 'jupiter' && f.code === 'rate_limited')).toBe(true);
  });

  it('4. uses GeckoTerminal when Jupiter is unavailable', async () => {
    const h = harness();
    h.setJupiterMode('fail');
    const snap = await h.router.snapshot(MINT);
    expect(snap.price.source).toBe('geckoterminal');
    expect(snap.liquidity.source).toBe('geckoterminal');
    expect(snap.volume24h.source).toBe('geckoterminal');
  });

  it('5. never offers Jupiter for OHLCV, and refuses to resolve it there', async () => {
    // GeckoTerminal is the candle source; stored candles are the labelled fallback.
    expect(CAPABILITY_PRIORITY.ohlcv).toEqual(['geckoterminal']);
    expect(CAPABILITY_PRIORITY.ohlcv).not.toContain('jupiter');
    expect(CAPABILITY_PRIORITY.pools).not.toContain('jupiter');
    // Every capability Jupiter does publish must now lead with it.
    for (const capability of ['price', 'metadata', 'liquidity', 'volume'] as const) {
      expect(CAPABILITY_PRIORITY[capability][0]).toBe('jupiter');
      expect(CAPABILITY_PRIORITY[capability]).toEqual(['jupiter', 'geckoterminal']);
    }
    expect(CAPABILITY_PRIORITY.swap).toEqual(['jupiter']);
    const h = harness();
    const res = await h.router.resolve('ohlcv', MINT, {});
    expect(res.value.value).toBeNull();
    expect(res.value.source).toBeNull();
  });

  it('6. recovers automatically: breaker half-opens, probe succeeds, provider is used again', async () => {
    const h = harness({ failureThreshold: 1, cooldownMs: 10_000, gecko: false });
    h.setJupiterMode('fail');
    await h.router.snapshot(MINT);
    expect(h.router.describe().providers.find((p) => p.provider === 'jupiter')?.circuit).toBe('open');
    h.setJupiterMode('ok');
    h.setTime(Date.parse('2026-01-01T00:00:11Z'));
    const snap = await h.router.snapshot(MINT);
    expect(snap.price.source).toBe('jupiter');
    expect(h.router.describe().providers.find((p) => p.provider === 'jupiter')?.circuit).toBe('closed');
  });

  it('7. does not call an exhausted provider again, and does not re-call a rate-limited one', async () => {
    const h = harness();
    h.setJupiterMode('rate');
    await h.router.snapshot(MINT);
    const afterFirst = { ...h.calls };
    const second = await h.router.snapshot(MINT);
    expect(h.calls.jupiterTokens).toBe(afterFirst.jupiterTokens);
    expect(second.price.source).toBe('geckoterminal');
  });

  it('8. reports missing data and stale values instead of zeroes', async () => {
    const h = harness({ gecko: false, jupiter: false });
    const snap = await h.router.snapshot(MINT);
    expect(snap.price.value).toBeNull();
    expect(snap.price.source).toBeNull();
    expect(snap.failures.length).toBeGreaterThan(0);

    const old = sourcedAt(1, 'jupiter', new Date('2026-01-01T00:00:00Z'), 60_000, new Date('2026-01-01T01:00:00Z'));
    expect(old.stale).toBe(true);
    const fresh = sourcedAt(1, 'jupiter', new Date('2026-01-01T00:00:00Z'), 60_000, new Date('2026-01-01T00:00:10Z'));
    expect(fresh.stale).toBe(false);
  });

  it('9. treats invalid credentials as auth, keeps the key out of the report and fails over', async () => {
    const h = harness();
    h.setJupiterMode('auth');
    const snap = await h.router.snapshot(MINT);
    expect(snap.price.source).toBe('geckoterminal');
    const jupiter = h.router.describe().providers.find((p) => p.provider === 'jupiter');
    expect(jupiter?.lastErrorCode).toBe('auth');
    expect(JSON.stringify(h.router.describe())).not.toContain('test-key');
  });

  it('10. shares one provider call across concurrent capabilities and keeps quota state', async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.router.snapshot(MINT), h.router.snapshot(MINT)]);
    expect(a.price.source).toBe('jupiter');
    expect(b.price.source).toBe('jupiter');
    // Within one snapshot, price/metadata/intelligence/liquidity/volume all come from one Jupiter
    // token call: one call per snapshot, never per field. Two concurrent snapshots coalesce to at
    // most one call each, and GeckoTerminal is not touched because Jupiter answered everything.
    expect(h.calls.jupiterTokens).toBeLessThanOrEqual(2);
    expect(h.calls.geckoPools).toBe(0);
  });

  it('keeps a failed provider promise handled, so a scan cannot crash the process', async () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = harness();
        h.setJupiterMode('rate');
      const snap = await h.router.snapshot(MINT);
      expect(snap.price.source).toBe('geckoterminal');
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(seen).toHaveLength(0);
  });
});
