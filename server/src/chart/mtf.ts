import { at, computeIndicators, last, lastEmaStack, type IndicatorSet } from './indicators.js';
import { analyzeStructure, STRUCTURE_WARMUP } from './structure.js';
import type { Bias, Candle, MultiTimeframeReport, Timeframe, TimeframeView } from './types.js';

/**
 * Multi-timeframe analysis.
 *
 * 4H sets direction, 1H confirms, 15M sets the setup, 5M times the entry, 1M refines execution.
 * When the timeframes disagree the report says CONFLICT — it never averages a disagreement into a
 * weak bullish number.
 */

export interface TimeframeFrame {
  timeframe: Timeframe;
  candles: Candle[];
  indicators: IndicatorSet;
}

const WEIGHTS: Partial<Record<Timeframe, number>> = { '4h': 4, '1h': 3, '15m': 2, '5m': 1.2, '1m': 0.6, '1d': 3 };

export function viewFrame(frame: TimeframeFrame): TimeframeView {
  const { timeframe, candles, indicators } = frame;
  const structure = candles.length >= STRUCTURE_WARMUP ? analyzeStructure(candles, timeframe) : null;
  const price = candles[candles.length - 1]?.close ?? null;

  const { fast, mid, slow, long } = lastEmaStack(indicators);
  const emaAlignment: TimeframeView['emaAlignment'] =
    fast !== null && mid !== null && slow !== null
      ? fast > mid && mid > slow && (long === null || slow > long)
        ? 'bullish'
        : fast < mid && mid < slow && (long === null || slow < long)
          ? 'bearish'
          : 'mixed'
      : 'mixed';

  const rsiValue = last(indicators.rsi);
  const hist = last(indicators.macd.histogram);
  const superDir = last(indicators.supertrend.direction);
  const relVol = last(indicators.relativeVolume);

  let bullish = 0;
  let bearish = 0;
  const notes: string[] = [];
  if (structure) {
    if (structure.trend === 'uptrend') bullish += 2;
    if (structure.trend === 'downtrend') bearish += 2;
    if (structure.bos) structure.bos.bias === 'bullish' ? (bullish += 1) : (bearish += 1);
    if (structure.choch) structure.choch.bias === 'bullish' ? (bullish += 1) : (bearish += 1);
    notes.push(`Structure: ${structure.trend}${structure.bos ? ', BOS' : ''}${structure.choch ? ', CHoCH' : ''}.`);
  }
  if (emaAlignment === 'bullish') bullish += 2;
  if (emaAlignment === 'bearish') bearish += 2;
  if (price !== null && mid !== null) price > mid ? (bullish += 1) : (bearish += 1);
  if (hist !== null) hist > 0 ? (bullish += 1) : (bearish += 1);
  if (superDir !== null) superDir === 1 ? (bullish += 1) : (bearish += 1);
  if (rsiValue !== null) {
    if (rsiValue >= 70) notes.push(`RSI ${rsiValue.toFixed(1)} is overbought; chasing here is poor reward/risk.`);
    else if (rsiValue <= 30) notes.push(`RSI ${rsiValue.toFixed(1)} is oversold.`);
  }

  const bias: Bias = bullish > bearish + 1 ? 'bullish' : bearish > bullish + 1 ? 'bearish' : 'neutral';
  const trend: TimeframeView['trend'] = bias === 'bullish' ? 'uptrend' : bias === 'bearish' ? 'downtrend' : 'range';
  return {
    timeframe,
    trend,
    bias,
    structure,
    rsi: rsiValue,
    macdHistogram: hist,
    emaAlignment,
    volumeConfirmation: relVol !== null && relVol >= 1.2 && bias !== 'neutral',
    notes,
  };
}

export function analyzeMultiTimeframe(frames: TimeframeFrame[]): MultiTimeframeReport {
  const views = frames.map(viewFrame);
  let score = 0;
  let totalWeight = 0;
  for (const view of views) {
    const w = WEIGHTS[view.timeframe] ?? 1;
    totalWeight += w;
    if (view.bias === 'bullish') score += w;
    if (view.bias === 'bearish') score -= w;
  }
  const agreement = totalWeight === 0 ? 0 : Math.round((score / totalWeight) * 100);

  const byTf = new Map(views.map((v) => [v.timeframe, v]));
  const primary = byTf.get('4h') ?? byTf.get('1d') ?? null;
  const secondary = byTf.get('1h') ?? byTf.get('15m') ?? null;
  const primaryBias = primary?.bias ?? 'neutral';
  const secondaryBias = secondary?.bias ?? 'neutral';

  const higher = [byTf.get('1d'), byTf.get('4h')].filter((v): v is TimeframeView => Boolean(v));
  const lower = [byTf.get('15m'), byTf.get('5m'), byTf.get('1m')].filter((v): v is TimeframeView => Boolean(v));
  const higherBias = combine(higher);
  const lowerBias = combine(lower);
  const conflict = higher.length > 0 && lower.length > 0 && higherBias !== 'neutral' && lowerBias !== 'neutral' && higherBias !== lowerBias;

  const notes: string[] = [];
  if (conflict) notes.push(`Higher timeframes are ${higherBias} while lower timeframes are ${lowerBias}; a long against 4H direction needs a separately validated strategy, so this reports CONFLICT.`);
  if (views.some((v) => v.bias === 'neutral')) notes.push('One or more timeframes is neutral; the weighted agreement reflects that.');
  if (!conflict && views.length > 0) notes.push(`Weighted timeframe agreement ${agreement}% (${views.map((v) => `${v.timeframe}:${v.bias}`).join(', ')}).`);

  return { agreement, primaryBias, secondaryBias, conflict, views, notes };
}

function combine(views: TimeframeView[]): Bias {
  let b = 0;
  for (const v of views) {
    if (v.bias === 'bullish') b += 1;
    if (v.bias === 'bearish') b -= 1;
  }
  if (views.length === 0) return 'neutral';
  const share = Math.abs(b) / views.length;
  if (b > 0 && share >= 0.6) return 'bullish';
  if (b < 0 && share >= 0.6) return 'bearish';
  return 'neutral';
}

/** Convenience for callers that only have candle arrays. */
export function buildFrames(series: Partial<Record<Timeframe, Candle[]>>): TimeframeFrame[] {
  const out: TimeframeFrame[] = [];
  for (const [tf, candles] of Object.entries(series) as [Timeframe, Candle[]][]) {
    if (!candles || candles.length < 15) continue;
    out.push({ timeframe: tf, candles, indicators: computeIndicators(candles) });
  }
  return out;
}

export { at };
