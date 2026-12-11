import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createCompositeProvider, createOhlcvSource } from '../src/chart/source.js';
import { cacheTtlMs, createGeckoProvider, type OhlcvProvider } from '../src/chart/provider.js';
import type { CandleSeries, Timeframe } from '../src/chart/types.js';

const PAIR = 'PairAddress111111111111111111111111111111';
const HOUR = 3_600;

function series(name: string, tf: Timeframe, count: number): CandleSeries {
  return {
    timeframe: tf,
    provider: name,
    fetchedAt: new Date(0).toISOString(),
    candles: Array.from({ length: count }, (_, i) => ({
      time: 1_760_000_000 + i * HOUR,
      open: 1,
      high: 1.1,
      low: 0.9,
      close: 1.05,
      volume: 10,
    })),
  };
}

/** A stub provider that records calls and answers with a fixed series or an error. */
function stub(name: string, behaviour: () => Promise<CandleSeries>) {
  const calls: { pair: string; tf: Timeframe; limit: number }[] = [];
  const provider: OhlcvProvider = {
    name,
    async fetchCandles(pairAddress, tf, limit) {
      calls.push({ pair: pairAddress, tf, limit });
      return behaviour();
    },
  };
  return { provider, calls };
}

describe('OHLCV cache TTL', () => {
  it('scales with the bar size so high timeframes are not refetched every 20 s', () => {
    expect(cacheTtlMs('1m')).toBe(20_000); // floor: bar/4 is 15 s
    expect(cacheTtlMs('5m')).toBe(75_000);
    expect(cacheTtlMs('15m')).toBe(225_000);
    expect(cacheTtlMs('1h')).toBe(15 * 60_000); // capped: bar/4 is 15 min
    expect(cacheTtlMs('4h')).toBe(15 * 60_000);
    expect(cacheTtlMs('1d')).toBe(15 * 60_000);
  });

  it('serves a second call from cache inside the TTL', async () => {
    let calls = 0;
    const provider = createGeckoProvider({
      fetchImpl: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({ data: { attributes: { ohlcv_list: [[1_760_000_400, 1, 1.2, 0.9, 1.1, 100]] } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const first = await provider.fetchCandles(PAIR, '1d', 100);
    const second = await provider.fetchCandles(PAIR, '1d', 100);
    expect(calls).toBe(1);
    expect(second.candles).toEqual(first.candles);
  });
});

describe('OHLCV source selection', () => {
  it('falls through to the next provider when the first fails', async () => {
    const bad = stub('first-source', async () => {
      throw new Error('First 429 for 1h OHLCV');
    });
    const good = stub('geckoterminal', async () => series('geckoterminal', '1h', 3));
    const source = createCompositeProvider([bad.provider, good.provider]);

    const result = await source.fetchCandles(PAIR, '1h', 100);
    expect(result.provider).toBe('geckoterminal');
    expect(bad.calls).toHaveLength(1);
    expect(good.calls).toHaveLength(1);
  });

  it('treats an empty series as a failure and tries the next provider', async () => {
    const empty = stub('first-source', async () => series('first-source', '1h', 0));
    const good = stub('geckoterminal', async () => series('geckoterminal', '1h', 3));
    const source = createCompositeProvider([empty.provider, good.provider]);
    const result = await source.fetchCandles(PAIR, '1h', 100);
    expect(result.provider).toBe('geckoterminal');
  });

  it('reports every provider in the error when all of them fail', async () => {
    const first = stub('first-source', async () => {
      throw new Error('First 401 for 1h OHLCV');
    });
    const second = stub('geckoterminal', async () => {
      throw new Error('GeckoTerminal 429 for 1h OHLCV');
    });
    const source = createCompositeProvider([first.provider, second.provider]);
    await expect(source.fetchCandles(PAIR, '1h', 100)).rejects.toThrow(/First 401.*GeckoTerminal 429/);
  });

  it('is GeckoTerminal alone: Jupiter publishes no candles and stored candles are the fallback', () => {
    const source = createOhlcvSource({ gecko: { fetchImpl: async () => new Response('{}') } });
    expect(source.chain()).toEqual(['geckoterminal']);
  });
});
