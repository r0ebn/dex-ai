import { at, atr, last, obv, rsi, vwap, type Series } from './indicators.js';
import { findSwings } from './structure.js';
import type { Candle, ManipulationCheck, Timeframe, VolumeIntelligence } from './types.js';

/**
 * Volume, momentum and manipulation intelligence.
 *
 * Everything here is inferred from OHLCV alone: buying "pressure" is a volume-weighted proxy, and no
 * claim is ever made about who traded. When the evidence is thin the verdict is `inconclusive`
 * rather than a guess.
 */

export function volumeIntelligence(candles: Candle[], tf: Timeframe): VolumeIntelligence | null {
  if (candles.length < 21) return null;
  const volumes = candles.map((c) => c.volume);
  const recent = volumes.slice(-20, -1);
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  const lastVol = candles[candles.length - 1]!.volume;
  const relativeVolume = avg > 0 ? lastVol / avg : null;

  const obvSeries = obv(candles);
  const obvSlope = slopeOf(obvSeries, 10);
  const obvDirection: VolumeIntelligence['obvDirection'] =
    obvSlope === null ? 'flat' : obvSlope > 0.02 ? 'rising' : obvSlope < -0.02 ? 'falling' : 'flat';

  const vwapSeries = vwap(candles.slice(-200));
  const vwapValue = last(vwapSeries);
  const price = candles[candles.length - 1]!.close;
  const priceVsVwapPct = vwapValue && vwapValue > 0 ? ((price - vwapValue) / vwapValue) * 100 : null;

  // Divergence: last two swing highs/lows in price against RSI at the same bars.
  const rsiSeries = rsi(candles.map((c) => c.close), 14);
  const swings = findSwings(candles.slice(-120), { leftRight: 2 });
  const highSwings = swings.filter((s) => s.kind === 'high').slice(-2);
  const lowSwings = swings.filter((s) => s.kind === 'low').slice(-2);
  const rsiAt = (time: number): number | null => {
    const idx = candles.findIndex((c) => c.time === time);
    return idx < 0 ? null : at(rsiSeries, idx);
  };
  let divergence: VolumeIntelligence['divergence'] = null;
  if (highSwings.length === 2) {
    const [a, b] = highSwings;
    const ra = rsiAt(a!.time);
    const rb = rsiAt(b!.time);
    if (ra !== null && rb !== null && b!.price > a!.price * 1.001 && rb < ra - 3 && rb > 60) divergence = 'bearish';
  }
  if (!divergence && lowSwings.length === 2) {
    const [a, b] = lowSwings;
    const ra = rsiAt(a!.time);
    const rb = rsiAt(b!.time);
    if (ra !== null && rb !== null && b!.price < a!.price * 0.999 && rb > ra + 3 && rb < 40) divergence = 'bullish';
  }

  // Was the latest close a breakout, and did volume confirm it?
  const priorHighs = candles.slice(-21, -1).map((c) => c.high);
  const windowHigh = priorHighs.length ? Math.max(...priorHighs) : null;
  const breakoutVolumeConfirmed = windowHigh === null ? null : price > windowHigh ? relativeVolume !== null && relativeVolume >= 1.2 : null;

  const notes: string[] = [];
  if (relativeVolume !== null) notes.push(`Relative volume ${relativeVolume.toFixed(2)}x the 20-bar average.`);
  if (divergence) notes.push(`${divergence === 'bearish' ? 'Bearish' : 'Bullish'} price/RSI divergence at the last two swings.`);
  if (breakoutVolumeConfirmed === false) notes.push('Price closed above the 20-bar high without volume expansion.');
  notes.push('Buying and selling pressure are volume-weighted proxies from OHLCV, not trader identity.');

  return {
    relativeVolume: relativeVolume === null ? null : r2(relativeVolume),
    spike: relativeVolume !== null && relativeVolume >= 2,
    contraction: relativeVolume !== null && relativeVolume <= 0.6,
    obvDirection,
    vwap: vwapValue === null ? null : vwapValue,
    priceVsVwapPct: priceVsVwapPct === null ? null : r2(priceVsVwapPct),
    divergence,
    breakoutVolumeConfirmed,
    notes,
  };
}

export interface ManipulationInput {
  candles: Candle[];
  tf: Timeframe;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  averageBodyRatio?: number;
}

/**
 * False-breakout and manipulation warnings. Each flag names the evidence; a token is never labelled
 * "manipulated" — the verdict is at most `warning`, and `inconclusive` when the sample is too small.
 */
export function manipulationCheck(input: ManipulationInput): ManipulationCheck {
  const { candles, liquidityUsd, volume24hUsd } = input;
  const flags: string[] = [];
  const evidence: string[] = [];
  const notes: string[] = [];

  if (candles.length < 30) {
    return {
      flags,
      verdict: 'inconclusive',
      evidence,
      notes: [`Only ${candles.length} completed candles; not enough history to judge breakout quality.`],
    };
  }

  const n = candles.length;
  const price = candles[n - 1]!.close;
  const avgVol = candles.slice(-20).reduce((a, c) => a + c.volume, 0) / 20;
  const lastVol = candles[n - 1]!.volume;

  // 1. Breakout without volume.
  const priorHigh = Math.max(...candles.slice(-21, -1).map((c) => c.high));
  if (price > priorHigh && lastVol < avgVol) {
    flags.push('breakout_without_volume');
    evidence.push(`Close ${fmt(price)} above the 20-bar high ${fmt(priorHigh)} on ${(lastVol / avgVol).toFixed(2)}x average volume.`);
  }

  // 2. Sudden abnormal volume.
  const relVol = avgVol > 0 ? lastVol / avgVol : 0;
  if (relVol >= 5) {
    flags.push('abnormal_volume');
    evidence.push(`Latest bar volume is ${relVol.toFixed(1)}x the 20-bar average.`);
  }

  // 3. Repeated long wicks (rejection / spoofing footprint).
  const wicky = candles.slice(-10).filter((c) => c.high - c.low > 0 && Math.max(c.high - Math.max(c.open, c.close), Math.min(c.open, c.close) - c.low) / (c.high - c.low) > 0.6);
  if (wicky.length >= 4) {
    flags.push('long_wicks');
    evidence.push(`${wicky.length} of the last 10 bars have a wick over 60% of their range.`);
  }

  // 4. Failed breakout: a close above the prior high followed by a close back below within 3 bars.
  for (let i = n - 4; i < n - 1; i += 1) {
    if (i < 21) continue;
    const ref = Math.max(...candles.slice(i - 20, i).map((c) => c.high));
    if (candles[i]!.close > ref && candles[n - 1]!.close < ref) {
      flags.push('failed_breakout');
      evidence.push(`Bar ${new Date(candles[i]!.time * 1000).toISOString()} closed above ${fmt(ref)}, price is back below it.`);
      break;
    }
  }

  // 5. Price/volume divergence: price up while OBV falls.
  const obvSeries = obv(candles);
  const priceChange = (price - candles[n - 11]!.close) / candles[n - 11]!.close;
  const obvChange = slopeOf(obvSeries, 10);
  if (priceChange > 0.05 && obvChange !== null && obvChange < -0.05) {
    flags.push('price_volume_divergence');
    evidence.push(`Price rose ${(priceChange * 100).toFixed(1)}% over 10 bars while OBV fell.`);
  }

  // 6. Thin liquidity.
  if (liquidityUsd !== null && liquidityUsd < 20_000) {
    flags.push('low_liquidity');
    evidence.push(`Pool liquidity ${Math.round(liquidityUsd).toLocaleString('en-US')} USD.`);
  }
  if (volume24hUsd !== null && volume24hUsd < 10_000) {
    flags.push('low_volume');
    evidence.push(`24h volume ${Math.round(volume24hUsd).toLocaleString('en-US')} USD.`);
  }

  // 7. Pump signature: a vertical move that gives most of it back.
  const maxGain = Math.max(...candles.slice(-10).map((c) => (c.high - candles[n - 11]!.close) / candles[n - 11]!.close));
  const givenBack = (Math.max(...candles.slice(-10).map((c) => c.high)) - price) / Math.max(...candles.slice(-10).map((c) => c.high));
  if (maxGain > 0.5 && givenBack > 0.4) {
    flags.push('pump_and_dump_signature');
    evidence.push(`Price ran ${(maxGain * 100).toFixed(0)}% and gave back ${(givenBack * 100).toFixed(0)}% of the peak within 10 bars.`);
  }

  // 8. Volatility regime: ATR far above its own average suggests an unstable market, not a signal.
  const atrSeries = atr(candles, 14);
  const atrNow = last(atrSeries);
  const atrValues = atrSeries.filter((v): v is number => v !== null).slice(-20);
  if (atrNow !== null && atrValues.length >= 10) {
    const atrAvg = atrValues.reduce((a, b) => a + b, 0) / atrValues.length;
    if (atrAvg > 0 && atrNow / atrAvg > 2.5) {
      flags.push('volatility_expansion');
      evidence.push(`ATR is ${(atrNow / atrAvg).toFixed(1)}x its 20-bar average.`);
    }
  }

  notes.push('Flags describe market microstructure risk from OHLCV; they are not proof of manipulation.');
  const verdict: ManipulationCheck['verdict'] = flags.length === 0 ? 'clean' : 'warning';
  return { flags, verdict, evidence, notes };
}

function slopeOf(series: Series, window: number): number | null {
  const values = series.filter((v): v is number => v !== null);
  if (values.length < window + 1) return null;
  const tail = values.slice(-window);
  const first = tail[0]!;
  const lastV = tail[tail.length - 1]!;
  const scale = Math.max(Math.abs(first), Math.abs(lastV), 1);
  return (lastV - first) / scale;
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function fmt(n: number): string {
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(5);
}
