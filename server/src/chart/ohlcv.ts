import { TIMEFRAME_META, expectedBuckets } from './timeframes.js';
import type { Candle, DataQuality, Timeframe } from './types.js';

export interface ValidationOptions {
  nowMs: number;
  /** Extra allowance on top of one bar before the newest candle counts as stale. */
  staleAllowanceSeconds?: number;
  /** A candle whose close moves more than this from the previous close is flagged (not dropped). */
  outlierPct?: number;
  /** Maximum tolerated share of missing buckets before the series is unusable. */
  maxMissingPct?: number;
  /** Provider name for a live fetch, `name:stored` for a stored-candle fallback. */
  source?: string;
  /** Fewer candles than this cannot warm up the indicators, so the series is not usable. */
  minCandles?: number;
}

const BASE: Required<Omit<ValidationOptions, 'nowMs' | 'source'>> = {
  staleAllowanceSeconds: 120,
  outlierPct: 60,
  maxMissingPct: 0.25,
  minCandles: 30,
};

function isFinitePositive(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/**
 * Reject a candle that cannot be real: non-finite, non-positive prices, a high below the body, a low
 * above it, or a negative volume. Nothing is repaired — an invalid candle is returned to the caller
 * as rejected so it is visible, never silently patched.
 */
export function isValidCandle(c: Candle): boolean {
  if (!Number.isFinite(c.time) || c.time <= 0) return false;
  if (!isFinitePositive(c.open) || !isFinitePositive(c.high) || !isFinitePositive(c.low) || !isFinitePositive(c.close)) return false;
  if (c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close)) return false;
  if (c.high < c.low) return false;
  if (!Number.isFinite(c.volume) || c.volume < 0) return false;
  return true;
}

export interface SanitizedSeries {
  candles: Candle[];
  rejected: number;
  duplicatesDropped: number;
}

/** Deduplicate by bucket (last write wins), drop invalid bars, sort oldest-first. */
export function sanitize(raw: Candle[], tf: Timeframe): SanitizedSeries {
  const byTime = new Map<number, Candle>();
  let rejected = 0;
  let duplicatesDropped = 0;
  for (const c of raw) {
    if (!isValidCandle(c)) {
      rejected += 1;
      continue;
    }
    const bucket = Math.floor(c.time / TIMEFRAME_META[tf].seconds) * TIMEFRAME_META[tf].seconds;
    if (byTime.has(bucket)) duplicatesDropped += 1;
    byTime.set(bucket, { ...c, time: bucket });
  }
  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  return { candles, rejected, duplicatesDropped };
}

/**
 * Data quality for one timeframe. Reports what is missing and what is suspicious; it never fills a
 * gap with an invented price.
 */
export function assessQuality(candles: Candle[], tf: Timeframe, options: ValidationOptions): DataQuality {
  const opts = { ...BASE, ...options };
  const notes: string[] = [];
  if (candles.length === 0) {
    return {
      timeframe: tf,
      count: 0,
      expected: 0,
      missing: [],
      duplicates: 0,
      outliers: [],
      staleSeconds: null,
      stale: true,
      completeness: 0,
      usable: false,
      notes: ['No candles returned by the provider.'],
      source: opts.source ?? '',
    };
  }

  const size = TIMEFRAME_META[tf].seconds;
  const first = candles[0]!.time;
  const last = candles[candles.length - 1]!.time;
  const expected = expectedBuckets(first, last, tf);
  const present = new Set(candles.map((c) => c.time));
  const missing: number[] = [];
  for (let t = first; t <= last; t += size) if (!present.has(t)) missing.push(t);

  const outliers: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const prev = candles[i - 1]!.close;
    const cur = candles[i]!;
    if (prev <= 0) continue;
    const move = Math.abs((cur.close - prev) / prev) * 100;
    if (move > opts.outlierPct) outliers.push(cur.time);
  }
  if (outliers.length) notes.push(`${outliers.length} bar(s) moved more than ${opts.outlierPct}% from the previous close and were flagged as possible outliers (kept, not repaired).`);

  const nowSec = Math.floor(opts.nowMs / 1000);
  const newestClose = last + size;
  const staleSeconds = Math.max(0, nowSec - newestClose);
  const stale = staleSeconds > size + opts.staleAllowanceSeconds;
  if (stale) notes.push(`Newest completed candle closed ${Math.round(staleSeconds / 60)} min ago; data is stale for this timeframe.`);

  const completeness = expected > 0 ? (expected - missing.length) / expected : 0;
  const missingPct = expected > 0 ? missing.length / expected : 1;
  if (missing.length) notes.push(`${missing.length} of ${expected} expected ${tf} buckets are missing (${(missingPct * 100).toFixed(1)}%). Missing bars are never filled with invented prices.`);

  if (candles.length < opts.minCandles) {
    notes.push(
      `Only ${candles.length} candles; at least ${opts.minCandles} are needed before indicators have warmed up, so no signal is scored from this timeframe.`,
    );
  }
  const usable = !stale && missingPct <= opts.maxMissingPct && candles.length >= opts.minCandles;
  return {
    timeframe: tf,
    count: candles.length,
    expected,
    missing,
    duplicates: 0,
    outliers,
    staleSeconds,
    stale,
    completeness,
    usable,
    notes,
    source: opts.source ?? '',
  };
}
