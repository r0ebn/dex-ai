import type { Candle, StructureState, SwingPoint, Timeframe, Zone } from './types.js';

/**
 * Market structure and price zones.
 *
 * Swing points are confirmed only once `k` bars have closed on both sides, so a swing is never
 * repainted after the fact: the same candle slice always yields the same swings. Everything the
 * engine reports is derived from confirmed swings, and the "last confirmed swing" rule is what keeps
 * a BOS/CHoCH label stable.
 */

/** Bars of history the swing walker needs before a structure read is meaningful. */
export const STRUCTURE_WARMUP = 20;

export interface SwingOptions {
  /** Bars required on each side to confirm a swing (higher = fewer, stronger swings). */
  leftRight?: number;
}

export function findSwings(candles: Candle[], opts: SwingOptions = {}): SwingPoint[] {
  const k = Math.max(1, opts.leftRight ?? 2);
  const out: SwingPoint[] = [];
  for (let i = k; i < candles.length - k; i += 1) {
    const cur = candles[i]!;
    let isHigh = true;
    let isLow = true;
    for (let j = i - k; j <= i + k; j += 1) {
      if (j === i) continue;
      const other = candles[j]!;
      if (other.high >= cur.high) isHigh = false;
      if (other.low <= cur.low) isLow = false;
    }
    if (isHigh) out.push({ time: cur.time, price: cur.high, kind: 'high' });
    if (isLow) out.push({ time: cur.time, price: cur.low, kind: 'low' });
  }
  return out.sort((a, b) => a.time - b.time);
}

/**
 * Trend, swing sequence, BOS/CHoCH and liquidity sweeps. Structure is read from the confirmed swings
 * only; a break is recorded only when a *closed* candle trades beyond the last confirmed swing level.
 */
export function analyzeStructure(candles: Candle[], tf: Timeframe, opts: SwingOptions = {}): StructureState {
  const swings = findSwings(candles, opts);
  const highs = swings.filter((s) => s.kind === 'high');
  const lows = swings.filter((s) => s.kind === 'low');
  const sequence: string[] = [];

  for (let i = 1; i < highs.length; i += 1) {
    sequence.push(highs[i]!.price > highs[i - 1]!.price ? 'HH' : 'LH');
  }
  for (let i = 1; i < lows.length; i += 1) {
    sequence.push(lows[i]!.price > lows[i - 1]!.price ? 'HL' : 'LL');
  }

  const lastHigh = highs[highs.length - 1] ?? null;
  const prevHigh = highs[highs.length - 2] ?? null;
  const lastLow = lows[lows.length - 1] ?? null;
  const prevLow = lows[lows.length - 2] ?? null;

  let trend: StructureState['trend'] = 'range';
  if (lastHigh && prevHigh && lastLow && prevLow) {
    if (lastHigh.price > prevHigh.price && lastLow.price > prevLow.price) trend = 'uptrend';
    else if (lastHigh.price < prevHigh.price && lastLow.price < prevLow.price) trend = 'downtrend';
  }

  const close = candles[candles.length - 1]?.close ?? null;
  const lastTime = candles[candles.length - 1]?.time ?? 0;

  // BOS = continuation beyond the last swing in the direction of the trend.
  // CHoCH = the first break against the prevailing swing sequence.
  let bos: StructureState['bos'] = null;
  let choch: StructureState['choch'] = null;
  if (close !== null) {
    if (trend === 'uptrend' && lastHigh && close > lastHigh.price) {
      bos = { bias: 'bullish', time: lastTime, level: lastHigh.price };
    } else if (trend === 'downtrend' && lastLow && close < lastLow.price) {
      bos = { bias: 'bearish', time: lastTime, level: lastLow.price };
    } else if (trend === 'uptrend' && lastLow && close < lastLow.price) {
      choch = { bias: 'bearish', time: lastTime, level: lastLow.price };
    } else if (trend === 'downtrend' && lastHigh && close > lastHigh.price) {
      choch = { bias: 'bullish', time: lastTime, level: lastHigh.price };
    }
  }

  // Liquidity sweep: a wick through the last swing that closes back inside it.
  let liquiditySweep: StructureState['liquiditySweep'] = null;
  const lastCandle = candles[candles.length - 1];
  if (lastCandle && lastHigh && lastCandle.high > lastHigh.price && lastCandle.close < lastHigh.price) {
    liquiditySweep = { time: lastCandle.time, level: lastHigh.price, bias: 'bearish' };
  } else if (lastCandle && lastLow && lastCandle.low < lastLow.price && lastCandle.close > lastLow.price) {
    liquiditySweep = { time: lastCandle.time, level: lastLow.price, bias: 'bullish' };
  }

  const trendStrength = swingStrength(sequence, trend);
  return { timeframe: tf, trend, sequence, swings, bos, choch, trendStrength, liquiditySweep };
}

function swingStrength(sequence: string[], trend: StructureState['trend']): number {
  if (sequence.length === 0) return 0;
  const wanted = trend === 'uptrend' ? ['HH', 'HL'] : trend === 'downtrend' ? ['LH', 'LL'] : [];
  if (wanted.length === 0) return 50;
  const recent = sequence.slice(-6);
  const agreeing = recent.filter((s) => wanted.includes(s)).length;
  return Math.round((agreeing / recent.length) * 100);
}

export interface ZoneOptions {
  swingBars?: number;
  /** Zone half-width as a share of price; zones are price bands, never single prices. */
  bandPct?: number;
  maxZones?: number;
}

/**
 * Build support/resistance/supply/demand zones by clustering confirmed swing levels. A zone records
 * how many times price reacted there, how strong those reactions were, the volume around the level,
 * and whether a later close has invalidated it.
 */
export function detectZones(candles: Candle[], tf: Timeframe, opts: ZoneOptions = {}): Zone[] {
  const bandPct = opts.bandPct ?? 0.006;
  const maxZones = opts.maxZones ?? 8;
  const swings = findSwings(candles, { leftRight: opts.swingBars ?? 2 });
  if (swings.length === 0) return [];

  const close = candles[candles.length - 1]!.close;
  type Cluster = { prices: number[]; times: number[]; kind: 'high' | 'low' };
  const clusters: Cluster[] = [];
  for (const swing of swings) {
    const target = clusters.find(
      (cl) => cl.kind === swing.kind && Math.abs(cl.prices[0]! - swing.price) / swing.price <= bandPct,
    );
    if (target) {
      target.prices.push(swing.price);
      target.times.push(swing.time);
    } else {
      clusters.push({ prices: [swing.price], times: [swing.time], kind: swing.kind });
    }
  }

  const avgVolume = candles.reduce((a, c) => a + c.volume, 0) / Math.max(1, candles.length);
  const zones: Zone[] = clusters.map((cl) => {
    const low = Math.min(...cl.prices);
    const high = Math.max(...cl.prices);
    const pad = Math.max((high - low) / 2, ((high + low) / 2) * bandPct * 0.25);
    const zLow = Math.max(0, low - pad);
    const zHigh = high + pad;

    // Strength: touches, plus how decisively price left the level each time.
    const touches = cl.prices.length;
    const lastTouch = Math.max(...cl.times);
    const reactions = candles
      .filter((c) => c.high >= zLow && c.low <= zHigh)
      .map((c) => Math.abs((c.close - (zLow + zHigh) / 2) / ((zLow + zHigh) / 2)));
    const avgReaction = reactions.length ? reactions.reduce((a, b) => a + b, 0) / reactions.length : 0;
    const around = candles.filter((c) => c.high >= zLow && c.low <= zHigh);
    const zoneVolume = around.reduce((a, c) => a + c.volume, 0);
    const volumeRatio = avgVolume > 0 && around.length > 0 ? zoneVolume / around.length / avgVolume : null;

    const mid = (zLow + zHigh) / 2;
    const invalidated = cl.kind === 'high' ? close > zHigh * 1.002 : close < zLow * 0.998;
    const kind: Zone['kind'] =
      cl.kind === 'high' ? (mid >= close ? 'resistance' : 'supply') : mid <= close ? 'support' : 'demand';

    const strength = Math.min(100, Math.round(touches * 18 + avgReaction * 120 + (volumeRatio ?? 1) * 12));
    return { kind, low: round(zLow), high: round(zHigh), touches, strength, timeframe: tf, lastTouchAt: lastTouch, invalidated, volumeRatio: volumeRatio === null ? null : round(volumeRatio) };
  });

  return zones
    .sort((a, b) => b.strength - a.strength || b.touches - a.touches)
    .slice(0, maxZones);
}

/** Nearest zone below and above the current price, ignoring invalidated levels. */
export function nearestZones(zones: Zone[], price: number): { support: Zone | null; resistance: Zone | null } {
  const live = zones.filter((z) => !z.invalidated);
  const below = live.filter((z) => z.high <= price).sort((a, b) => b.high - a.high);
  const above = live.filter((z) => z.low >= price).sort((a, b) => a.low - b.low);
  return { support: below[0] ?? null, resistance: above[0] ?? null };
}

function round(n: number): number {
  const p = n >= 100 ? 100 : n >= 1 ? 1e4 : n >= 0.001 ? 1e6 : 1e9;
  return Math.round(n * p) / p;
}
