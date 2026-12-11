import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { tripBreaker } from './breakers.js';

export interface ReconcileResult {
  at: string;
  abandonedOrders: { id: number; status: string; mode: string }[];
  unconfirmedOrders: number;
  closedPositions: number[];
  duplicatePositionMints: string[];
  warnings: string[];
}

const OPEN_ORDER_STATUSES = ['pending', 'quoted', 'signed', 'sent'];

/**
 * Restart reconciliation. On boot no in-flight request exists any more, so an order left in a
 * non-terminal state has an unknown outcome: paper orders are failed (the ledger write was
 * atomic), live/rehearsal orders are marked unknown and the duplicate_execution breaker trips
 * until the owner checks the chain. A leftover zero-quantity position is closed.
 */
export function reconcileOnBoot({
  db,
  logger,
  now = new Date(),
  staleAfterMinutes = 10,
}: {
  db: Db;
  logger: Logger;
  now?: Date;
  staleAfterMinutes?: number;
}): ReconcileResult {
  const at = now.toISOString();
  const cutoff = new Date(now.getTime() - staleAfterMinutes * 60_000).toISOString();
  const result: ReconcileResult = {
    at,
    abandonedOrders: [],
    unconfirmedOrders: 0,
    closedPositions: [],
    duplicatePositionMints: [],
    warnings: [],
  };

  const placeholders = OPEN_ORDER_STATUSES.map(() => '?').join(', ');
  const stale = db
    .prepare(
      `SELECT id, status, mode FROM orders WHERE status IN (${placeholders}) AND created_at < ? ORDER BY id ASC`,
    )
    .all(...OPEN_ORDER_STATUSES, cutoff) as { id: number; status: string; mode: string }[];

  const fail = db.prepare(
    `UPDATE orders SET status = ?, updated_at = ?, error = ? WHERE id = ? AND status = ?`,
  );
  const liveUnknown: number[] = [];
  for (const order of stale) {
    const live = order.mode !== 'paper';
    const next = live ? 'unknown' : 'failed';
    const error = live
      ? 'RECONCILED_ON_RESTART: outcome unknown; verify on chain before retrying'
      : 'RECONCILED_ON_RESTART: paper order did not complete';
    const info = fail.run(next, at, error, order.id, order.status);
    if (info.changes > 0) {
      result.abandonedOrders.push({ id: order.id, status: order.status, mode: order.mode });
      if (live) liveUnknown.push(order.id);
    }
  }

  if (liveUnknown.length > 0) {
    const reason = `Live order outcome unknown after restart: order(s) ${liveUnknown.join(', ')}`;
    db.prepare(
      `INSERT INTO risk_events (created_at, severity, code, message, meta_json) VALUES (?, 'CRITICAL', 'ORDER_OUTCOME_UNKNOWN', ?, ?)`,
    ).run(at, reason, JSON.stringify({ orderIds: liveUnknown }));
    tripBreaker(db, logger, 'duplicate_execution', reason, { orderIds: liveUnknown });
    result.warnings.push(reason);
  }

  const unconfirmed = db
    .prepare(`SELECT COUNT(*) AS n FROM orders WHERE status = 'unconfirmed' AND created_at < ?`)
    .get(cutoff) as { n: number };
  result.unconfirmedOrders = unconfirmed.n;
  if (unconfirmed.n > 0) {
    result.warnings.push(`${unconfirmed.n} unconfirmed order(s) need on-chain verification`);
  }

  const zeroQty = db
    .prepare(`SELECT id, token_mint FROM positions WHERE state = 'open' AND qty_remaining <= 0.0000001`)
    .all() as { id: number; token_mint: string }[];
  const close = db.prepare(
    `UPDATE positions SET state = 'closed', closed_at = ?, exit_reason = COALESCE(exit_reason, 'reconciled'), last_checked_at = ? WHERE id = ?`,
  );
  for (const pos of zeroQty) {
    if (close.run(at, at, pos.id).changes > 0) result.closedPositions.push(pos.id);
  }

  const duplicates = db
    .prepare(
      `SELECT token_mint, COUNT(*) AS n FROM positions WHERE state = 'open' GROUP BY token_mint, mode HAVING n > 1`,
    )
    .all() as { token_mint: string; n: number }[];
  if (duplicates.length > 0) {
    result.duplicatePositionMints = duplicates.map((d) => d.token_mint);
    const reason = `Duplicate open positions for ${duplicates.length} token(s) detected on restart`;
    db.prepare(
      `INSERT INTO risk_events (created_at, severity, code, message, meta_json) VALUES (?, 'HIGH', 'RECONCILE_DUPLICATE_POSITIONS', ?, ?)`,
    ).run(at, reason, JSON.stringify({ mints: result.duplicatePositionMints }));
    tripBreaker(db, logger, 'duplicate_execution', reason, { mints: result.duplicatePositionMints });
    result.warnings.push(reason);
  }

  db.prepare(
    `INSERT INTO job_state (key, value_json, updated_at) VALUES ('reconciliation', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(result), at);

  if (result.abandonedOrders.length || result.closedPositions.length || result.warnings.length) {
    logger.warn('safety', 'Restart reconciliation found inconsistencies', {
      abandonedOrders: result.abandonedOrders.length,
      closedPositions: result.closedPositions.length,
      warnings: result.warnings,
    });
  } else {
    logger.info('safety', 'Restart reconciliation clean');
  }
  return result;
}

export function readReconcileResult(db: Db): ReconcileResult | null {
  const row = db.prepare(`SELECT value_json FROM job_state WHERE key = 'reconciliation'`).get() as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as ReconcileResult;
  } catch {
    return null;
  }
}
