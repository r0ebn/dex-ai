import { describe, expect, it } from 'vitest';
import {
  adx,
  atr,
  bollinger,
  cci,
  computeIndicators,
  ema,
  last,
  macd,
  obv,
  pointOfControl,
  rsi,
  sma,
  stochasticRsi,
  supertrend,
  volumeProfile,
  vwap,
  williamsR,
} from '../src/chart/indicators.js';
import type { Candle } from '../src/chart/types.js';

/** Build candles from closes with a fixed 1-unit intrabar range and given volume. */
function fromCloses(closes: number[], volume = 100, spread = 1): Candle[] {
  return closes.map((close, i) => ({
    time: 1_700_000_000 + i * 60,
    open: i === 0 ? close : closes[i - 1]!,
    high: close + spread / 2,
    low: close - spread / 2,
    close,
    volume,
  }));
}

function ramp(n: number, start = 100, step = 1): number[] {
  return Array.from({ length: n }, (_, i) => start + i * step);
}

describe('moving averages', () => {
  it('SMA is null until the window is full and equals the mean of the window', () => {
    const out = sma([1, 2, 3, 4, 5], 3);
    expect(out).toEqual([null, null, 2, 3, 4]);
  });

  it('EMA seeds on the SMA then applies 2/(n+1) weighting', () => {
    // period 2 on [1,2,3,4]: seed = 1.5; k = 2/3; 1.5+(3-1.5)*2/3 = 2.5; 2.5+(4-2.5)*2/3 = 3.5
    const out = ema([1, 2, 3, 4], 2);
    expect(out[0]).toBeNull();
    expect(out[1]).toBeCloseTo(1.5, 10);
    expect(out[2]).toBeCloseTo(2.5, 10);
    expect(out[3]).toBeCloseTo(3.5, 10);
  });

  it('EMA needs at least one full period of values', () => {
    expect(ema([1, 2], 5).every((v) => v === null)).toBe(true);
  });
});

describe('RSI', () => {
  it('returns null before warm-up and 100 on a monotonic rise', () => {
    const out = rsi(ramp(20), 14);
    expect(out.slice(0, 14).every((v) => v === null)).toBe(true);
    expect(out[14]).toBeCloseTo(100, 6);
  });

  it('returns 0 on a monotonic fall and the flat value on a flat series', () => {
    expect(last(rsi(ramp(20).reverse(), 14))).toBeCloseTo(0, 6);
    expect(last(rsi(new Array(20).fill(50), 14))).toBe(50);
  });

  it('is bounded in [0, 100] on mixed data', () => {
    const closes = [10, 11, 10.5, 12, 11.2, 13, 12.4, 11.9, 12.8, 12.1, 13.5, 12.9, 13.2, 12.6, 13.8, 13.1];
    for (const v of rsi(closes, 14)) if (v !== null) expect(v).toBeGreaterThanOrEqual(0);
    for (const v of rsi(closes, 14)) if (v !== null) expect(v).toBeLessThanOrEqual(100);
  });
});

describe('MACD', () => {
  it('is zero on a constant series once warmed up', () => {
    const out = macd(new Array(80).fill(100));
    expect(last(out.macd)).toBeCloseTo(0, 8);
    expect(last(out.histogram)).toBeCloseTo(0, 8);
  });

  it('histogram equals MACD minus signal', () => {
    const out = macd(ramp(80));
    const i = out.histogram.length - 1;
    expect(out.histogram[i]!).toBeCloseTo(out.macd[i]! - out.signal[i]!, 10);
  });

  it('is positive in a sustained uptrend', () => {
    expect(last(macd(ramp(80)).macd)!).toBeGreaterThan(0);
  });
});

describe('Bollinger Bands', () => {
  it('collapses to the SMA when the series is flat', () => {
    const out = bollinger(new Array(30).fill(42), 20, 2);
    expect(last(out.middle)).toBeCloseTo(42, 10);
    expect(last(out.upper)).toBeCloseTo(42, 10);
    expect(last(out.lower)).toBeCloseTo(42, 10);
    expect(last(out.width)).toBeCloseTo(0, 10);
  });

  it('band width is (upper-lower)/middle*100', () => {
    const out = bollinger(ramp(40), 20, 2);
    const i = 39;
    const mid = out.middle[i]!;
    expect(out.width[i]!).toBeCloseTo(((out.upper[i]! - out.lower[i]!) / mid) * 100, 8);
  });

  it('~95% of a symmetric series falls inside 2 sigma', () => {
    const closes = Array.from({ length: 200 }, (_, i) => 100 + (i % 2 === 0 ? 1 : -1));
    const out = bollinger(closes, 20, 2);
    let inside = 0;
    let counted = 0;
    for (let i = 19; i < closes.length; i += 1) {
      counted += 1;
      if (closes[i]! <= out.upper[i]! && closes[i]! >= out.lower[i]!) inside += 1;
    }
    expect(inside / counted).toBeGreaterThan(0.9);
  });
});

describe('ATR', () => {
  it('equals the constant true range on gapped-free candles', () => {
    const candles = fromCloses(ramp(30), 100, 2);
    expect(last(atr(candles, 14))).toBeCloseTo(2, 8);
  });

  it('accounts for gaps through the previous close', () => {
    const candles: Candle[] = [
      { time: 0, open: 10, high: 11, low: 9, close: 10, volume: 1 },
      { time: 60, open: 20, high: 21, low: 19, close: 20, volume: 1 },
    ];
    const tr = atr(candles, 1);
    expect(last(tr)).toBeCloseTo(11, 8); // |21 - 10| = 11 beats the 2-point range
  });
});

describe('ADX / DI', () => {
  it('reports a strong trend with +DI above -DI in an uptrend', () => {
    const out = adx(fromCloses(ramp(120)), 14);
    expect(last(out.adx)!).toBeGreaterThan(60);
    expect(last(out.plusDi)!).toBeGreaterThan(last(out.minusDi)!);
  });

  it('is null when there is not enough history for two smoothing windows', () => {
    expect(last(adx(fromCloses(ramp(20)), 14).adx)).toBeNull();
  });
});

describe('Supertrend', () => {
  it('turns bullish and stays below price in a steady uptrend', () => {
    const candles = fromCloses(ramp(120));
    const out = supertrend(candles, 10, 3);
    expect(last(out.direction)).toBe(1);
    expect(last(out.line)!).toBeLessThan(candles[candles.length - 1]!.close);
  });

  it('turns bearish and sits above price in a steady downtrend', () => {
    const candles = fromCloses(ramp(120, 400, -1));
    const out = supertrend(candles, 10, 3);
    expect(last(out.direction)).toBe(-1);
    expect(last(out.line)!).toBeGreaterThan(candles[candles.length - 1]!.close);
  });
});

describe('momentum oscillators', () => {
  it('Williams %R is 0 when the close is the window high and -100 when it is the window low', () => {
    // Pin each bar's close to its high (rising) or its low (falling), so the last close is exactly
    // the window extreme the formula is defined against.
    const pinHigh = (closes: number[]): Candle[] =>
      closes.map((close, i) => ({ time: i * 60, open: i === 0 ? close : closes[i - 1]!, high: close, low: close - 2, close, volume: 100 }));
    const pinLow = (closes: number[]): Candle[] =>
      closes.map((close, i) => ({ time: i * 60, open: i === 0 ? close : closes[i - 1]!, high: close + 2, low: close, close, volume: 100 }));

    expect(last(williamsR(pinHigh(ramp(20)), 14))!).toBeCloseTo(0, 8);
    expect(last(williamsR(pinLow(ramp(20).reverse()), 14))!).toBeCloseTo(-100, 8);
  });

  it('CCI is null on a flat series (zero mean deviation) rather than dividing by zero', () => {
    expect(last(cci(fromCloses(new Array(40).fill(100)), 20))).toBeNull();
  });

  it('CCI is positive when close sits above the typical-price mean', () => {
    expect(last(cci(fromCloses(ramp(40)), 20))!).toBeGreaterThan(100);
  });

  it('Stochastic RSI stays within 0..100', () => {
    const out = stochasticRsi(ramp(80).concat(ramp(40).map((v) => v * -1 + 200)));
    for (const v of out.k) if (v !== null) expect(v).toBeGreaterThanOrEqual(0);
    for (const v of out.k) if (v !== null) expect(v).toBeLessThanOrEqual(100);
  });
});

describe('volume indicators', () => {
  it('OBV sums volume on up closes, subtracts on down closes and ignores unchanged closes', () => {
    const candles = fromCloses([10, 11, 11, 10, 12], 50);
    const out = obv(candles);
    // 0, +50, +0, -50, +50
    expect(out).toEqual([0, 50, 50, 0, 50]);
  });

  it('VWAP of a single candle is its typical price', () => {
    const candles: Candle[] = [{ time: 0, open: 10, high: 12, low: 8, close: 11, volume: 5 }];
    expect(last(vwap(candles))!).toBeCloseTo((12 + 8 + 11) / 3, 10);
  });

  it('VWAP weights by volume', () => {
    const candles: Candle[] = [
      { time: 0, open: 10, high: 10, low: 10, close: 10, volume: 1 },
      { time: 60, open: 20, high: 20, low: 20, close: 20, volume: 3 },
    ];
    expect(last(vwap(candles))!).toBeCloseTo((10 * 1 + 20 * 3) / 4, 10);
  });

  it('volume profile preserves total volume across bins and finds the point of control', () => {
    const candles = fromCloses(ramp(30), 100, 2);
    const profile = volumeProfile(candles, 10);
    const total = profile.reduce((a, b) => a + b.volume, 0);
    expect(total).toBeCloseTo(30 * 100, 6);
    const poc = pointOfControl(profile);
    expect(poc).not.toBeNull();
    expect(poc!).toBeGreaterThanOrEqual(99);
    expect(poc!).toBeLessThanOrEqual(131);
  });
});

describe('warm-up and look-ahead discipline', () => {
  it('every series is null before its warm-up and defined after', () => {
    const set = computeIndicators(fromCloses(ramp(250)));
    expect(set.ema200[198]).toBeNull();
    expect(set.ema200[199]).not.toBeNull();
    expect(set.sma200[199]).not.toBeNull();
    expect(set.rsi[13]).toBeNull();
    expect(set.rsi[14]).not.toBeNull();
  });

  it('a value at index i never changes when later candles are appended', () => {
    const base = fromCloses(ramp(60));
    const extended = fromCloses(ramp(90));
    const a = computeIndicators(base);
    const b = computeIndicators(extended);
    for (let i = 0; i < base.length; i += 1) {
      expect(b.rsi[i]).toBe(a.rsi[i]);
      expect(b.macd.macd[i]).toBe(a.macd.macd[i]);
      expect(b.atr[i]).toBe(a.atr[i]);
      expect(b.ema20[i]).toBe(a.ema20[i]);
    }
  });
});
