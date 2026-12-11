import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { getSettings } from '../db/seed.js';

/**
 * Circuit breakers are fail-closed: an `open` breaker blocks every new BUY until the owner
 * resets it. Exits keep running, because a breaker must never trap capital.
 *
 * `closed` = normal, `open` = tripped.
 */
export const BREAKER_KEYS = [
  'rpc',
  'market_data',
  'daily_loss',
  'drawdown',
  'duplicate_execution',
  'emergency_stop',
] as const;

export type BreakerKey = (typeof BREAKER_KEYS)[number];

export interface BreakerRow {
  key: string;
  state: string;
  reason: string | null;
  trippedAt: string | null;
  resetAt: string | null;
  updatedAt: string;
}

export function ensureBreakers(db: Db): void {
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO circuit_breakers (key, state, updated_at) VALUES (?, 'closed', ?)`,
  );
  db.transaction(() => {
    for (const key of BREAKER_KEYS) insert.run(key, now);
  })();
}

export function listBreakers(db: Db): BreakerRow[] {
  ensureBreakers(db);
  const rows = db
    .prepare('SELECT key, state, reason, tripped_at, reset_at, updated_at FROM circuit_breakers')
    .all() as {
    key: string;
    state: string;
    reason: string | null;
    tripped_at: string | null;
    reset_at: string | null;
    updated_at: string;
  }[];
  const order = new Map(BREAKER_KEYS.map((key, i) => [key, i]));
  return rows
    .map((r) => ({
      key: r.key,
      state: r.state,
      reason: r.reason,
      trippedAt: r.tripped_at,
      resetAt: r.reset_at,
      updatedAt: r.updated_at,
    }))
    .sort((a, b) => (order.get(a.key as BreakerKey) ?? 99) - (order.get(b.key as BreakerKey) ?? 99));
}

export function openBreakers(db: Db): BreakerRow[] {
  return listBreakers(db).filter((b) => b.state !== 'closed');
}

export interface TradingBlock {
  blocked: boolean;
  reasons: { key: string; reason: string | null }[];
}

/**
 * Breakers that may still veto new risk (DEX AI 2.0): the technical guards only.
 * Trading breakers were removed from the default design because positions already carry stop losses:
 * daily_loss and drawdown rows may still exist in an old database, and are still
 * listed, but they never block a trade again and are never tripped automatically.
 * Per-position stop losses, the behaviour brakes and the manual emergency stop
 * are the protection now.
 */
export const TECHNICAL_BREAKERS: ReadonlySet<string> = new Set(['rpc', 'market_data', 'duplicate_execution', 'emergency_stop']);

/** The single authority the executor and scanner ask before opening new risk. */
export function tradingBlock(db: Db): TradingBlock {
  const reasons = openBreakers(db)
    .filter((b) => TECHNICAL_BREAKERS.has(b.key))
    .map((b) => ({ key: b.key, reason: b.reason }));
  return { blocked: reasons.length > 0, reasons };
}

/** Trips a breaker. Returns true only on the closed → open transition (notify once). */
export function tripBreaker(
  db: Db,
  logger: Logger,
  key: BreakerKey,
  reason: string,
  meta: Record<string, unknown> = {},
): boolean {
  ensureBreakers(db);
  const row = db.prepare('SELECT state FROM circuit_breakers WHERE key = ?').get(key) as
    | { state: string }
    | undefined;
  if (!row || row.state !== 'closed') return false;
  const at = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `UPDATE circuit_breakers SET state = 'open', reason = ?, tripped_at = ?, reset_at = NULL, updated_at = ? WHERE key = ?`,
    ).run(reason, at, at, key);
    db.prepare(
      `INSERT INTO risk_events (created_at, severity, code, message, meta_json)
       VALUES (?, 'CRITICAL', ?, ?, ?)`,
    ).run(at, `BREAKER_${key.toUpperCase()}`, reason, JSON.stringify(meta));
  })();
  logger.warn('safety', `Circuit breaker ${key} tripped: ${reason}`, meta);
  return true;
}

/** Owner reset. Only closed manually: an open breaker is never cleared by market noise. */
export function resetBreaker(db: Db, logger: Logger, key: string, actor: string): boolean {
  ensureBreakers(db);
  if (!BREAKER_KEYS.includes(key as BreakerKey)) return false;
  const at = new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE circuit_breakers SET state = 'closed', reset_at = ?, updated_at = ? WHERE key = ? AND state != 'closed'`,
    )
    .run(at, at, key);
  if (info.changes > 0) {
    db.prepare(
      `INSERT INTO system_logs (created_at, level, scope, message, meta_json) VALUES (?, 'info', 'audit', ?, ?)`,
    ).run(at, `Circuit breaker ${key} reset by ${actor}`, JSON.stringify({ key, actor }));
    logger.info('safety', `Circuit breaker ${key} reset by ${actor}`);
  }
  return info.changes > 0;
}

export interface Freshness {
  lastScanAt: string | null;
  latestSnapshotAt: string | null;
  ageSeconds: number | null;
  staleAfterSeconds: number;
  stale: boolean;
}

/**
 * Stale-data stop: when the newest market observation is older than three scan intervals we have
 * no basis for a price, so the scanner must not open risk. Missing data counts as stale.
 */
export function freshness(db: Db, settings: Record<string, unknown>, nowMs = Date.now()): Freshness {
  const interval = Math.max(30, Number(settings.scan_interval_seconds ?? 180));
  const staleAfterSeconds = Math.max(interval * 3, 600);
  const stateRow = db.prepare(`SELECT value_json FROM job_state WHERE key = 'scanner'`).get() as
    | { value_json: string }
    | undefined;
  let lastScanAt: string | null = null;
  if (stateRow) {
    try {
      const parsed = JSON.parse(stateRow.value_json) as { lastScanAt?: unknown };
      lastScanAt = typeof parsed.lastScanAt === 'string' ? parsed.lastScanAt : null;
    } catch {
      lastScanAt = null;
    }
  }
  const snap = db
    .prepare('SELECT MAX(captured_at) AS at FROM market_snapshots')
    .get() as { at: string | null } | undefined;
  const latestSnapshotAt = snap?.at ?? null;
  const candidates = [lastScanAt, latestSnapshotAt]
    .filter((v): v is string => Boolean(v))
    .map((v) => Date.parse(v))
    .filter((v) => Number.isFinite(v));
  const newest = candidates.length ? Math.max(...candidates) : null;
  if (newest === null) {
    return { lastScanAt, latestSnapshotAt, ageSeconds: null, staleAfterSeconds, stale: true };
  }
  const ageSeconds = Math.max(0, Math.round((nowMs - newest) / 1000));
  return { lastScanAt, latestSnapshotAt, ageSeconds, staleAfterSeconds, stale: ageSeconds > staleAfterSeconds };
}

export interface BreakerEvaluation {
  tripped: { key: BreakerKey; reason: string }[];
  autoClosed: BreakerKey[];
  open: BreakerRow[];
  freshness: Freshness;
}

/**
 * Recomputes the automatic breakers after each scanner tick. Trips are sticky (owner reset),
 * except market_data, which clears itself once a fresh scan lands so a transient blip does not
 * require a manual reset.
 */
export function evaluateBreakers({
  db,
  logger,
  now = new Date(),
}: {
  db: Db;
  logger: Logger;
  now?: Date;
}): BreakerEvaluation {
  const settings = getSettings(db);
  const fresh = freshness(db, settings, now.getTime());
  const tripped: { key: BreakerKey; reason: string }[] = [];
  const autoClosed: BreakerKey[] = [];

  if (fresh.stale) {
    const detail =
      fresh.ageSeconds === null
        ? 'no market data has been collected yet'
        : `newest market observation is ${Math.round(fresh.ageSeconds / 60)} min old (limit ${Math.round(fresh.staleAfterSeconds / 60)} min)`;
    if (tripBreaker(db, logger, 'market_data', `Stale data: ${detail}`, { freshness: fresh })) {
      tripped.push({ key: 'market_data', reason: detail });
    }
  } else {
    const open = db.prepare(`SELECT state FROM circuit_breakers WHERE key = 'market_data'`).get() as
      | { state: string }
      | undefined;
    if (open?.state !== 'closed') {
      resetBreaker(db, logger, 'market_data', 'system: fresh scan');
      autoClosed.push('market_data');
    }
  }

  // daily_loss / drawdown are deliberately not evaluated any more (see
  // TECHNICAL_BREAKERS). Stale data is the only automatic trip left.

  return { tripped, autoClosed, open: openBreakers(db), freshness: fresh };
}
