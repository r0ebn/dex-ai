import { describe, expect, it } from 'vitest';
import { makeDb, MINT, PAIR, quietLogger } from './helpers.js';
import { createChartService, type ChartTarget } from '../src/chart/service.js';
import type { OhlcvProvider } from '../src/chart/provider.js';
import type { Candle, Timeframe } from '../src/chart/types.js';

/**
 * Validates the Chart Intelligence engine against the market conditions the trader will meet:
 * a steady trend each way, chop, a breakout, a breakdown, a volume spike, a thin pool and a token
 * with almost no history. Every series is synthetic and deterministic, so a failure names a regime
 * rather than a lucky candle.
 */

const TF_SEC: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14_400, '1d': 86_400 };

type Regime = 'bull' | 'bear' | 'sideways' | 'breakout' | 'breakdown' | 'volume-spike' | 'thin';

/** Deterministic close and volume for bar `i` of `n` under a named regime. */
function shape(regime: Regime, n: number, i: number): { close: number; volume: number } {
  const wobble = Math.sin(i / 3) * 0.15;
  switch (regime) {
    case 'bull':
      return { close: 100 * (1 + 0.0035 * i) + wobble, volume: 1000 + (i % 7) * 10 };
    case 'bear':
      return { close: 100 * (1 - 0.0032 * i) + wobble, volume: 1000 + (i % 7) * 10 };
    case 'sideways':
      return { close: 100 + Math.sin(i / 5) * 2.5, volume: 1000 };
    case 'breakout': {
      const base = n - 25;
      if (i < base) return { close: 100 + Math.sin(i / 5) * 1.2, volume: 1000 };
      return { close: 100 * (1 + 0.012 * (i - base)), volume: i >= n - 5 ? 5000 : 1200 };
    }
    case 'breakdown': {
      const base = n - 25;
      if (i < base) return { close: 100 + Math.sin(i / 5) * 1.2, volume: 1000 };
      return { close: 100 * (1 - 0.012 * (i - base)), volume: i >= n - 5 ? 5000 : 1200 };
    }
    case 'volume-spike':
      return { close: 100 + Math.sin(i / 5) * 1.2, volume: i === n - 1 ? 12_000 : 1000 };
    case 'thin':
      return { close: 100 + i * 0.4, volume: 40 };
  }
}

function series(regime: Regime, tf: Timeframe, count: number, nowSec: number): Candle[] {
  const size = TF_SEC[tf]!;
  // End on the newest bar that has fully closed, so the series is fresh by construction.
  const lastStart = Math.floor(nowSec / size) * size - size;
  return Array.from({ length: count }, (_, i) => {
    const { close, volume } = shape(regime, count, i);
    const prev = i === 0 ? close : shape(regime, count, i - 1).close;
    return {
      time: lastStart - (count - 1 - i) * size,
      open: prev,
      high: Math.max(prev, close) + 0.15,
      low: Math.min(prev, close) - 0.15,
      close,
      volume,
    };
  });
}

const COUNTS: Record<string, number> = { '15m': 220, '1h': 220, '4h': 220 };

function target(overrides: Partial<ChartTarget> = {}): ChartTarget {
  return {
    mint: MINT,
    symbol: 'SYN',
    pairAddress: PAIR,
    priceUsd: 100,
    liquidityUsd: 500_000,
    volume24hUsd: 400_000,
    securityScore: 80,
    liquidityScore: 75,
    ...overrides,
  };
}

function providerFor(regime: Regime, opts: { fail?: boolean } = {}): OhlcvProvider {
  return {
    name: 'synthetic',
    async fetchCandles(_pair: string, tf: Timeframe, limit: number) {
      if (opts.fail) throw new Error('provider down');
      const nowSec = Math.floor(Date.now() / 1000);
      const count = regime === 'thin' ? 10 : Math.min(limit, COUNTS[tf] ?? 220);
      return { provider: 'synthetic', timeframe: tf, candles: series(regime, tf, count, nowSec) };
    },
  };
}

const TIMEFRAMES: Timeframe[] = ['4h', '1h', '15m'];

async function analyze(regime: Regime, opts: { fail?: boolean; target?: Partial<ChartTarget> } = {}) {
  const db = makeDb();
  const service = createChartService({ db, logger: quietLogger, provider: providerFor(regime, { fail: opts.fail }) });
  return service.analyze(target(opts.target), { timeframes: TIMEFRAMES });
}

const ema = (a: Analyzed, name: string) => a.indicators.find((i) => i.name === name)?.value ?? null;
type Analyzed = Awaited<ReturnType<typeof analyze>>;

const rows: { regime: string; score: number | null; classification: string; bias: string; note: string }[] = [];
function record(regime: string, a: Analyzed): void {
  rows.push({
    regime,
    score: a.score,
    classification: a.classification,
    bias: `${a.multiTimeframe.primaryBias}/${a.multiTimeframe.secondaryBias} agree ${a.multiTimeframe.agreement}`,
    note: a.marketData?.summary ?? '',
  });
}

describe('chart engine by market regime', () => {
  it('reads a steady uptrend as bullish with a coherent EMA stack', async () => {
    const a = await analyze('bull');
    record('bull', a);
    const e9 = ema(a, 'EMA9');
    const e20 = ema(a, 'EMA20');
    const e50 = ema(a, 'EMA50');
    expect(e9).not.toBeNull();
    expect(e9!).toBeGreaterThan(e20!);
    expect(e20!).toBeGreaterThan(e50!);
    expect(a.multiTimeframe.primaryBias).toBe('bullish');
    expect(a.score!).toBeGreaterThanOrEqual(55);
    expect(a.marketData?.live).toBe(true);
    // The rendered-chart cross-check must agree with the numbers it was drawn from: comparing the
    // 120-bar drawing against the whole 220-bar series used to report a fake disagreement and
    // downgrade every such analysis to CONFLICT.
    expect(a.visual?.disagreements, JSON.stringify(a.visual?.disagreements)).toEqual([]);
    expect(a.classification).toBe('STRONG_BUY_CANDIDATE');
  });

  it('reads a steady downtrend as bearish and refuses a buy', async () => {
    const a = await analyze('bear');
    record('bear', a);
    const e9 = ema(a, 'EMA9');
    const e20 = ema(a, 'EMA20');
    const e50 = ema(a, 'EMA50');
    expect(e9!).toBeLessThan(e20!);
    expect(e20!).toBeLessThan(e50!);
    expect(a.multiTimeframe.primaryBias).toBe('bearish');
    expect(a.score!).toBeLessThanOrEqual(45);
    expect(['REJECT', 'WATCH']).toContain(a.classification);
  });

  it('keeps a sideways market near neutral instead of inventing a trend', async () => {
    const a = await analyze('sideways');
    record('sideways', a);
    expect(a.score!).toBeGreaterThan(35);
    expect(a.score!).toBeLessThan(65);
    expect(a.classification).not.toBe('STRONG_BUY_CANDIDATE');
  });

  it('sees a breakout on expanding volume and does not flag it as volume-less', async () => {
    const a = await analyze('breakout');
    record('breakout', a);
    expect(a.manipulation.flags).not.toContain('breakout_without_volume');
    expect(a.visual?.disagreements, JSON.stringify(a.visual?.disagreements)).toEqual([]);
    expect(a.volume?.relativeVolume ?? 0).toBeGreaterThan(1.5);
    expect(a.multiTimeframe.primaryBias).toBe('bullish');
  });

  it('sees a breakdown as bearish, not as a dip to buy', async () => {
    const a = await analyze('breakdown');
    record('breakdown', a);
    expect(a.multiTimeframe.primaryBias).toBe('bearish');
    expect(a.score!).toBeLessThan(50);
  });

  it('marks an isolated volume spike without calling it a trend', async () => {
    const a = await analyze('volume-spike');
    record('volume-spike', a);
    expect(a.volume?.spike).toBe(true);
    expect(a.multiTimeframe.primaryBias).toBe('neutral');
    expect(a.classification).not.toBe('STRONG_BUY_CANDIDATE');
  });

  it('flags a thin pool even when the price chart looks healthy', async () => {
    const a = await analyze('bull', { target: { liquidityUsd: 2_500, volume24hUsd: 4_000 } });
    record('low-liquidity', a);
    expect(a.manipulation.flags).toContain('low_liquidity');
    expect(a.manipulation.flags).toContain('low_volume');
    expect(a.manipulation.verdict).toBe('warning');
    expect(a.classification).not.toBe('STRONG_BUY_CANDIDATE');
  });

  it('refuses to score a token with insufficient candle history', async () => {
    const a = await analyze('thin');
    record('thin-history', a);
    expect(a.dataQuality.some((q) => !q.usable)).toBe(true);
    expect(a.classification).toBe('REJECT');
    expect(a.setup).toBeNull();
  });

  it('labels a provider outage as stored data, never as live', async () => {
    const a = await analyze('bull', { fail: true });
    record('provider-down', a);
    expect(a.marketData?.live).toBe(false);
    expect(a.marketData?.storedTimeframes.length).toBe(TIMEFRAMES.length);
    expect(a.marketData?.summary).toContain('stored');
    expect(a.dataQuality.every((q) => q.source?.endsWith(':stored'))).toBe(true);
    expect(a.classification).toBe('REJECT');
  });

  it('records the provider failure per timeframe so no surface can read a fallback as live', async () => {
    const a = await analyze('bull', { fail: true });
    const notes = a.dataQuality.flatMap((q) => q.notes);
    expect(notes.filter((n) => n.includes('Live OHLCV fetch failed'))).toHaveLength(TIMEFRAMES.length);
    expect(notes.some((n) => n.startsWith('Read from stored candles without a live fetch'))).toBe(false);
  });

  it('prints the regime table', () => {
    // Kept as a test so the table is regenerated with the suite; the report quotes this run.
    console.table(rows);
    expect(rows).toHaveLength(9);
  });
});
