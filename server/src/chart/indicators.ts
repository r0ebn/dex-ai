import type { Candle } from './types.js';

/**
 * Technical indicators. Pure functions over oldest-first candles: index i of an output series only
 * ever depends on candles 0..i, so there is no future-data leakage. A value is `null` until the
 * indicator's warm-up period is satisfied — insufficient history is reported, never padded.
 */

export type Series = (number | null)[];

export const PERIODS = {
  emaFast: 9,
  emaMid: 20,
  emaSlow: 50,
  emaLong: 200,
  sma20: 20,
  sma50: 50,
  sma200: 200,
  rsi: 14,
  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,
  stochRsi: 14,
  stochSmooth: 3,
  cci: 20,
  williams: 14,
  bollinger: 20,
  bollingerMult: 2,
  atr: 14,
  adx: 14,
  supertrend: 10,
  supertrendMult: 3,
  volumeSma: 20,
} satisfies Record<string, number>;

export function last(series: Series): number | null {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const v = series[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v as number;
  }
  return null;
}

export function at(series: Series, i: number): number | null {
  const v = series[i];
  return v === null || v === undefined || !Number.isFinite(v) ? null : (v as number);
}

/** The four-EMA stack every consumer scores against, resolved through the configured periods. */
export interface EmaStack {
  fast: number | null;
  mid: number | null;
  slow: number | null;
  long: number | null;
}

/** Bars needed before the stack's first two members (and the trend vote) exist. */
export const EMA_STACK_WARMUP = PERIODS.emaMid;

export function emaStackAt(set: IndicatorSet, i: number): EmaStack {
  return { fast: at(set.ema9, i), mid: at(set.ema20, i), slow: at(set.ema50, i), long: at(set.ema200, i) };
}

export function lastEmaStack(set: IndicatorSet): EmaStack {
  return { fast: last(set.ema9), mid: last(set.ema20), slow: last(set.ema50), long: last(set.ema200) };
}

export function sma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** EMA seeded with the SMA of the first `period` values, then the recursive form. */
export function ema(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = 0;
  for (let i = 0; i < period; i += 1) prev += values[i]!;
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i += 1) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** EMA over a series that may begin with nulls (e.g. MACD line into its signal). */
export function emaOfSeries(values: Series, period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  const start = values.findIndex((v) => v !== null);
  if (start < 0 || period <= 0) return out;
  const dense: number[] = [];
  for (let i = start; i < values.length; i += 1) {
    const v = values[i];
    dense.push(v === null ? Number.NaN : (v as number));
  }
  // Skip any interior nulls by carrying the previous value forward: an EMA is a smoothed state, so
  // a hole must not reset the recursion.
  const cleaned: number[] = [];
  let carry: number | null = null;
  for (const v of dense) {
    if (Number.isFinite(v)) carry = v as number;
    cleaned.push(carry as number);
  }
  const computed = ema(cleaned, period);
  for (let i = 0; i < computed.length; i += 1) out[start + i] = computed[i] ?? null;
  return out;
}

/** Wilder's smoothing: seeded with the simple mean of the first `period` values. */
export function wilder(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (values.length < period || period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i]!;
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i += 1) {
    prev = (prev * (period - 1) + values[i]!) / period;
    out[i] = prev;
  }
  return out;
}

export interface RsiOptions {
  /** When both average gain and loss are zero, RSI is undefined; this is reported instead. */
  flatValue?: number;
}

export function rsi(closes: number[], period = PERIODS.rsi, opts: RsiOptions = {}): Series {
  const flat = opts.flatValue ?? 50;
  const out: Series = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  const gains: number[] = [0];
  const losses: number[] = [0];
  for (let i = 1; i < closes.length; i += 1) {
    const diff = closes[i]! - closes[i - 1]!;
    gains.push(Math.max(0, diff));
    losses.push(Math.max(0, -diff));
  }
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i += 1) {
    avgGain += gains[i]!;
    avgLoss += losses[i]!;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = rsiFrom(avgGain, avgLoss, flat);
  for (let i = period + 1; i < closes.length; i += 1) {
    avgGain = (avgGain * (period - 1) + gains[i]!) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]!) / period;
    out[i] = rsiFrom(avgGain, avgLoss, flat);
  }
  return out;
}

function rsiFrom(avgGain: number, avgLoss: number, flat: number): number {
  if (avgLoss === 0 && avgGain === 0) return flat;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export interface MacdResult {
  macd: Series;
  signal: Series;
  histogram: Series;
}

export function macd(
  closes: number[],
  fast = PERIODS.macdFast,
  slow = PERIODS.macdSlow,
  signalPeriod = PERIODS.macdSignal,
): MacdResult {
  const fastLine = ema(closes, fast);
  const slowLine = ema(closes, slow);
  const macdLine: Series = closes.map((_, i) => {
    const f = at(fastLine, i);
    const s = at(slowLine, i);
    return f === null || s === null ? null : f - s;
  });
  const signal = emaOfSeries(macdLine, signalPeriod);
  const histogram = macdLine.map((m, i) => {
    const s = at(signal, i);
    return m === null || s === null ? null : m - s;
  });
  return { macd: macdLine, signal, histogram };
}

export interface StochRsiResult {
  k: Series;
  d: Series;
  raw: Series;
}

export function stochasticRsi(
  closes: number[],
  rsiPeriod = PERIODS.stochRsi,
  stochPeriod = PERIODS.stochRsi,
  smoothK = PERIODS.stochSmooth,
  smoothD = PERIODS.stochSmooth,
): StochRsiResult {
  const rsiSeries = rsi(closes, rsiPeriod);
  const raw: Series = new Array(closes.length).fill(null);
  for (let i = 0; i < rsiSeries.length; i += 1) {
    if (i < rsiPeriod + stochPeriod - 1) continue;
    const window = rsiSeries.slice(i - stochPeriod + 1, i + 1);
    if (window.some((v) => v === null)) continue;
    const nums = window as number[];
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    raw[i] = max === min ? 50 : ((at(rsiSeries, i)! - min) / (max - min)) * 100;
  }
  const k = smaOverSeries(raw, smoothK);
  const d = smaOverSeries(k, smoothD);
  return { k, d, raw };
}

function smaOverSeries(series: Series, period: number): Series {
  const out: Series = new Array(series.length).fill(null);
  for (let i = period - 1; i < series.length; i += 1) {
    const window = series.slice(i - period + 1, i + 1);
    if (window.some((v) => v === null)) continue;
    out[i] = (window as number[]).reduce((a, b) => a + b, 0) / period;
  }
  return out;
}

export function cci(candles: Candle[], period = PERIODS.cci): Series {
  const out: Series = new Array(candles.length).fill(null);
  const tp = candles.map((c) => (c.high + c.low + c.close) / 3);
  for (let i = period - 1; i < candles.length; i += 1) {
    const window = tp.slice(i - period + 1, i + 1);
    const mean = window.reduce((a, b) => a + b, 0) / period;
    const md = window.reduce((a, b) => a + Math.abs(b - mean), 0) / period;
    if (md === 0) continue;
    out[i] = (tp[i]! - mean) / (0.015 * md);
  }
  return out;
}

export function williamsR(candles: Candle[], period = PERIODS.williams): Series {
  const out: Series = new Array(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i += 1) {
    const window = candles.slice(i - period + 1, i + 1);
    const hh = Math.max(...window.map((c) => c.high));
    const ll = Math.min(...window.map((c) => c.low));
    if (hh === ll) continue;
    out[i] = ((hh - candles[i]!.close) / (hh - ll)) * -100;
  }
  return out;
}

export interface BollingerResult {
  middle: Series;
  upper: Series;
  lower: Series;
  width: Series;
}

export function bollinger(
  closes: number[],
  period = PERIODS.bollinger,
  mult = PERIODS.bollingerMult,
): BollingerResult {
  const middle = sma(closes, period);
  const upper: Series = new Array(closes.length).fill(null);
  const lower: Series = new Array(closes.length).fill(null);
  const width: Series = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i += 1) {
    const mid = at(middle, i);
    if (mid === null) continue;
    const window = closes.slice(i - period + 1, i + 1);
    const variance = window.reduce((acc, v) => acc + (v - mid) ** 2, 0) / period;
    const sd = Math.sqrt(variance);
    upper[i] = mid + mult * sd;
    lower[i] = mid - mult * sd;
    width[i] = mid === 0 ? null : ((upper[i]! - lower[i]!) / mid) * 100;
  }
  return { middle, upper, lower, width };
}

export function trueRange(candles: Candle[]): number[] {
  return candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prev = candles[i - 1]!.close;
    return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
  });
}

export function atr(candles: Candle[], period = PERIODS.atr): Series {
  return wilder(trueRange(candles), period);
}

export interface AdxResult {
  adx: Series;
  plusDi: Series;
  minusDi: Series;
}

export function adx(candles: Candle[], period = PERIODS.adx): AdxResult {
  const n = candles.length;
  const empty: Series = new Array(n).fill(null);
  if (n < period * 2 + 1) return { adx: empty, plusDi: [...empty], minusDi: [...empty] };

  const plusDm: number[] = [0];
  const minusDm: number[] = [0];
  for (let i = 1; i < n; i += 1) {
    const up = candles[i]!.high - candles[i - 1]!.high;
    const down = candles[i - 1]!.low - candles[i]!.low;
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }
  const trSmooth = wilder(trueRange(candles), period);
  const plusSmooth = wilder(plusDm, period);
  const minusSmooth = wilder(minusDm, period);

  const plusDi: Series = new Array(n).fill(null);
  const minusDi: Series = new Array(n).fill(null);
  const dx: number[] = [];
  const dxIndex: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const tr = at(trSmooth, i);
    const p = at(plusSmooth, i);
    const m = at(minusSmooth, i);
    if (tr === null || p === null || m === null || tr === 0) continue;
    const pdi = (100 * p) / tr;
    const mdi = (100 * m) / tr;
    plusDi[i] = pdi;
    minusDi[i] = mdi;
    const sum = pdi + mdi;
    if (sum > 0) {
      dx.push((100 * Math.abs(pdi - mdi)) / sum);
      dxIndex.push(i);
    }
  }
  const adxSeries: Series = new Array(n).fill(null);
  if (dx.length >= period) {
    const smoothed = wilder(dx, period);
    for (let j = 0; j < dxIndex.length; j += 1) {
      const v = smoothed[j];
      if (v !== null && v !== undefined) adxSeries[dxIndex[j]!] = v;
    }
  }
  return { adx: adxSeries, plusDi, minusDi };
}

export interface SupertrendResult {
  line: Series;
  /** 1 = bullish (price above the line), -1 = bearish. */
  direction: Series;
}

export function supertrend(
  candles: Candle[],
  period = PERIODS.supertrend,
  mult = PERIODS.supertrendMult,
): SupertrendResult {
  const n = candles.length;
  const atrSeries = atr(candles, period);
  const line: Series = new Array(n).fill(null);
  const direction: Series = new Array(n).fill(null);

  let finalUpper = 0;
  let finalLower = 0;
  let band = 0;
  let dir = -1;
  let started = false;

  for (let i = 0; i < n; i += 1) {
    const a = at(atrSeries, i);
    if (a === null) continue;
    const hl2 = (candles[i]!.high + candles[i]!.low) / 2;
    const basicUpper = hl2 + mult * a;
    const basicLower = hl2 - mult * a;

    if (!started) {
      finalUpper = basicUpper;
      finalLower = basicLower;
      // At the first computable bar the trend is undecided; start bearish at the upper band, which
      // the next bar flips on the standard rule.
      band = basicUpper;
      dir = -1;
      started = true;
    } else {
      const prevClose = candles[i - 1]!.close;
      finalUpper = basicUpper < finalUpper || prevClose > finalUpper ? basicUpper : finalUpper;
      finalLower = basicLower > finalLower || prevClose < finalLower ? basicLower : finalLower;
      if (dir === 1) {
        band = candles[i]!.close >= finalLower ? finalLower : finalUpper;
        dir = candles[i]!.close >= finalLower ? 1 : -1;
      } else {
        band = candles[i]!.close <= finalUpper ? finalUpper : finalLower;
        dir = candles[i]!.close <= finalUpper ? -1 : 1;
      }
    }
    line[i] = band;
    direction[i] = dir;
  }
  return { line, direction };
}

export function obv(candles: Candle[]): Series {
  const out: Series = new Array(candles.length).fill(null);
  let acc = 0;
  for (let i = 0; i < candles.length; i += 1) {
    if (i > 0) {
      const diff = candles[i]!.close - candles[i - 1]!.close;
      acc += diff > 0 ? candles[i]!.volume : diff < 0 ? -candles[i]!.volume : 0;
    }
    out[i] = acc;
  }
  return out;
}

/** Session VWAP over the supplied window, anchored at its first candle (typical price weighting). */
export function vwap(candles: Candle[]): Series {
  const out: Series = new Array(candles.length).fill(null);
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i]!;
    const typical = (c.high + c.low + c.close) / 3;
    pv += typical * c.volume;
    vol += c.volume;
    out[i] = vol > 0 ? pv / vol : typical;
  }
  return out;
}

export function barWidth(candles: Candle[]): number[] {
  return candles.map((c) => (c.high - c.low > 0 ? (c.high - c.low) : c.close * 1e-9));
}

export interface VolumeProfileBin {
  price: number;
  volume: number;
}

/** Volume-at-price histogram. Bins are equal-width across the window's price range. */
export function volumeProfile(candles: Candle[], bins = 24): VolumeProfileBin[] {
  if (candles.length === 0) return [];
  const high = Math.max(...candles.map((c) => c.high));
  const low = Math.min(...candles.map((c) => c.low));
  if (!(high > low)) return [{ price: high, volume: candles.reduce((a, c) => a + c.volume, 0) }];
  const width = (high - low) / bins;
  const out: VolumeProfileBin[] = Array.from({ length: bins }, (_, i) => ({ price: low + width * (i + 0.5), volume: 0 }));
  for (const c of candles) {
    const typical = (c.high + c.low + c.close) / 3;
    const idx = Math.min(bins - 1, Math.max(0, Math.floor((typical - low) / width)));
    out[idx]!.volume += c.volume;
  }
  return out;
}

/** Point of control: the price of the highest-volume bin. */
export function pointOfControl(profile: VolumeProfileBin[]): number | null {
  if (profile.length === 0) return null;
  return profile.reduce((best, bin) => (bin.volume > best.volume ? bin : best), profile[0]!).price;
}

export interface IndicatorSet {
  closes: number[];
  ema9: Series;
  ema20: Series;
  ema50: Series;
  ema200: Series;
  sma20: Series;
  sma50: Series;
  sma200: Series;
  adx: AdxResult;
  supertrend: SupertrendResult;
  rsi: Series;
  macd: MacdResult;
  stochRsi: StochRsiResult;
  cci: Series;
  williamsR: Series;
  bollinger: BollingerResult;
  atr: Series;
  volumeSma: Series;
  relativeVolume: Series;
  obv: Series;
  vwap: Series;
  profile: VolumeProfileBin[];
}

/** Everything the analysis engine needs, computed once per timeframe (never duplicated downstream). */
export function computeIndicators(candles: Candle[]): IndicatorSet {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const volSma = sma(volumes, PERIODS.volumeSma);
  const relativeVolume = volumes.map((v, i) => {
    const avg = at(volSma, i);
    return avg === null || avg <= 0 ? null : v / avg;
  });
  return {
    closes,
    ema9: ema(closes, PERIODS.emaFast),
    ema20: ema(closes, PERIODS.emaMid),
    ema50: ema(closes, PERIODS.emaSlow),
    ema200: ema(closes, PERIODS.emaLong),
    sma20: sma(closes, PERIODS.sma20),
    sma50: sma(closes, PERIODS.sma50),
    sma200: sma(closes, PERIODS.sma200),
    adx: adx(candles, PERIODS.adx),
    supertrend: supertrend(candles),
    rsi: rsi(closes, PERIODS.rsi),
    macd: macd(closes),
    stochRsi: stochasticRsi(closes),
    cci: cci(candles),
    williamsR: williamsR(candles),
    bollinger: bollinger(closes),
    atr: atr(candles),
    volumeSma: volSma,
    relativeVolume,
    obv: obv(candles),
    vwap: vwap(candles),
    profile: volumeProfile(candles),
  };
}
