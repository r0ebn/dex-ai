import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { getSettings, setSetting } from '../db/seed.js';
import { executePaperSell } from '../execution/paper.js';
import { markPriceFor } from '../positions/lifecycle.js';
import { resetBreaker, tripBreaker, openBreakers } from './breakers.js';

export interface EmergencyOptions {
  actor: string;
  reason?: string;
  /** Close every open paper position at its last mark. Off unless the owner asks. */
  liquidate?: boolean;
}

export interface EmergencyResult {
  paused: boolean;
  tripped: string[];
  liquidated: {
    positionId: number;
    mint: string;
    symbol: string | null;
    ok: boolean;
    reason: string | null;
    realizedPnlUsd: number | null;
  }[];
  errors: string[];
  reason: string;
}

/**
 * Emergency stop is deliberately one-way and fail-closed: it pauses scanning, trips the
 * emergency breaker and records a CRITICAL risk event in one transaction-free sequence.
 * Liquidation is opt-in because forcing a sale is itself a market decision.
 */
export async function emergencyStop(
  { db, logger }: { db: Db; logger: Logger },
  opts: EmergencyOptions,
): Promise<EmergencyResult> {
  const reason = (opts.reason ?? 'Emergency stop requested').slice(0, 300);
  const tripped: string[] = [];

  setSetting(db, 'system_paused', true);
  if (tripBreaker(db, logger, 'emergency_stop', `${reason} (by ${opts.actor})`, { actor: opts.actor })) {
    tripped.push('emergency_stop');
  }

  db.prepare(
    `INSERT INTO system_logs (created_at, level, scope, message, meta_json) VALUES (?, 'warn', 'audit', ?, ?)`,
  ).run(new Date().toISOString(), `Emergency stop by ${opts.actor}`, JSON.stringify({ reason, liquidate: opts.liquidate === true }));

  const result: EmergencyResult = { paused: true, tripped, liquidated: [], errors: [], reason };

  if (opts.liquidate) {
    const settings = getSettings(db);
    const open = db
      .prepare(`SELECT * FROM positions WHERE state = 'open' AND mode = 'paper' ORDER BY id ASC`)
      .all() as {
      id: number;
      token_mint: string;
      symbol: string | null;
      entry_price: number;
      last_price: number | null;
      last_liquidity_usd: number | null;
    }[];
    for (const pos of open) {
      const mark = markPriceFor(db, pos.token_mint);
      const price = mark?.priceUsd ?? pos.last_price ?? pos.entry_price;
      try {
        const fill = await executePaperSell(
          { db, settings },
          {
            positionId: pos.id,
            reason: 'emergency_stop',
            markPrice: price,
            liquidityUsd: mark?.liquidityUsd ?? pos.last_liquidity_usd,
            idempotencyKey: `paper:sell:${pos.id}:emergency_stop`,
          },
        );
        result.liquidated.push({
          positionId: pos.id,
          mint: pos.token_mint,
          symbol: pos.symbol,
          ok: fill.ok || fill.duplicate,
          reason: fill.reason,
          realizedPnlUsd: fill.realizedPnlUsd,
        });
      } catch (err) {
        result.errors.push(`position ${pos.id}: ${String(err)}`);
      }
    }
  }

  logger.warn('safety', `Emergency stop engaged by ${opts.actor}`, {
    reason,
    liquidated: result.liquidated.length,
    errors: result.errors.length ? result.errors : undefined,
  });
  return result;
}

export interface ResumeResult {
  paused: boolean;
  resetEmergencyBreaker: boolean;
  stillBlocked: { key: string; reason: string | null }[];
}

/** Re-enables scanning and clears the emergency breaker. Other open breakers stay open. */
export function resumeTrading(
  { db, logger }: { db: Db; logger: Logger },
  actor: string,
): ResumeResult {
  setSetting(db, 'system_paused', false);
  const resetEmergencyBreaker = resetBreaker(db, logger, 'emergency_stop', actor);
  db.prepare(
    `INSERT INTO system_logs (created_at, level, scope, message, meta_json) VALUES (?, 'warn', 'audit', ?, ?)`,
  ).run(new Date().toISOString(), `Trading resumed by ${actor}`, JSON.stringify({ resetEmergencyBreaker }));
  const stillBlocked = openBreakers(db).map((b) => ({ key: b.key, reason: b.reason }));
  logger.warn('safety', `Trading resumed by ${actor}`, { stillBlocked });
  return { paused: false, resetEmergencyBreaker, stillBlocked };
}
