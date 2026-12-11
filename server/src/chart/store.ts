import type { Db } from '../db/client.js';
import type { Candle, ChartAnalysis, Timeframe } from './types.js';

/** Candle persistence. Upserts by (pair, timeframe, bucket): a refetch corrects a bar, never duplicates it. */

export interface CandleKey {
  pairAddress: string;
  tokenMint: string;
  timeframe: Timeframe;
}

export interface CandleStore {
  upsert(key: CandleKey, candles: Candle[], source: string): number;
  read(key: CandleKey, limit?: number): Candle[];
  latestBucket(key: CandleKey): number | null;
  count(key: CandleKey): number;
}

export function createCandleStore(db: Db, now: () => Date = () => new Date()): CandleStore {
  const insert = db.prepare(
    `INSERT INTO candles (pair_address, token_mint, timeframe, bucket_start, open, high, low, close, volume_usd, source, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(pair_address, timeframe, bucket_start) DO UPDATE SET
       open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
       volume_usd = excluded.volume_usd, source = excluded.source, fetched_at = excluded.fetched_at`,
  );
  const select = db.prepare(
    `SELECT bucket_start, open, high, low, close, volume_usd FROM candles
     WHERE pair_address = ? AND timeframe = ? ORDER BY bucket_start DESC LIMIT ?`,
  );
  const newest = db.prepare(
    'SELECT MAX(bucket_start) AS t FROM candles WHERE pair_address = ? AND timeframe = ?',
  );
  const tally = db.prepare('SELECT COUNT(*) AS n FROM candles WHERE pair_address = ? AND timeframe = ?');

  return {
    upsert(key, candles, source): number {
      if (candles.length === 0) return 0;
      const fetchedAt = now().toISOString();
      let written = 0;
      const tx = db.transaction(() => {
        for (const c of candles) {
          insert.run(key.pairAddress, key.tokenMint, key.timeframe, c.time, c.open, c.high, c.low, c.close, c.volume, source, fetchedAt);
          written += 1;
        }
      });
      tx();
      return written;
    },

    read(key, limit = 500): Candle[] {
      const rows = select.all(key.pairAddress, key.timeframe, limit) as {
        bucket_start: number;
        open: number;
        high: number;
        low: number;
        close: number;
        volume_usd: number;
      }[];
      return rows
        .map((r) => ({ time: r.bucket_start, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume_usd }))
        .sort((a, b) => a.time - b.time);
    },

    latestBucket(key): number | null {
      const row = newest.get(key.pairAddress, key.timeframe) as { t: number | null } | undefined;
      return row?.t ?? null;
    },

    count(key): number {
      const row = tally.get(key.pairAddress, key.timeframe) as { n: number } | undefined;
      return row?.n ?? 0;
    },
  };
}

export function saveAnalysis(db: Db, analysis: ChartAnalysis): void {
  const payload = JSON.stringify(analysis);
  db.prepare(
    `INSERT INTO chart_analyses (token_mint, symbol, pair_address, analyzed_at, price_usd, score, classification, timeframe_agreement, conflict, engine_version, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    analysis.mint,
    analysis.symbol,
    analysis.pairAddress,
    analysis.analyzedAt,
    analysis.priceUsd,
    analysis.score,
    analysis.classification,
    analysis.multiTimeframe.agreement,
    analysis.multiTimeframe.conflict ? 1 : 0,
    analysis.version,
    payload,
  );
  db.prepare(
    `INSERT INTO chart_latest (token_mint, analyzed_at, classification, score, payload_json) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(token_mint) DO UPDATE SET analyzed_at = excluded.analyzed_at, classification = excluded.classification,
       score = excluded.score, payload_json = excluded.payload_json`,
  ).run(analysis.mint, analysis.analyzedAt, analysis.classification, analysis.score, payload);
}

export function latestAnalysis(db: Db, mint: string): ChartAnalysis | null {
  const row = db.prepare('SELECT payload_json FROM chart_latest WHERE token_mint = ?').get(mint) as
    | { payload_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as ChartAnalysis;
  } catch {
    return null;
  }
}

export function recentAnalyses(db: Db, limit = 20): ChartAnalysis[] {
  const rows = db
    .prepare('SELECT payload_json FROM chart_analyses ORDER BY analyzed_at DESC, id DESC LIMIT ?')
    .all(limit) as { payload_json: string }[];
  const out: ChartAnalysis[] = [];
  for (const row of rows) {
    try {
      out.push(JSON.parse(row.payload_json) as ChartAnalysis);
    } catch {
      // A corrupt historical row must not break the dashboard.
    }
  }
  return out;
}
