import { at, computeIndicators, emaStackAt } from './indicators.js';
import { analyzeStructure } from './structure.js';
import { manipulationCheck } from './volume.js';
import type { Candle, Timeframe } from './types.js';

/**
 * Walk-forward comparison of the baseline momentum strategy against the same strategy with Chart
 * Intelligence confirmation.
 *
 * Rules that keep the result honest:
 * - Signals are evaluated on a completed candle `i`; the entry fills at the *next* bar's open, so no
 *   decision can use a price it could not have seen.
 * - Exits are checked bar by bar after entry. When a bar touches both stop and target, the stop wins
 *   (the pessimistic assumption).
 * - Costs are charged explicitly: round-trip fee plus slippage on entry and exit.
 * - Metrics are reported as measured. The study never asserts that a strategy is profitable.
 */

export interface StudyCosts {
  feePct: number;
  slippagePct: number;
}

export interface StudyParams {
  /** Bars of history required before the first signal. */
  warmup: number;
  /** Maximum bars to hold a position before exiting at the close. */
  maxHold: number;
  /** Stop distance in ATR multiples. */
  stopAtr: number;
  /** Target distance as a multiple of the risk (reward/risk). */
  rewardRisk: number;
}

export const DEFAULT_STUDY: StudyParams = { warmup: 60, maxHold: 24, stopAtr: 1.5, rewardRisk: 2 };
export const DEFAULT_COSTS: StudyCosts = { feePct: 0.5, slippagePct: 0.3 };

/** Market condition at the entry bar, so performance can be split by regime. */
export type MarketCondition = 'trend-up' | 'trend-down' | 'range' | 'mixed' | 'unknown';

export interface Trade {
  /** Condition at the entry bar. Absent on trades recorded before this split existed. */
  condition?: MarketCondition;
  entryIndex: number;
  exitIndex: number;
  entryPrice: number;
  exitPrice: number;
  outcome: 'win' | 'loss' | 'timeout';
  grossPct: number;
  netPct: number;
  holdBars: number;
  stoppedInFirstThree: boolean;
}

export interface StrategyMetrics {
  opportunities: number;
  trades: number;
  winRate: number | null;
  profitFactor: number | null;
  netPnlPct: number;
  maxDrawdownPct: number;
  avgRewardRisk: number | null;
  avgHoldBars: number | null;
  falseBreakoutRate: number | null;
  signalFrequency: number;
}

export interface ConditionMetrics {
  condition: MarketCondition;
  trades: number;
  winRate: number | null;
  profitFactor: number | null;
  netPnlPct: number;
  maxDrawdownPct: number;
  falseBreakoutRate: number | null;
}

export interface StudyResult {
  timeframe: Timeframe;
  bars: number;
  periodStart: string;
  periodEnd: string;
  costs: StudyCosts;
  baseline: StrategyMetrics;
  chartFiltered: StrategyMetrics;
  notes: string[];
  trades: { baseline: Trade[]; chartFiltered: Trade[] };
  /** Same trades, grouped by the market condition at entry. */
  byCondition: { baseline: ConditionMetrics[]; chartFiltered: ConditionMetrics[] };
}

interface Entry {
  index: number;
  price: number;
  stop: number;
  target: number;
}

/** Baseline entry: EMA9 above EMA20, RSI in a momentum band, MACD histogram positive. */
function baselineSignal(i: number, s: ReturnType<typeof computeIndicators>): boolean {
  const { fast: e9, mid: e20 } = emaStackAt(s, i);
  const rsi = at(s.rsi, i);
  const hist = at(s.macd.histogram, i);
  if (e9 === null || e20 === null || rsi === null || hist === null) return false;
  return e9 > e20 && rsi >= 50 && rsi <= 72 && hist > 0;
}

/** Chart Intelligence confirmation added to the same baseline entry. */
function chartConfirms(candles: Candle[], i: number, s: ReturnType<typeof computeIndicators>): boolean {
  const e50 = at(s.ema50, i);
  const e50prev = at(s.ema50, i - 5);
  const superDir = at(s.supertrend.direction, i);
  const relVol = at(s.relativeVolume, i);
  const adxValue = at(s.adx.adx, i);
  const plusDi = at(s.adx.plusDi, i);
  const minusDi = at(s.adx.minusDi, i);
  if (e50 === null || e50prev === null || superDir === null) return false;
  if (!(e50 > e50prev)) return false; // higher-timeframe style filter: EMA50 must be rising
  if (superDir !== 1) return false;
  if (adxValue !== null && plusDi !== null && minusDi !== null && adxValue < 18) return false;
  if (relVol !== null && relVol < 0.8) return false;

  // Market structure must not show a fresh bearish CHoCH on the last closed bars.
  const window = candles.slice(0, i + 1).slice(-80);
  const structure = analyzeStructure(window, '1h');
  if (structure.choch?.bias === 'bearish') return false;
  return true;
}

function simulate(candles: Candle[], entries: Entry[], params: StudyParams, costs: StudyCosts): Trade[] {
  const costPct = costs.feePct + costs.slippagePct * 2;
  const trades: Trade[] = [];
  let busyUntil = -1;
  for (const entry of entries) {
    if (entry.index <= busyUntil) continue;
    const entryPrice = entry.price * (1 + costs.slippagePct / 100);
    let exited = false;
    let stoppedInFirstThree = false;
    for (let j = entry.index; j < Math.min(candles.length, entry.index + params.maxHold); j += 1) {
      const bar = candles[j]!;
      if (bar.low <= entry.stop) {
        const exitPrice = entry.stop * (1 - costs.slippagePct / 100);
        const gross = ((exitPrice - entryPrice) / entryPrice) * 100;
        trades.push({ entryIndex: entry.index, exitIndex: j, entryPrice, exitPrice, outcome: 'loss', grossPct: round2(gross), netPct: round2(gross - costPct), holdBars: j - entry.index + 1, stoppedInFirstThree: j - entry.index < 3 });
        busyUntil = j;
        exited = true;
        break;
      }
      if (bar.high >= entry.target) {
        const exitPrice = entry.target * (1 - costs.slippagePct / 100);
        const gross = ((exitPrice - entryPrice) / entryPrice) * 100;
        trades.push({ entryIndex: entry.index, exitIndex: j, entryPrice, exitPrice, outcome: 'win', grossPct: round2(gross), netPct: round2(gross - costPct), holdBars: j - entry.index + 1, stoppedInFirstThree });
        busyUntil = j;
        exited = true;
        break;
      }
    }
    if (!exited) {
      const lastIndex = Math.min(candles.length - 1, entry.index + params.maxHold - 1);
      const exitPrice = candles[lastIndex]!.close * (1 - costs.slippagePct / 100);
      const gross = ((exitPrice - entryPrice) / entryPrice) * 100;
      trades.push({ entryIndex: entry.index, exitIndex: lastIndex, entryPrice, exitPrice, outcome: 'timeout', grossPct: round2(gross), netPct: round2(gross - costPct), holdBars: lastIndex - entry.index + 1, stoppedInFirstThree });
      busyUntil = lastIndex;
    }
  }
  return trades;
}

function metrics(trades: Trade[], opportunities: number, bars: number): StrategyMetrics {
  const wins = trades.filter((t) => t.netPct > 0);
  const losses = trades.filter((t) => t.netPct <= 0);
  const grossWin = wins.reduce((a, t) => a + t.netPct, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.netPct, 0));
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of trades) {
    equity += t.netPct;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
  }
  const avgWin = wins.length ? grossWin / wins.length : null;
  const avgLoss = losses.length ? grossLoss / losses.length : null;

  return {
    opportunities,
    trades: trades.length,
    winRate: trades.length ? round2((wins.length / trades.length) * 100) : null,
    // Without a losing trade the ratio is undefined, not infinite.
    profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : null,
    netPnlPct: round2(equity),
    maxDrawdownPct: round2(maxDd),
    avgRewardRisk: avgWin !== null && avgLoss !== null && avgLoss > 0 ? round2(avgWin / avgLoss) : null,
    avgHoldBars: trades.length ? round2(trades.reduce((a, t) => a + t.holdBars, 0) / trades.length) : null,
    falseBreakoutRate: trades.length ? round2((trades.filter((t) => t.stoppedInFirstThree).length / trades.length) * 100) : null,
    signalFrequency: bars > 0 ? round2((trades.length / bars) * 100) : 0,
  };
}

const CONDITIONS: MarketCondition[] = ['trend-up', 'trend-down', 'range', 'mixed', 'unknown'];

/** Trend strength and EMA side at bar `i`, the same readings the engine uses for bias. */
function conditionAt(s: ReturnType<typeof computeIndicators>, i: number): MarketCondition {
  const strength = at(s.adx.adx, i);
  const fast = at(s.ema9, i);
  const slow = at(s.ema50, i);
  if (strength === null || fast === null || slow === null) return 'unknown';
  if (strength < 20) return 'range';
  if (strength >= 25) return fast >= slow ? 'trend-up' : 'trend-down';
  return 'mixed';
}

function tagConditions(trades: Trade[], s: ReturnType<typeof computeIndicators>): Trade[] {
  for (const t of trades) t.condition = conditionAt(s, t.entryIndex);
  return trades;
}

function byCondition(trades: Trade[], bars: number): ConditionMetrics[] {
  return CONDITIONS.map((condition) => {
    const group = trades.filter((t) => t.condition === condition);
    const m = metrics(group, group.length, bars);
    return {
      condition,
      trades: m.trades,
      winRate: m.winRate,
      profitFactor: m.profitFactor,
      netPnlPct: m.netPnlPct,
      maxDrawdownPct: m.maxDrawdownPct,
      falseBreakoutRate: m.falseBreakoutRate,
    };
  }).filter((c) => c.trades > 0);
}

export function runStudy(candles: Candle[], tf: Timeframe, params: StudyParams = DEFAULT_STUDY, costs: StudyCosts = DEFAULT_COSTS): StudyResult {
  const notes: string[] = [];
  const s = computeIndicators(candles);
  const baselineEntries: Entry[] = [];
  const chartEntries: Entry[] = [];

  if (candles.length <= params.warmup + 2) {
    notes.push(`Only ${candles.length} completed candles; the study needs at least ${params.warmup + 3}. No trades were simulated.`);
    const empty = metrics([], 0, candles.length);
    return {
      timeframe: tf,
      bars: candles.length,
      periodStart: candles.length ? new Date(candles[0]!.time * 1000).toISOString() : '',
      periodEnd: candles.length ? new Date(candles[candles.length - 1]!.time * 1000).toISOString() : '',
      costs,
      baseline: empty,
      chartFiltered: empty,
      notes,
      trades: { baseline: [], chartFiltered: [] },
      byCondition: { baseline: [], chartFiltered: [] },
    };
  }

  for (let i = params.warmup; i < candles.length - 1; i += 1) {
    if (!baselineSignal(i, s)) continue;
    const atrValue = at(s.atr, i);
    if (atrValue === null || atrValue <= 0) continue;
    const nextOpen = candles[i + 1]!.open;
    if (!(nextOpen > 0)) continue;
    const stop = nextOpen - params.stopAtr * atrValue;
    if (!(stop > 0)) continue;
    const target = nextOpen + params.stopAtr * atrValue * params.rewardRisk;
    const entry: Entry = { index: i + 1, price: nextOpen, stop, target };
    baselineEntries.push(entry);
    if (chartConfirms(candles, i, s)) chartEntries.push(entry);
  }

  const baselineTrades = tagConditions(simulate(candles, baselineEntries, params, costs), s);
  const chartTrades = tagConditions(simulate(candles, chartEntries, params, costs), s);

  const manipulation = manipulationCheck({ candles, tf, liquidityUsd: null, volume24hUsd: null });
  if (manipulation.verdict === 'warning') notes.push(`Manipulation warnings on this history: ${manipulation.flags.join(', ')}.`);
  notes.push('Entries fill at the next bar open; a bar touching both stop and target counts as a loss; fees and slippage are charged both ways.');
  notes.push('In-sample research only: these numbers are not out-of-sample evidence and do not establish profitability.');
  notes.push('Chart filter: EMA50 rising, supertrend bullish, ADX ≥ 18, relative volume ≥ 0.8, no fresh bearish CHoCH.');

  return {
    timeframe: tf,
    bars: candles.length,
    periodStart: new Date(candles[0]!.time * 1000).toISOString(),
    periodEnd: new Date(candles[candles.length - 1]!.time * 1000).toISOString(),
    costs,
    baseline: metrics(baselineTrades, baselineEntries.length, candles.length),
    chartFiltered: metrics(chartTrades, chartEntries.length, candles.length),
    notes,
    trades: { baseline: baselineTrades, chartFiltered: chartTrades },
    byCondition: { baseline: byCondition(baselineTrades, candles.length), chartFiltered: byCondition(chartTrades, candles.length) },
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
