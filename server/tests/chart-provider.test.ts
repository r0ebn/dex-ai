import { describe, expect, it } from 'vitest';
import { candlesFromSnapshots, createGeckoProvider } from '../src/chart/provider.js';
import { createCompositeProvider } from '../src/chart/source.js';

const PAIR = 'EhPzeSdXTyMvWZ1iy5NT3LrNjY1xbC1KGqSpL1kqNYiv';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
    // Clients read the body as text so a non-JSON error page stays readable, so the
    // fake response has to answer that too — a real Response always can.
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function ohlcv(rows: [number, number, number, number, number, number][]): unknown {
  return { data: { attributes: { ohlcv_list: rows } } };
}

/** 1h buckets, oldest first: [time, open, high, low, close, volume]. */
const ROWS: [number, number, number, number, number, number][] = [
  [1_760_004_000, 1, 1.2, 0.9, 1.1, 100],
  [1_760_000_400, 1, 1.1, 0.8, 1, 90],
];

describe('geckoterminal OHLCV provider', () => {
  it('maps and sorts real provider rows without inventing any', async () => {
    const provider = createGeckoProvider({ fetchImpl: async () => jsonResponse(ohlcv(ROWS)), retryDelayMs: 1 });
    const series = await provider.fetchCandles(PAIR, '1h', 100);
    expect(series.provider).toBe('geckoterminal');
    expect(series.candles.map((c) => c.time)).toEqual([1_760_000_400, 1_760_004_000]);
    expect(series.candles[1]).toMatchObject({ open: 1, high: 1.2, low: 0.9, close: 1.1, volume: 100 });
  });

  it('retries once after a 429 and returns the candles', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      retryDelayMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? jsonResponse({}, 429) : jsonResponse(ohlcv(ROWS));
      },
    });
    const series = await provider.fetchCandles(PAIR, '1h', 100);
    expect(calls).toBe(2);
    expect(series.candles).toHaveLength(2);
  });

  it('honours Retry-After from a 429 before retrying', async () => {
    const seen: number[] = [];
    let calls = 0;
    const provider = createGeckoProvider({
      retryDelayMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        seen.push(Date.now());
        return calls === 1 ? jsonResponse({}, 429, { 'retry-after': '1' }) : jsonResponse(ohlcv(ROWS));
      },
    });
    await provider.fetchCandles(PAIR, '1h', 100);
    expect(calls).toBe(2);
    expect(seen[1] - seen[0]).toBeGreaterThanOrEqual(900);
  });

  it('gives up after the second 429 instead of looping', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      retryDelayMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({}, 429);
      },
    });
    await expect(provider.fetchCandles(PAIR, '1h', 100)).rejects.toThrow('GeckoTerminal 429');
    expect(calls).toBe(2);
  });

  it('does not retry a non-retryable status', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      retryDelayMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({}, 404);
      },
    });
    await expect(provider.fetchCandles(PAIR, '1h', 100)).rejects.toThrow('GeckoTerminal 404');
    expect(calls).toBe(1);
  });

  it('backs off instead of re-asking the provider after a 429', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      retryDelayMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({}, 429);
      },
    });
    await expect(provider.fetchCandles(PAIR, '1h', 100)).rejects.toThrow('GeckoTerminal 429');
    expect(calls).toBe(2);
    await expect(provider.fetchCandles(PAIR, '1h', 100)).rejects.toThrow('backing off');
    expect(calls).toBe(2);
    // The 429 spent a process-wide budget, so a different timeframe does not ask again either:
    // a call made while the shared cooldown runs never reaches the provider.
    await expect(provider.fetchCandles(PAIR, '4h', 100)).rejects.toThrow('GeckoTerminal rate limited for 4h OHLCV');
    expect(calls).toBe(2);
  });

  it('shares one egress budget between the OHLCV client and the market client', async () => {
    // Both clients are built with the same injected budget, which is what the process does with
    // the real endpoint: a 429 seen by one caller stops the other from spending the same slot.
    let ocvCalls = 0;
    let marketCalls = 0;
    const { createGeckoBudget } = await import('../src/intelligence/market/gecko-budget.js');
    const budget = createGeckoBudget({ rpm: 60 });
    const provider = createGeckoProvider({
      budget,
      retryDelayMs: 1,
      fetchImpl: async () => {
        ocvCalls += 1;
        return jsonResponse({}, 429);
      },
    });
    await expect(provider.fetchCandles(PAIR, '1h', 100)).rejects.toThrow('GeckoTerminal 429');
    expect(ocvCalls).toBe(2);
    const { createGeckoClient } = await import('../src/intelligence/market/geckoterminal.js');
    const client = createGeckoClient({
      budget,
      fetchImpl: async () => {
        marketCalls += 1;
        return jsonResponse({ data: { id: 'x', attributes: { name: 'X', address: 'mint', base_token_price_usd: '1', reserve_in_usd: '1000' } } });
      },
    });
    await expect(client.pools(PAIR)).rejects.toThrow(/rate limited|cooling down/);
    expect(marketCalls).toBe(0);
  });

  it('serves a repeat call from the short cache instead of the network', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      retryDelayMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse(ohlcv(ROWS));
      },
    });
    await provider.fetchCandles(PAIR, '1h', 100);
    await provider.fetchCandles(PAIR, '1h', 100);
    expect(calls).toBe(1);
  });
});

describe('candlesFromSnapshots', () => {
  it('aggregates observations into buckets and drops invalid prices', () => {
    const candles = candlesFromSnapshots(
      [
        { at: '2026-01-01T00:00:10.000Z', priceUsd: 1 },
        { at: '2026-01-01T00:00:40.000Z', priceUsd: 1.5 },
        { at: '2026-01-01T00:00:50.000Z', priceUsd: 0.5 },
        { at: '2026-01-01T00:01:05.000Z', priceUsd: 2 },
        { at: '2026-01-01T00:02:05.000Z', priceUsd: 0 },
      ],
      '1m',
    );
    expect(candles).toHaveLength(2);
    expect(candles[0]).toMatchObject({ open: 1, high: 1.5, low: 0.5, close: 0.5 });
    expect(candles[1]).toMatchObject({ open: 2, close: 2 });
  });
});

describe('geckoterminal rate-limit compliance', () => {
  const futureDate = (seconds: number) => new Date(Date.now() + seconds * 1000).toUTCString();

  it('parses Retry-After as an HTTP-date and waits for it', async () => {
    let calls = 0;
    const started = Date.now();
    const provider = createGeckoProvider({
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? jsonResponse({}, 429, { 'retry-after': futureDate(2) }) : jsonResponse(ohlcv(ROWS));
      },
    });
    const series = await provider.fetchCandles(PAIR, '1h', 100);
    expect(series.candles).toHaveLength(2);
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
  });

  it('never retries earlier than a long Retry-After asks, and holds the backoff for that long', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({}, 429, { 'retry-after': '120' });
      },
    });
    await expect(provider.fetchCandles(PAIR, '15m', 100)).rejects.toThrow(/not retrying early/);
    expect(calls).toBe(1);
    await expect(provider.fetchCandles(PAIR, '15m', 100)).rejects.toThrow(/backing off/);
    expect(calls).toBe(1);
  });

  it('serves a smaller request from a larger cached series instead of fetching twice', async () => {
    let calls = 0;
    const rows: [number, number, number, number, number, number][] = [
      [1_760_004_000, 1, 1.2, 0.9, 1.1, 100],
      [1_760_007_600, 1, 1.1, 0.8, 1, 90],
      [1_760_011_200, 1, 1.3, 0.9, 1.2, 120],
    ];
    const provider = createGeckoProvider({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse(ohlcv(rows));
      },
    });
    const wide = await provider.fetchCandles(PAIR, '1h', 500);
    const narrow = await provider.fetchCandles(PAIR, '1h', 2);
    expect(wide.candles).toHaveLength(3);
    expect(narrow.candles).toHaveLength(2);
    expect(narrow.candles[1]!.time).toBe(wide.candles[2]!.time);
    expect(calls).toBe(1);
  });

  it('collapses concurrent identical requests into one network call', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      fetchImpl: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse(ohlcv(ROWS));
      },
    });
    const [a, b] = await Promise.all([
      provider.fetchCandles(PAIR, '4h', 100),
      provider.fetchCandles(PAIR, '4h', 100),
    ]);
    expect(calls).toBe(1);
    expect(a.candles).toHaveLength(b.candles.length);
  });

  it('caps the burst so a fan-out cannot fire the whole per-minute allowance at once', async () => {
    const { RateLimiter } = await import('../src/market-data/http.js');
    const limiter = new RateLimiter(25, 2);
    const grants: number[] = [];
    for (let i = 0; i < 2; i += 1) await limiter.acquire(), grants.push(Date.now());
    expect(grants).toHaveLength(2);
    const started = Date.now();
    await limiter.acquire();
    // The third grant has to wait for a token to refill at 25/min.
    expect(Date.now() - started).toBeGreaterThan(500);
  });
});

describe('composite fallthrough', () => {
  it('falls through when the first provider answers empty, at every timeframe', async () => {
    const asked: string[] = [];
    const empty = {
      name: 'empty-source',
      async fetchCandles(_pair: string, tf: '1d' | '4h') {
        asked.push(tf);
        return { timeframe: tf, candles: [], provider: 'empty-source', fetchedAt: new Date().toISOString() };
      },
    };
    const gecko = createGeckoProvider({ fetchImpl: async () => jsonResponse(ohlcv(ROWS)), retryDelayMs: 1 });
    const source = createCompositeProvider([empty as never, gecko]);

    const daily = await source.fetchCandles(PAIR, '1d', 100);
    const fourHour = await source.fetchCandles(PAIR, '4h', 100);

    expect(asked).toEqual(['1d', '4h']);
    expect(daily.provider).toBe('geckoterminal');
    expect(fourHour.provider).toBe('geckoterminal');
    // An empty answer is a gap, never a chart with invented bars.
    expect(daily.candles.length).toBeGreaterThan(0);
  });

  it('never returns an empty series as success when every provider is empty', async () => {
    const empty = {
      name: 'empty-source',
      async fetchCandles() {
        return { timeframe: '1d' as const, candles: [], provider: 'empty-source', fetchedAt: new Date().toISOString() };
      },
    };
    const source = createCompositeProvider([empty]);
    await expect(source.fetchCandles(PAIR, '1d', 100)).rejects.toThrow(/no candles/);
  });
});
