/**
 * Market season (DEX AI 2.0): SOL's own 24 h move sets how brave the hunters may
 * be. One simple, tested rule: in a caution season (SOL down 5% or more in
 * 24 h) the trial lane closes and only Istimewa candidates and clean P6 entries
 * may trade. The reading is cached in job_state and refreshed at most every
 * 15 minutes from the DexScreener client the scanner already holds, so the
 * season never becomes its own polling loop. Unknown is reported as unknown
 * and is NOT caution: a data outage must not silently change strategy.
 */
import type { Db } from '../db/client.js';
import type { DexScreenerClient } from '../market-data/dexscreener.js';
import { pickBestPair } from '../market-data/normalize.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const CAUTION_SOL_H24_PCT = -5;
const SEASON_TTL_MS = 15 * 60_000;

export interface Season {
  label: string;
  solChangeH24: number | null;
  caution: boolean;
  checkedAt: string | null;
}

export function seasonFromChange(solChangeH24: number | null, checkedAt: string | null = null): Season {
  if (solChangeH24 === null || !Number.isFinite(solChangeH24)) {
    return { label: 'Unknown', solChangeH24: null, caution: false, checkedAt };
  }
  const change = Math.round(solChangeH24 * 100) / 100;
  if (change <= CAUTION_SOL_H24_PCT) return { label: 'Caution', solChangeH24: change, caution: true, checkedAt };
  if (change >= 3) return { label: 'Bright', solChangeH24: change, caution: false, checkedAt };
  return { label: 'Normal', solChangeH24: change, caution: false, checkedAt };
}

export function readSeason(db: Db): Season {
  const row = db.prepare(`SELECT value_json FROM job_state WHERE key = 'season'`).get() as
    | { value_json: string }
    | undefined;
  if (!row) return seasonFromChange(null);
  try {
    const parsed = JSON.parse(row.value_json) as { solChangeH24?: unknown; checkedAt?: unknown };
    return seasonFromChange(
      typeof parsed.solChangeH24 === 'number' ? parsed.solChangeH24 : null,
      typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null,
    );
  } catch {
    return seasonFromChange(null);
  }
}

/** Refresh when stale; any failure keeps the previous reading and says so by its age. */
export async function refreshSeason(db: Db, market: DexScreenerClient, now = new Date()): Promise<Season> {
  const current = readSeason(db);
  if (current.checkedAt && now.getTime() - Date.parse(current.checkedAt) < SEASON_TTL_MS) return current;
  try {
    const pairs = await market.pairsForMints([SOL_MINT]);
    const best = pickBestPair(pairs, SOL_MINT, now.getTime());
    if (!best || best.chgH24 === null) return current;
    const season = seasonFromChange(best.chgH24, now.toISOString());
    db.prepare(
      `INSERT INTO job_state (key, value_json, updated_at) VALUES ('season', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify({ solChangeH24: season.solChangeH24, checkedAt: season.checkedAt }), now.toISOString());
    return season;
  } catch {
    return current;
  }
}
