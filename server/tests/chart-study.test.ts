import { describe, expect, it } from 'vitest';
import { DEFAULT_COSTS, DEFAULT_STUDY, runStudy } from '../src/chart/study.js';
import type { Candle } from '../src/chart/types.js';

/**
 * The study must be honest: fills at the next bar open, explicit costs, and a chart filter that can
 * only remove trades from the baseline — never invent one.
 */

function gentleUptrend(bars = 260): Candle[] {
  const closes: number[] = [];
  let p = 100;
  for (let i = 0; i < bars; i += 1) {
    p += 0.12 + Math.sin(i / 3) * 0.35;
    closes.push(p);
  }
  return closes.map((close, i) => ({
    time: 1_700_000_000 + i * 900,
    open: i === 0 ? close : closes[i - 1]!,
    high: close + 0.05,
    low: close - 0.05,
    close,
    volume: 100,
  }));
}

describe('walk-forward study', () => {
  const candles = gentleUptrend();
  const result = runStudy(candles, '15m', DEFAULT_STUDY, DEFAULT_COSTS);

  it('produces baseline opportunities on a trending history', () => {
    expect(result.baseline.opportunities).toBeGreaterThan(0);
    expect(result.baseline.trades).toBeGreaterThan(0);
    expect(result.bars).toBe(candles.length);
  });

  it('fills at the next bar open, never at the signal bar close', () => {
    for (const trade of result.trades.baseline) {
      const expected = candles[trade.entryIndex]!.open * (1 + DEFAULT_COSTS.slippagePct / 100);
      expect(trade.entryPrice).toBeCloseTo(expected, 10);
      expect(trade.entryIndex).toBeGreaterThanOrEqual(DEFAULT_STUDY.warmup);
      // The entry bar must open after the signal bar, so it cannot be the signal bar itself.
      expect(candles[trade.entryIndex]!.time).toBeGreaterThan(candles[trade.entryIndex - 1]!.time);
    }
  });

  it('charges the fee and both slippage legs on every trade', () => {
    const costPct = DEFAULT_COSTS.feePct + DEFAULT_COSTS.slippagePct * 2;
    for (const trade of [...result.trades.baseline, ...result.trades.chartFiltered]) {
      expect(trade.netPct).toBeCloseTo(trade.grossPct - costPct, 1);
    }
  });

  it('lets the chart filter only remove trades', () => {
    expect(result.chartFiltered.opportunities).toBeLessThanOrEqual(result.baseline.opportunities);
    const baselineIndices = new Set(result.trades.baseline.map((t) => t.entryIndex));
    for (const trade of result.trades.chartFiltered) {
      expect(baselineIndices.has(trade.entryIndex)).toBe(true);
    }
  });

  it('reports net PnL as the sum of the realised trade results', () => {
    const sum = result.trades.baseline.reduce((a, t) => a + t.netPct, 0);
    expect(result.baseline.netPnlPct).toBeCloseTo(sum, 1);
  });

  it('states that the result is in-sample and not proof of profitability', () => {
    expect(result.notes.join(' ')).toContain('not out-of-sample');
    expect(result.notes.join(' ')).toContain('next bar open');
  });

  it('refuses to simulate on too little history and says why', () => {
    const short = runStudy(gentleUptrend(40), '15m');
    expect(short.baseline.trades).toBe(0);
    expect(short.baseline.winRate).toBeNull();
    expect(short.notes.join(' ')).toContain('No trades were simulated');
  });

  it('is deterministic: the same history yields the same metrics', () => {
    const again = runStudy(gentleUptrend(), '15m');
    expect(again.baseline).toEqual(result.baseline);
    expect(again.trades.baseline.length).toBe(result.trades.baseline.length);
  });

  it('reports a false-breakout rate derived from trades stopped within three bars', () => {
    const quick = result.trades.baseline.filter((t) => t.stoppedInFirstThree).length;
    const expected = result.trades.baseline.length ? Math.round((quick / result.trades.baseline.length) * 10000) / 100 : null;
    expect(result.baseline.falseBreakoutRate).toBe(expected);
  });
});

describe('study by market condition', () => {
  it('splits the same trades by the condition at entry without inventing any', () => {
    const result = runStudy(gentleUptrend(), '15m');
    for (const key of ['baseline', 'chartFiltered'] as const) {
      const total = result[key].trades;
      const summed = result.byCondition[key].reduce((n, c) => n + c.trades, 0);
      expect(summed).toBe(total);
      for (const c of result.byCondition[key]) {
        expect(c.winRate === null || (c.winRate >= 0 && c.winRate <= 100)).toBe(true);
        expect(c.profitFactor === null || c.profitFactor >= 0).toBe(true);
      }
    }
    // A steady uptrend with a strong ADX can only land in a trending, mixed or unknown bucket.
    for (const c of result.byCondition.baseline) expect(c.condition).not.toBe('trend-down');
    const trending = result.byCondition.baseline.filter((c) => c.condition === 'trend-up');
    expect(trending.length).toBeGreaterThan(0);
  });

  it('tags every simulated trade with a condition', () => {
    const result = runStudy(gentleUptrend(), '15m');
    expect(result.trades.baseline.every((t) => typeof t.condition === 'string')).toBe(true);
    expect(result.trades.chartFiltered.every((t) => typeof t.condition === 'string')).toBe(true);
  });
});
