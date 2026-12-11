import type { Candle, PatternHit, Timeframe } from './types.js';

/**
 * Candlestick pattern recognition. A hit is a description of the last few bars, not a prediction:
 * every hit carries the conditions that would confirm it and the level that invalidates it.
 *
 * All patterns are evaluated on completed candles only; the caller strips the in-progress bar first.
 */

interface Shape {
  body: number;
  range: number;
  upperWick: number;
  lowerWick: number;
  bullish: boolean;
  mid: number;
}

function shape(c: Candle): Shape {
  const body = Math.abs(c.close - c.open);
  const range = c.high - c.low;
  return {
    body,
    range,
    upperWick: c.high - Math.max(c.open, c.close),
    lowerWick: Math.min(c.open, c.close) - c.low,
    bullish: c.close >= c.open,
    mid: (c.high + c.low) / 2,
  };
}

/** Average body over the preceding `n` bars, used to scale "large" and "small". */
export function averageBody(candles: Candle[], endExclusive: number, n = 10): number {
  const start = Math.max(0, endExclusive - n);
  const slice = candles.slice(start, endExclusive);
  if (slice.length === 0) return 0;
  return slice.reduce((a, c) => a + Math.abs(c.close - c.open), 0) / slice.length;
}

export function detectCandlestickPatterns(candles: Candle[], tf: Timeframe): PatternHit[] {
  const hits: PatternHit[] = [];
  const n = candles.length;
  if (n < 3) return hits;
  const i = n - 1;
  const c = candles[i]!;
  const p = candles[i - 1]!;
  const pp = candles[i - 2]!;
  const sc = shape(c);
  const sp = shape(p);
  const spp = shape(pp);
  const avg = averageBody(candles, i) || c.close * 0.002;
  const at = c.time;

  const push = (
    name: string,
    bias: 'bullish' | 'bearish' | 'neutral',
    confidence: number,
    confirmation: string,
    invalidation: string,
    bars = 1,
  ) => hits.push({ name, bias, timeframe: tf, detectedAt: at, confidence: round2(confidence), confirmation, invalidation, bars, state: 'confirmed' });

  // Doji: a body that is small relative to the bar's range.
  if (sc.range > 0 && sc.body / sc.range <= 0.1) {
    push('Doji', 'neutral', 0.35, 'Needs a strong close beyond the wick to pick a side', 'A close back inside the prior bar\'s range', 1);
  }

  // Hammer / Shooting Star / Inverted Hammer / Pin Bar — one long wick, small body.
  if (sc.range > 0) {
    const longLower = sc.lowerWick >= sc.body * 2 && sc.lowerWick / sc.range >= 0.55;
    const longUpper = sc.upperWick >= sc.body * 2 && sc.upperWick / sc.range >= 0.55;
    if (longLower) {
      push('Hammer', 'bullish', 0.55, `Close above ${fmt(c.high)}`, `Close below ${fmt(c.low)}`, 1);
      push('Pin Bar (bullish)', 'bullish', 0.5, `Rejection holds above ${fmt(c.low)}`, `Break of ${fmt(c.low)}`, 1);
    }
    if (longUpper) {
      push('Shooting Star', 'bearish', 0.55, `Close below ${fmt(c.low)}`, `Close above ${fmt(c.high)}`, 1);
      push('Pin Bar (bearish)', 'bearish', 0.5, `Rejection holds below ${fmt(c.high)}`, `Break of ${fmt(c.high)}`, 1);
      if (!sc.bullish) push('Inverted Hammer', 'bullish', 0.4, `Follow-through close above ${fmt(c.open)}`, `Close below ${fmt(c.low)}`, 1);
    }
  }

  // Engulfing: the current real body swallows the previous one.
  if (sc.body > sp.body && sp.body > 0) {
    if (sc.bullish && !sp.bullish && c.close >= p.open && c.open <= p.close) {
      push('Bullish Engulfing', 'bullish', 0.6, `Close above ${fmt(c.high)}`, `Close below ${fmt(Math.min(c.low, p.low))}`, 2);
    }
    if (!sc.bullish && sp.bullish && c.close <= p.open && c.open >= p.close) {
      push('Bearish Engulfing', 'bearish', 0.6, `Close below ${fmt(c.low)}`, `Close above ${fmt(Math.max(c.high, p.high))}`, 2);
    }
  }

  // Three-line continuation / reversal patterns.
  const threeSoldiers =
    spp.bullish && sp.bullish && sc.bullish &&
    p.close > pp.close && c.close > p.close &&
    spp.body > avg * 0.5 && sp.body > avg * 0.5 && sc.body > avg * 0.5 &&
    spp.upperWick < spp.body && sp.upperWick < sp.body && sc.upperWick < sc.body;
  if (threeSoldiers) {
    push('Three White Soldiers', 'bullish', 0.65, `Close above ${fmt(c.high)}`, `Close below ${fmt(pp.low)}`, 3);
  }

  const threeCrows =
    !spp.bullish && !sp.bullish && !sc.bullish &&
    p.close < pp.close && c.close < p.close &&
    spp.body > avg * 0.5 && sp.body > avg * 0.5 && sc.body > avg * 0.5 &&
    spp.lowerWick < spp.body && sp.lowerWick < sp.body && sc.lowerWick < sc.body;
  if (threeCrows) {
    push('Three Black Crows', 'bearish', 0.65, `Close below ${fmt(c.low)}`, `Close above ${fmt(pp.high)}`, 3);
  }

  // Morning / Evening Star: strong bar, small indecision bar, strong reversal bar.
  const smallMiddle = sp.body <= avg * 0.5 && sp.range > 0;
  if (smallMiddle && !spp.bullish && sc.bullish && c.close > (pp.open + pp.close) / 2) {
    push('Morning Star', 'bullish', 0.65, `Close above ${fmt(c.high)}`, `Close below ${fmt(Math.min(pp.low, p.low, c.low))}`, 3);
  }
  if (smallMiddle && spp.bullish && !sc.bullish && c.close < (pp.open + pp.close) / 2) {
    push('Evening Star', 'bearish', 0.65, `Close below ${fmt(c.low)}`, `Close above ${fmt(Math.max(pp.high, p.high, c.high))}`, 3);
  }

  return hits;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return 'n/a';
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  if (n >= 0.001) return n.toFixed(6);
  return n.toPrecision(6);
}

export { fmt as formatPrice };
