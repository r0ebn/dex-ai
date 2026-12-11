import { detectCandlestickPatterns, formatPrice, averageBody } from './candles.js';
import { findSwings, nearestZones } from './structure.js';
import type { Candle, PatternHit, Timeframe } from './types.js';

/**
 * Chart pattern recognition over confirmed swing points.
 *
 * Two states are distinguished and never mixed: `confirmed` (the breakout/breakdown close has
 * happened and the formation is complete) and `developing` (the shape exists but the trigger has not
 * fired). Only confirmed patterns may contribute bullish/bearish score.
 */

interface Line {
  slope: number;
  intercept: number;
  /** Value at the last bar index. */
  atLast: number;
  /** Normalised slope: fractional change per bar. */
  norm: number;
}

function fitLine(points: { x: number; y: number }[]): Line | null {
  if (points.length < 2) return null;
  const n = points.length;
  const meanX = points.reduce((a, p) => a + p.x, 0) / n;
  const meanY = points.reduce((a, p) => a + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.x - meanX) * (p.y - meanY);
    den += (p.x - meanX) ** 2;
  }
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  const lastX = Math.max(...points.map((p) => p.x));
  return { slope, intercept, atLast: slope * lastX + intercept, norm: meanY === 0 ? 0 : slope / meanY };
}

function tolerance(a: number, b: number, pct = 0.025): boolean {
  return Math.abs(a - b) / Math.max(a, b) <= pct;
}

function pattern(
  name: string,
  bias: 'bullish' | 'bearish' | 'neutral',
  tf: Timeframe,
  detectedAt: number,
  confidence: number,
  confirmation: string,
  invalidation: string,
  state: 'confirmed' | 'developing',
  bars?: number,
): PatternHit {
  return { name, bias, timeframe: tf, detectedAt, confidence: Math.round(Math.min(0.95, Math.max(0.05, confidence)) * 100) / 100, confirmation, invalidation, state, bars };
}

export interface PatternOptions {
  swingBars?: number;
}

export function detectChartPatterns(candles: Candle[], tf: Timeframe, opts: PatternOptions = {}): PatternHit[] {
  const out: PatternHit[] = [];
  const n = candles.length;
  if (n < 20) return out;
  const close = candles[n - 1]!.close;
  const lastTime = candles[n - 1]!.time;
  const swings = findSwings(candles, { leftRight: opts.swingBars ?? 2 });
  const highs = swings.filter((s) => s.kind === 'high');
  const lows = swings.filter((s) => s.kind === 'low');
  const avgVol = candles.slice(-20).reduce((a, c) => a + c.volume, 0) / Math.min(20, n);
  const recentVol = candles[n - 1]!.volume;
  const volumeConfirmed = recentVol > avgVol * 1.2;

  // --- Double top / double bottom ---------------------------------------------------------
  if (highs.length >= 2) {
    const [a, b] = [highs[highs.length - 2]!, highs[highs.length - 1]!];
    const between = lows.filter((l) => l.time > a.time && l.time < b.time);
    if (between.length > 0 && tolerance(a.price, b.price, 0.02)) {
      const neckline = Math.max(...between.map((l) => l.price));
      const confirmed = close < neckline * 0.999;
      out.push(
        pattern(
          'Double Top',
          'bearish',
          tf,
          lastTime,
          confirmed ? 0.66 : 0.45 + (volumeConfirmed ? 0.05 : 0),
          confirmed ? `Neckline ${formatPrice(neckline)} broken` : `Close below neckline ${formatPrice(neckline)}`,
          `Close back above ${formatPrice(Math.max(a.price, b.price))}`,
          confirmed ? 'confirmed' : 'developing',
          b.time - a.time,
        ),
      );
    }
  }
  if (lows.length >= 2) {
    const [a, b] = [lows[lows.length - 2]!, lows[lows.length - 1]!];
    const between = highs.filter((h) => h.time > a.time && h.time < b.time);
    if (between.length > 0 && tolerance(a.price, b.price, 0.02)) {
      const neckline = Math.min(...between.map((h) => h.price));
      const confirmed = close > neckline * 1.001;
      out.push(
        pattern(
          'Double Bottom',
          'bullish',
          tf,
          lastTime,
          confirmed ? 0.66 : 0.45 + (volumeConfirmed ? 0.05 : 0),
          confirmed ? `Neckline ${formatPrice(neckline)} broken` : `Close above neckline ${formatPrice(neckline)}`,
          `Close back below ${formatPrice(Math.min(a.price, b.price))}`,
          confirmed ? 'confirmed' : 'developing',
          b.time - a.time,
        ),
      );
    }
  }

  // --- Head and shoulders / inverse --------------------------------------------------------
  if (highs.length >= 3 && lows.length >= 2) {
    const [l, head, r] = highs.slice(-3);
    if (l && head && r && head.price > l.price && head.price > r.price && tolerance(l.price, r.price, 0.05)) {
      const troughs = lows.filter((s) => s.time > l.time && s.time < r.time);
      if (troughs.length >= 2) {
        const neckline = (troughs[0]!.price + troughs[troughs.length - 1]!.price) / 2;
        const confirmed = close < neckline * 0.999;
        out.push(
          pattern(
            'Head and Shoulders',
            'bearish',
            tf,
            lastTime,
            confirmed ? 0.7 : 0.5,
            confirmed ? `Neckline ${formatPrice(neckline)} broken` : `Close below neckline ${formatPrice(neckline)}`,
            `Close above the right shoulder ${formatPrice(r.price)}`,
            confirmed ? 'confirmed' : 'developing',
            r.time - l.time,
          ),
        );
      }
    }
  }
  if (lows.length >= 3 && highs.length >= 2) {
    const [l, head, r] = lows.slice(-3);
    if (l && head && r && head.price < l.price && head.price < r.price && tolerance(l.price, r.price, 0.05)) {
      const peaks = highs.filter((s) => s.time > l.time && s.time < r.time);
      if (peaks.length >= 2) {
        const neckline = (peaks[0]!.price + peaks[peaks.length - 1]!.price) / 2;
        const confirmed = close > neckline * 1.001;
        out.push(
          pattern(
            'Inverse Head and Shoulders',
            'bullish',
            tf,
            lastTime,
            confirmed ? 0.7 : 0.5,
            confirmed ? `Neckline ${formatPrice(neckline)} broken` : `Close above neckline ${formatPrice(neckline)}`,
            `Close below the right shoulder ${formatPrice(r.price)}`,
            confirmed ? 'confirmed' : 'developing',
            r.time - l.time,
          ),
        );
      }
    }
  }

  // --- Triangles and wedges from fitted swing lines ----------------------------------------
  const idx = new Map(candles.map((c, i) => [c.time, i]));
  const highPts = highs.slice(-5).map((s) => ({ x: idx.get(s.time) ?? 0, y: s.price }));
  const lowPts = lows.slice(-5).map((s) => ({ x: idx.get(s.time) ?? 0, y: s.price }));
  const upper = fitLine(highPts);
  const lower = fitLine(lowPts);
  if (upper && lower && highPts.length >= 3 && lowPts.length >= 3) {
    const flat = 0.0004;
    const hi = upper.norm;
    const lo = lower.norm;
    const converging = upper.atLast - lower.atLast < (Math.max(...highPts.map((p) => p.y)) - Math.min(...lowPts.map((p) => p.y)));
    const startWidth = (upper.intercept + upper.slope * Math.min(...highPts.map((p) => p.x))) - (lower.intercept + lower.slope * Math.min(...lowPts.map((p) => p.x)));
    const nowWidth = upper.atLast - lower.atLast;

    if (converging && nowWidth > 0 && nowWidth < startWidth * 0.75) {
      if (Math.abs(hi) <= flat && lo > flat) {
        out.push(pattern('Ascending Triangle', 'bullish', tf, lastTime, 0.55, `Breakout above ${formatPrice(upper.atLast)} with volume`, `Close below ${formatPrice(lower.atLast)}`, close > upper.atLast ? 'confirmed' : 'developing'));
      } else if (hi < -flat && Math.abs(lo) <= flat) {
        out.push(pattern('Descending Triangle', 'bearish', tf, lastTime, 0.55, `Breakdown below ${formatPrice(lower.atLast)} with volume`, `Close above ${formatPrice(upper.atLast)}`, close < lower.atLast ? 'confirmed' : 'developing'));
      } else if (hi < -flat && lo > flat) {
        out.push(pattern('Symmetrical Triangle', 'neutral', tf, lastTime, 0.45, `Directional close outside ${formatPrice(lower.atLast)} – ${formatPrice(upper.atLast)}`, `A close back inside the apex after the break`, 'developing'));
      } else if (hi > flat && lo > flat && lo > hi) {
        out.push(pattern('Rising Wedge', 'bearish', tf, lastTime, 0.55, `Breakdown below ${formatPrice(lower.atLast)}`, `Close above ${formatPrice(upper.atLast)}`, close < lower.atLast ? 'confirmed' : 'developing'));
      } else if (hi < -flat && lo < -flat && hi > lo) {
        out.push(pattern('Falling Wedge', 'bullish', tf, lastTime, 0.55, `Breakout above ${formatPrice(upper.atLast)}`, `Close below ${formatPrice(lower.atLast)}`, close > upper.atLast ? 'confirmed' : 'developing'));
      }
    }
  }

  // --- Flags: impulse pole, then a tight counter-drift -------------------------------------
  const poleBars = Math.min(12, Math.floor(n / 3));
  if (n > poleBars + 6) {
    const impulseStart = candles[n - poleBars - 6]!;
    const impulseEnd = candles[n - 6]!;
    const impulsePct = ((impulseEnd.close - impulseStart.close) / impulseStart.close) * 100;
    const consolidation = candles.slice(n - 6);
    const consHigh = Math.max(...consolidation.map((c) => c.high));
    const consLow = Math.min(...consolidation.map((c) => c.low));
    const consRange = ((consHigh - consLow) / consLow) * 100;
    const consVolume = consolidation.reduce((a, c) => a + c.volume, 0) / consolidation.length;
    const volumeDrying = consVolume < avgVol * 0.9;

    if (impulsePct > 8 && consRange < impulsePct * 0.5) {
      const driftingDown = consolidation[consolidation.length - 1]!.close < consHigh;
      if (driftingDown) {
        out.push(pattern('Bull Flag', 'bullish', tf, lastTime, volumeDrying ? 0.6 : 0.5, `Close above ${formatPrice(consHigh)} on rising volume`, `Close below ${formatPrice(consLow)}`, close > consHigh ? 'confirmed' : 'developing', 6));
      }
    }
    if (impulsePct < -8 && consRange < Math.abs(impulsePct) * 0.5) {
      const driftingUp = consolidation[consolidation.length - 1]!.close > consLow;
      if (driftingUp) {
        out.push(pattern('Bear Flag', 'bearish', tf, lastTime, volumeDrying ? 0.6 : 0.5, `Close below ${formatPrice(consLow)} on rising volume`, `Close above ${formatPrice(consHigh)}`, close < consLow ? 'confirmed' : 'developing', 6));
      }
    }
  }

  return out;
}

export interface CandlestickSummary {
  hits: PatternHit[];
  bullish: number;
  bearish: number;
  net: number;
  averageBodyRatio: number;
}

export function candlestickSummary(candles: Candle[], tf: Timeframe): CandlestickSummary {
  const hits = detectCandlestickPatterns(candles, tf);
  // Confirmed-only weighting: a doji or an unconfirmed shape contributes nothing directional.
  let bullish = 0;
  let bearish = 0;
  for (const h of hits) {
    if (h.bias === 'bullish') bullish += h.confidence;
    if (h.bias === 'bearish') bearish += h.confidence;
  }
  const avg = averageBody(candles, candles.length);
  const lastBody = candles.length ? Math.abs(candles[candles.length - 1]!.close - candles[candles.length - 1]!.open) : 0;
  return { hits, bullish: r(bullish), bearish: r(bearish), net: r(bullish - bearish), averageBodyRatio: avg > 0 ? r(lastBody / avg) : 0 };
}

function r(n: number): number {
  return Math.round(n * 100) / 100;
}

export { nearestZones };
