import { TIMEFRAME_META } from './timeframes.js';
import { at, EMA_STACK_WARMUP, last, lastEmaStack, type IndicatorSet } from './indicators.js';
import { nearestZones } from './structure.js';
import { formatPrice } from './candles.js';
import type { CandlestickSummary } from './patterns.js';
import type {
  ChartSetup,
  DataQuality,
  IndicatorReading,
  ManipulationCheck,
  MultiTimeframeReport,
  ScoreDimension,
  SignalClassification,
  Timeframe,
  VolumeIntelligence,
  Zone,
} from './types.js';

/**
 * Unified chart scoring.
 *
 * Correlated inputs are collapsed before they are weighted: the three EMAs, the supertrend and the
 * ADX vote once inside "Trend"; RSI, MACD and Stochastic RSI vote once inside "Momentum". A reading
 * that is missing (insufficient warm-up) scores null and renormalises the total instead of being
 * treated as bearish.
 */

export interface ScoreInputs {
  primaryTf: Timeframe;
  indicators: IndicatorSet;
  mtf: MultiTimeframeReport;
  volume: VolumeIntelligence | null;
  candles: CandlestickSummary;
  zones: Zone[];
  manipulation: ManipulationCheck;
  dataQuality: DataQuality[];
  price: number;
  /** From the existing engine: token security 0..100, or null when unavailable. */
  securityScore: number | null;
  /** From the existing engine: liquidity quality 0..100, or null. */
  liquidityScore: number | null;
}

export const WEIGHTS = {
  trend: 18,
  structure: 15,
  momentum: 14,
  volume: 12,
  volatility: 5,
  candle: 8,
  levels: 12,
  mtf: 16,
  security: 10,
  liquidity: 8,
} as const;

export function scoreChart(input: ScoreInputs): { dimensions: ScoreDimension[]; score: number | null } {
  const { indicators, mtf, volume, candles, zones, price } = input;
  const dims: ScoreDimension[] = [];

  // --- Trend (EMA stack + supertrend + ADX vote once) ---
  const { fast: e9, mid: e20, slow: e50, long: e200 } = lastEmaStack(indicators);
  const superDir = last(indicators.supertrend.direction);
  const adxValue = last(indicators.adx.adx);
  const plusDi = last(indicators.adx.plusDi);
  const minusDi = last(indicators.adx.minusDi);
  let trendScore: number | null = null;
  if (e9 !== null && e20 !== null) {
    let votes = 0;
    votes += e9 > e20 ? 1 : -1;
    if (e50 !== null) votes += e20 > e50 ? 1 : -1;
    if (e200 !== null) votes += e50 !== null && e50 > e200 ? 1 : -1;
    if (superDir !== null) votes += superDir === 1 ? 1 : -1;
    if (plusDi !== null && minusDi !== null) votes += plusDi > minusDi ? 1 : -1;
    const normalised = votes / (e200 !== null ? 5 : e50 !== null ? 4 : 3);
    // ADX scales conviction: below 20 the trend is weak and the score is pulled toward neutral.
    const conviction = adxValue === null ? 0.7 : Math.min(1, Math.max(0.35, adxValue / 35));
    trendScore = clamp(50 + normalised * 50 * conviction);
    dims.push({
      name: 'trend',
      score: trendScore,
      weight: WEIGHTS.trend,
      detail: `EMA9 ${fmt(e9)} vs EMA20 ${fmt(e20)} vs EMA50 ${fmt(e50 ?? NaN)}, supertrend ${superDir === 1 ? 'bullish' : superDir === -1 ? 'bearish' : 'n/a'}, ADX ${adxValue === null ? 'n/a' : adxValue.toFixed(1)} (+DI ${plusDi?.toFixed(1) ?? 'n/a'} / -DI ${minusDi?.toFixed(1) ?? 'n/a'}).`,
    });
  } else {
    dims.push({ name: 'trend', score: null, weight: WEIGHTS.trend, detail: `Insufficient candles for the EMA stack (needs ${EMA_STACK_WARMUP}+ completed bars).` });
  }

  // --- Structure ---
  const primaryView = mtf.views.find((v) => v.timeframe === input.primaryTf) ?? mtf.views[0] ?? null;
  const structure = primaryView?.structure ?? null;
  let structureScore: number | null = null;
  if (structure) {
    let s = 50;
    if (structure.trend === 'uptrend') s += 20;
    if (structure.trend === 'downtrend') s -= 20;
    if (structure.bos) s += structure.bos.bias === 'bullish' ? 12 : -12;
    if (structure.choch) s += structure.choch.bias === 'bullish' ? 15 : -15;
    if (structure.liquiditySweep) s += structure.liquiditySweep.bias === 'bullish' ? 6 : -6;
    structureScore = clamp(s);
    dims.push({ name: 'structure', score: structureScore, weight: WEIGHTS.structure, detail: `${structure.trend}, strength ${structure.trendStrength}/100, sequence ${structure.sequence.slice(-4).join(' ') || 'n/a'}.` });
  } else {
    dims.push({ name: 'structure', score: null, weight: WEIGHTS.structure, detail: 'No confirmed swing structure on the primary timeframe.' });
  }

  // --- Momentum (RSI + MACD + StochRSI as one vote) ---
  const rsiValue = last(indicators.rsi);
  const hist = last(indicators.macd.histogram);
  const stochK = last(indicators.stochRsi.k);
  let momentumScore: number | null = null;
  if (rsiValue !== null) {
    let s = 50 + (rsiValue - 50) * 0.9;
    if (hist !== null) s += hist > 0 ? 8 : -8;
    if (stochK !== null) s += stochK > 80 ? -6 : stochK < 20 ? 6 : 0;
    // Overbought above 78 and oversold below 22 are treated as poor *entry* quality, not strength.
    if (rsiValue > 78) s -= 10;
    if (rsiValue < 22) s -= 5;
    momentumScore = clamp(s);
    dims.push({ name: 'momentum', score: momentumScore, weight: WEIGHTS.momentum, detail: `RSI ${rsiValue.toFixed(1)}, MACD hist ${hist === null ? 'n/a' : hist.toExponential(2)}, StochRSI %K ${stochK === null ? 'n/a' : stochK.toFixed(1)}.` });
  } else {
    dims.push({ name: 'momentum', score: null, weight: WEIGHTS.momentum, detail: 'RSI needs 15 completed candles.' });
  }

  // --- Volume ---
  let volumeScore: number | null = null;
  if (volume) {
    let s = 50;
    if (volume.obvDirection === 'rising') s += 15;
    if (volume.obvDirection === 'falling') s -= 15;
    if (volume.priceVsVwapPct !== null) s += volume.priceVsVwapPct > 0 ? 10 : -10;
    if (volume.relativeVolume !== null && volume.relativeVolume > 1.2) s += 10;
    if (volume.breakoutVolumeConfirmed === false) s -= 15;
    if (volume.breakoutVolumeConfirmed === true) s += 12;
    if (volume.divergence === 'bearish') s -= 12;
    if (volume.divergence === 'bullish') s += 12;
    volumeScore = clamp(s);
    dims.push({ name: 'volume', score: volumeScore, weight: WEIGHTS.volume, detail: `RelVol ${volume.relativeVolume ?? 'n/a'}, OBV ${volume.obvDirection}, VWAP ${volume.priceVsVwapPct === null ? 'n/a' : `${volume.priceVsVwapPct}%`}, breakout volume ${volume.breakoutVolumeConfirmed === null ? 'n/a' : volume.breakoutVolumeConfirmed ? 'confirmed' : 'missing'}.` });
  } else {
    dims.push({ name: 'volume', score: null, weight: WEIGHTS.volume, detail: 'Needs 21 completed candles for relative volume.' });
  }

  // --- Volatility regime (not directional: rewards a tradable but not explosive range) ---
  const atrValue = last(indicators.atr);
  const bbWidth = last(indicators.bollinger.width);
  let volatilityScore: number | null = null;
  if (atrValue !== null && price > 0) {
    const atrPct = (atrValue / price) * 100;
    // 0.5%-6% per bar is a tradable regime for a DEX token; outside it stops are noise or ruination.
    volatilityScore = atrPct < 0.5 ? 45 : atrPct > 12 ? 15 : atrPct > 6 ? 35 : 75;
    dims.push({ name: 'volatility', score: volatilityScore, weight: WEIGHTS.volatility, detail: `ATR ${atrPct.toFixed(2)}% of price, Bollinger width ${bbWidth === null ? 'n/a' : `${bbWidth.toFixed(1)}%`}.` });
  } else {
    dims.push({ name: 'volatility', score: null, weight: WEIGHTS.volatility, detail: 'ATR needs 15 completed candles.' });
  }

  // --- Candlestick confirmation ---
  let candleScore: number | null = candles.hits.length === 0 ? 45 : clamp(50 + candles.net * 22);
  if (candles.averageBodyRatio > 3) candleScore = clamp((candleScore ?? 50) - 8);
  dims.push({
    name: 'candlestick',
    score: candleScore,
    weight: WEIGHTS.candle,
    detail: candles.hits.length ? candles.hits.map((h) => `${h.name} (${h.bias}, ${h.confidence})`).join('; ') : 'No candlestick pattern on the last three bars.',
  });

  // --- Support/resistance geometry ---
  let levelsScore: number | null = null;
  const { support, resistance } = nearestZones(zones, price);
  if (support || resistance) {
    const toSupport = support ? (price - support.high) / price : null;
    const toResistance = resistance ? (resistance.low - price) / price : null;
    if (toSupport !== null && toResistance !== null) {
      const ratio = toResistance / Math.max(toSupport, 1e-9);
      levelsScore = clamp(30 + Math.min(40, ratio * 25));
      dims.push({ name: 'levels', score: levelsScore, weight: WEIGHTS.levels, detail: `Support ${formatPrice(support!.high)} ${(toSupport * 100).toFixed(2)}% away, resistance ${formatPrice(resistance!.low)} ${(toResistance * 100).toFixed(2)}% away (${ratio.toFixed(2)}:1).` });
    } else {
      levelsScore = 50;
      dims.push({ name: 'levels', score: levelsScore, weight: WEIGHTS.levels, detail: support ? `Support ${formatPrice(support.high)} below price; no resistance above (price discovery).` : `Resistance ${formatPrice(resistance!.low)} above price; no support below.` });
    }
  } else {
    dims.push({ name: 'levels', score: null, weight: WEIGHTS.levels, detail: 'No confirmed swing zones.' });
  }

  // --- Multi-timeframe agreement ---
  const mtfScore = clamp(50 + mtf.agreement * 0.5);
  dims.push({ name: 'mtfAgreement', score: mtfScore, weight: WEIGHTS.mtf, detail: `Weighted agreement ${mtf.agreement}% (primary ${mtf.primaryBias}, secondary ${mtf.secondaryBias})${mtf.conflict ? ' — CONFLICT between higher and lower timeframes.' : ''}.` });

  // --- External: token security and liquidity quality ---
  dims.push({ name: 'tokenSecurity', score: input.securityScore, weight: WEIGHTS.security, detail: input.securityScore === null ? 'Token security data unavailable — a BUY cannot be approved without it.' : `Existing security score ${input.securityScore}/100.` });
  dims.push({ name: 'liquidity', score: input.liquidityScore, weight: WEIGHTS.liquidity, detail: input.liquidityScore === null ? 'Liquidity quality unavailable.' : `Existing liquidity score ${input.liquidityScore}/100.` });

  let weighted = 0;
  let weightSum = 0;
  for (const d of dims) {
    if (d.score === null) continue;
    weighted += d.score * d.weight;
    weightSum += d.weight;
  }
  const score = weightSum === 0 ? null : Math.round((weighted / weightSum) * 10) / 10;
  return { dimensions: dims, score };
}

export interface ClassifyInput {
  score: number | null;
  mtf: MultiTimeframeReport;
  manipulation: ManipulationCheck;
  dataQuality: DataQuality[];
  securityScore: number | null;
  liquidityScore: number | null;
  confirmedBullishPattern: boolean;
}

export function classify(input: ClassifyInput): SignalClassification {
  const usable = input.dataQuality.every((q) => q.usable);
  const stale = input.dataQuality.some((q) => q.stale);
  if (input.dataQuality.length === 0 || input.score === null) return 'REJECT';
  if (!usable || stale) return 'REJECT';
  if (input.securityScore === null) return 'REJECT';
  if (input.mtf.conflict) return 'CONFLICT';
  if (input.manipulation.verdict === 'inconclusive') return 'WATCH';
  if (input.manipulation.flags.includes('pump_and_dump_signature')) return 'REJECT';
  // A pool too thin to exit a position cannot support a buy candidate, however good the chart
  // looks: the chart describes price action, not whether the exit exists.
  if (input.manipulation.flags.includes('low_liquidity')) return 'WATCH';
  if (input.score >= 74 && input.mtf.agreement >= 50 && (input.confirmedBullishPattern || input.mtf.primaryBias === 'bullish')) return 'STRONG_BUY_CANDIDATE';
  if (input.score >= 62 && input.mtf.agreement >= 20) return 'BUY_CANDIDATE';
  if (input.score >= 45) return 'WATCH';
  return 'REJECT';
}

/**
 * Setup geometry from verified levels only. The stop sits beyond the nearest support or 1.5 ATR,
 * the entry zone is the pullback band, and targets are the next resistance and 2R/3R extensions.
 */
export function buildSetup(args: {
  price: number;
  atr: number | null;
  zones: Zone[];
  tf: Timeframe;
  patternBreakout: number | null;
}): ChartSetup | null {
  const { price, atr, zones, patternBreakout } = args;
  if (!(price > 0)) return null;
  const { support, resistance } = nearestZones(zones, price);
  const atrSafe = atr && atr > 0 ? atr : price * 0.02;

  const stopCandidates = [support ? support.low * 0.998 : null, price - 1.5 * atrSafe].filter((v): v is number => v !== null && v > 0);
  const stopLoss = Math.min(...stopCandidates);
  if (!(stopLoss < price)) return null;

  const entryLow = Math.max(stopLoss + atrSafe * 0.25, price - 0.35 * atrSafe);
  const entryHigh = Math.min(price, entryLow + 0.5 * atrSafe);
  if (!(entryHigh > entryLow)) return null;

  const risk = price - stopLoss;
  const targets: number[] = [];
  if (resistance && resistance.low > price) targets.push(round(resistance.low));
  targets.push(round(price + 2 * risk), round(price + 3 * risk));
  if (patternBreakout && patternBreakout > price && !targets.some((t) => Math.abs(t - patternBreakout) / patternBreakout < 0.005)) {
    targets.unshift(round(patternBreakout));
  }
  const deduped = [...new Set(targets)].filter((t) => t > price).sort((a, b) => a - b).slice(0, 3);
  if (deduped.length === 0) return null;

  // Reward is measured to the first target: that is the trade actually being planned.
  const riskReward = round2((deduped[0]! - price) / risk);
  return {
    entryLow: round(entryLow),
    entryHigh: round(entryHigh),
    stopLoss: round(stopLoss),
    targets: deduped,
    riskReward,
    invalidation: [
      `A completed ${args.tf} close below ${formatPrice(stopLoss)} invalidates the setup.`,
      support ? `Loss of the support band ${formatPrice(support.low)}–${formatPrice(support.high)} removes the structural basis.` : 'No confirmed support below price; the stop is ATR-only.',
      'Any change in the token security report voids the setup until re-analysed.',
    ],
  };
}

export function indicatorReadings(set: IndicatorSet, tf: Timeframe, atTime: number | null): IndicatorReading[] {
  const i = set.closes.length - 1;
  const read = (name: string, value: number | null, extra?: Record<string, number | null>): IndicatorReading => ({
    name,
    value: value === null ? null : round6(value),
    timeframe: tf,
    at: value === null ? null : atTime,
    extra,
    insufficient: value === null,
  });
  const readings: IndicatorReading[] = [
    read('EMA9', at(set.ema9, i)),
    read('EMA20', at(set.ema20, i)),
    read('EMA50', at(set.ema50, i)),
    read('EMA200', at(set.ema200, i)),
    read('SMA20', at(set.sma20, i)),
    read('SMA50', at(set.sma50, i)),
    read('SMA200', at(set.sma200, i)),
    read('ADX', at(set.adx.adx, i), { plusDi: at(set.adx.plusDi, i), minusDi: at(set.adx.minusDi, i) }),
    read('Supertrend', at(set.supertrend.line, i), { direction: at(set.supertrend.direction, i) }),
    read('RSI14', at(set.rsi, i)),
    read('MACD', at(set.macd.macd, i), { signal: at(set.macd.signal, i), histogram: at(set.macd.histogram, i) }),
    read('StochRSI', at(set.stochRsi.k, i), { d: at(set.stochRsi.d, i) }),
    read('CCI20', at(set.cci, i)),
    read('WilliamsR14', at(set.williamsR, i)),
    read('BollingerUpper', at(set.bollinger.upper, i), { middle: at(set.bollinger.middle, i), lower: at(set.bollinger.lower, i) }),
    read('ATR14', at(set.atr, i)),
    read('BollingerWidth', at(set.bollinger.width, i)),
    read('VolumeSMA20', at(set.volumeSma, i)),
    read('RelativeVolume', at(set.relativeVolume, i)),
    read('OBV', at(set.obv, i)),
    read('VWAP', at(set.vwap, i)),
  ];
  return readings;
}

function clamp(n: number): number {
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function round(n: number): number {
  const p = n >= 100 ? 100 : n >= 1 ? 1e4 : n >= 0.001 ? 1e6 : 1e9;
  return Math.round(n * p) / p;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round6(n: number): number {
  return n >= 1 ? Math.round(n * 1e6) / 1e6 : Number(n.toPrecision(6));
}

function fmt(n: number): string {
  return Number.isFinite(n) ? formatPrice(n) : 'n/a';
}

export { TIMEFRAME_META };
