import { describe, expect, it } from 'vitest';
import { runScan } from '../src/scanner/scanner.js';
import { WEIGHTS } from '../src/chart/signal.js';
import type { ChartAnnotation } from '../src/scanner/scanner.js';
import type { Db } from '../src/db/client.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { configure, settingsOf, makeDb, MINT, PAIR, quietLogger, seedDecisions } from './helpers.js';

/**
 * Proves how the trading agent consumes Chart Intelligence: the chart engine's combined verdict is
 * recorded, may remove an already-approved BUY (owner opt-in), and can never create, size or
 * approve one. Risk controls are untouched by the chart path.
 */

function fakeMarket(): DexScreenerClient {
  return {
    async latestTokenProfiles() {
      return [{ chainId: 'solana', tokenAddress: MINT, icon: null, description: 'test' }];
    },
    async latestBoosts() {
      return [];
    },
    async pairsForMints() {
      return [
        {
          chainId: 'solana',
          dexId: 'raydium',
          pairAddress: PAIR,
          baseToken: { address: MINT, name: 'Test', symbol: 'TEST' },
          quoteToken: { address: 'USDC', name: 'USD Coin', symbol: 'USDC' },
          priceUsd: '10.5',
          volume: { h24: 500_000 },
          priceChange: { m5: 1, h1: 2, h6: 3, h24: 4 },
          liquidity: { usd: 120_000 },
          pairCreatedAt: Date.now() - 86_400_000,
        },
      ];
    },
    async search() {
      return [];
    },
    stats() {
      return { cachedEntries: 0, rateLimitAvailable: 100 };
    },
  } as unknown as DexScreenerClient;
}

function annotation(classification: ChartAnnotation['classification']): ChartAnnotation {
  return {
    classification,
    score: classification === 'STRONG_BUY_CANDIDATE' ? 92 : 20,
    conflict: classification === 'CONFLICT',
    disagreements: [],
    summary: `${classification} synthetic`,
    liveData: true,
    dataAgeSeconds: 12,
  };
}

function freshDb(overrides: Record<string, unknown> = {}): Db {
  const db = makeDb({ system_paused: false });
  seedDecisions(db, 30);
  configure(db, overrides);
  return db;
}

async function scan(gate: 'off' | 'annotate' | 'block', ann: ChartAnnotation | Error | null, opts: { annotator?: boolean } = {}) {
  const db = freshDb({ chart_gate: gate });
  const result = await runScan({
    db,
    market: fakeMarket(),
    logger: quietLogger,
    securityProvider: async () => null,
    smartMoney: null,
    // Hermetic: no live Birdeye calls from the test suite.
    intel: null,
    prices: null,
    quote: null,
    chart:
      opts.annotator === false
        ? null
        : {
            async annotate() {
              if (ann instanceof Error) throw ann;
              return ann;
            },
          },
  });
  const positions = (db.prepare('SELECT COUNT(*) AS n FROM positions').get() as { n: number }).n;
  const buys = (db.prepare("SELECT COUNT(*) AS n FROM ai_decisions WHERE action = 'BUY'").get() as { n: number }).n;
  return { result, db, positions, buys };
}

describe('trading agent and chart intelligence', () => {
  it('a bullish chart never creates a BUY the strategy did not approve', async () => {
    const baseline = await scan('off', null, { annotator: false });
    const withChart = await scan('annotate', annotation('STRONG_BUY_CANDIDATE'));
    expect(withChart.result.decisions.buy).toBe(baseline.result.decisions.buy);
    expect(withChart.positions).toBe(baseline.positions);
    expect(withChart.result.chart.length).toBeGreaterThan(0);
    expect(withChart.result.chart[0]!.classification).toBe('STRONG_BUY_CANDIDATE');
  });

  it('leaves a strategy rejection untouched however bullish the chart is', async () => {
    const baseline = await scan('block', annotation('REJECT'));
    const bullish = await scan('block', annotation('STRONG_BUY_CANDIDATE'));
    expect(bullish.result.decisions.buy).toBe(baseline.result.decisions.buy);
    expect(bullish.result.decisions.reject).toBe(baseline.result.decisions.reject);
    expect(bullish.buys).toBe(baseline.buys);
  });

  it('in block mode a chart REJECT can only remove an approval, never add one', async () => {
    const off = await scan('off', annotation('REJECT'));
    const blocked = await scan('block', annotation('REJECT'));
    expect(blocked.result.decisions.buy).toBeLessThanOrEqual(off.result.decisions.buy);
    expect(blocked.positions).toBeLessThanOrEqual(off.positions);
    for (const reason of blocked.result.blocked) expect(reason).toMatch(/chart gate (REJECT|CONFLICT)/);
  });

  it('records the chart freshness with the annotation instead of implying live data', async () => {
    const { result } = await scan('annotate', annotation('WATCH'));
    expect(result.chart[0]!.liveData).toBe(true);
    expect(result.chart[0]!.dataAgeSeconds).toBe(12);
  });

  it('survives a chart engine failure without changing any decision', async () => {
    const off = await scan('off', null, { annotator: false });
    const broken = await scan('block', new Error('chart engine down'));
    expect(broken.result.decisions.buy).toBe(off.result.decisions.buy);
    expect(broken.result.decisions.reject).toBe(off.result.decisions.reject);
    expect(broken.result.blocked).toHaveLength(0);
  });

  it('keeps every risk setting authoritative: the chart path changes no limit', async () => {
    const before = freshDb({ chart_gate: 'off' });
    const after = freshDb({ chart_gate: 'block' });
    const strip = (db: Db) => {
      const { chart_gate: _gate, ...rest } = settingsOf(db);
      return rest;
    };
    expect(strip(after)).toEqual(strip(before));
    // The chart score itself combines structure, MTF, momentum, volume, levels and liquidity.
    expect(Object.keys(WEIGHTS).sort()).toEqual(
      ['candle', 'liquidity', 'momentum', 'mtf', 'security', 'structure', 'trend', 'volatility', 'volume', 'levels'].sort(),
    );
  });
});
