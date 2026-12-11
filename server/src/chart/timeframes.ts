import { TIMEFRAMES, type Candle, type Timeframe, type TimeframeMeta } from './types.js';

export const TIMEFRAME_META: Record<Timeframe, TimeframeMeta> = {
  '1m': { tf: '1m', seconds: 60, unit: 'minute', aggregate: 1 },
  '5m': { tf: '5m', seconds: 300, unit: 'minute', aggregate: 5 },
  '15m': { tf: '15m', seconds: 900, unit: 'minute', aggregate: 15 },
  '1h': { tf: '1h', seconds: 3600, unit: 'hour', aggregate: 1 },
  '4h': { tf: '4h', seconds: 14_400, unit: 'hour', aggregate: 4 },
  '1d': { tf: '1d', seconds: 86_400, unit: 'day', aggregate: 1 },
};

export function isTimeframe(value: unknown): value is Timeframe {
  return typeof value === 'string' && (TIMEFRAMES as readonly string[]).includes(value);
}

/** Bucket open for an epoch-second timestamp, floored to the timeframe in UTC. */
export function bucketStart(epochSeconds: number, tf: Timeframe): number {
  const size = TIMEFRAME_META[tf].seconds;
  return Math.floor(epochSeconds / size) * size;
}

/**
 * A bucket is only complete once the clock has passed its close. The returned candles exclude the
 * in-progress bar so indicators never see a partially formed candle (no future-data leakage, no
 * repainting).
 */
export function completedOnly<T extends { time: number }>(candles: T[], tf: Timeframe, nowMs: number): T[] {
  const size = TIMEFRAME_META[tf].seconds;
  const cutoff = Math.floor(nowMs / 1000 / size) * size;
  return candles.filter((c) => c.time + size <= cutoff);
}

/** Aggregate finer candles into a coarser timeframe. Input must be sorted oldest-first. */
export function aggregateCandles(
  candles: Candle[],
  tf: Timeframe,
): Candle[] {
  const out: Candle[] = [];
  for (const c of candles) {
    const start = bucketStart(c.time, tf);
    const last = out[out.length - 1];
    if (!last || last.time !== start) {
      out.push({ time: start, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
      continue;
    }
    last.high = Math.max(last.high, c.high);
    last.low = Math.min(last.low, c.low);
    last.close = c.close;
    last.volume += c.volume;
  }
  return out;
}

/** Expected bucket count between two completed candles, inclusive. */
export function expectedBuckets(first: number, last: number, tf: Timeframe): number {
  const size = TIMEFRAME_META[tf].seconds;
  if (last < first) return 0;
  return Math.floor((last - first) / size) + 1;
}
