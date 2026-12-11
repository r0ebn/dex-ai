/**
 * Shadow mode and replay (DEX AI 2.0). A refused candidate is kept with the
 * price and signals at refusal time, and its fate is updated from prices the
 * scanner already collected — no new expensive calls, no orders, ever. This is
 * how the gates earn or lose their strictness at the weekly review: from what
 * the refused coins actually did, not from opinion.
 *
 * Replay is read-only over our own decisions and snapshots. Bias note, stated
 * in every result: only coins the scanner happened to see again have an
 * outcome, survivors are over-represented, and a paper fill would have paid
 * slippage and fees these raw price moves do not.
 */
import type { Db } from '../db/client.js';

export interface ShadowInput {
  mint: string;
  pairAddress: string | null;
  symbol: string | null;
  strategyKey: string | null;
  reason: string;
  priceUsd: number | null;
  score: number | null;
  signals: Record<string, unknown> | null;
}

/** Record a refusal, at most once per mint+reason per six hours so loops cannot flood it. */
export function recordShadow(db: Db, input: ShadowInput, now = new Date()): boolean {
  const since = new Date(now.getTime() - 6 * 3_600_000).toISOString();
  const existing = db
    .prepare(`SELECT 1 FROM shadow_candidates WHERE token_mint = ? AND reason = ? AND created_at >= ? LIMIT 1`)
    .get(input.mint, input.reason, since);
  if (existing) return false;
  db.prepare(
    `INSERT INTO shadow_candidates (created_at, token_mint, pair_address, symbol, strategy_key, reason, price_usd, score, signals_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    now.toISOString(),
    input.mint,
    input.pairAddress,
    input.symbol,
    input.strategyKey,
    input.reason,
    input.priceUsd,
    input.score,
    input.signals ? JSON.stringify(input.signals) : null,
  );
  return true;
}

/** Mark every recent shadow row to the newest snapshot price already in the database. */
export function updateShadowOutcomes(db: Db, now = new Date()): number {
  const since = new Date(now.getTime() - 14 * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT s.id, s.price_usd,
              (SELECT m.price_usd FROM market_snapshots m
                WHERE m.token_mint = s.token_mint AND m.captured_at > s.created_at AND m.price_usd > 0
                ORDER BY m.captured_at DESC LIMIT 1) AS latest
         FROM shadow_candidates s
        WHERE s.created_at >= ? AND s.price_usd > 0`,
    )
    .all(since) as { id: number; price_usd: number; latest: number | null }[];
  const update = db.prepare(
    `UPDATE shadow_candidates SET last_price_usd = ?, last_checked_at = ?, outcome_pct = ? WHERE id = ?`,
  );
  let updated = 0;
  db.transaction(() => {
    for (const row of rows) {
      if (row.latest === null) continue;
      update.run(row.latest, now.toISOString(), Math.round(((row.latest - row.price_usd) / row.price_usd) * 10_000) / 100, row.id);
      updated += 1;
    }
  })();
  return updated;
}

export interface ShadowSummary {
  tracked: number;
  wouldHaveWon: number;
  wouldHaveLost: number;
  note: string;
}

/** Won/lost at ±10% raw move, the size of move a position would have noticed. */
export function shadowSummary(db: Db, days = 7, now = new Date()): ShadowSummary {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS tracked,
              COALESCE(SUM(CASE WHEN outcome_pct >= 10 THEN 1 ELSE 0 END), 0) AS won,
              COALESCE(SUM(CASE WHEN outcome_pct <= -10 THEN 1 ELSE 0 END), 0) AS lost
         FROM shadow_candidates WHERE created_at >= ?`,
    )
    .get(since) as { tracked: number; won: number; lost: number };
  return {
    tracked: row.tracked,
    wouldHaveWon: row.won,
    wouldHaveLost: row.lost,
    note:
      `Candidates the gates rejected in the last ${days} days, followed from prices the scanner already saw. ` +
      'Won/lost is counted from a raw ±10% move with no slippage or fees; coins never seen again have no outcome, so survivors are over-represented.',
  };
}

export interface ReplayRow {
  decisionId: number;
  createdAt: string;
  mint: string;
  symbol: string | null;
  action: string;
  lane: string | null;
  score: number | null;
  priceUsd: number | null;
  laterPriceUsd: number | null;
  movePct: number | null;
}

/**
 * Read-only replay: each decision in the window against the newest snapshot
 * price after it (or the price at most `horizonHours` later when given).
 * Writes nothing.
 */
export function replayDecisions(
  db: Db,
  opts: { days?: number; horizonHours?: number; limit?: number; now?: Date } = {},
): { rows: ReplayRow[]; biasNote: string } {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.days ?? 7) * 86_400_000).toISOString();
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 2000));
  const horizon = opts.horizonHours
    ? `AND m.captured_at <= strftime('%Y-%m-%dT%H:%M:%fZ', d.created_at, '+${Math.max(1, Math.floor(opts.horizonHours))} hours')`
    : '';
  const rows = db
    .prepare(
      `SELECT d.id, d.created_at, d.token_mint, d.symbol, d.action, d.lane, d.token_score, d.price_usd,
              (SELECT m.price_usd FROM market_snapshots m
                WHERE m.token_mint = d.token_mint AND m.captured_at > d.created_at AND m.price_usd > 0 ${horizon}
                ORDER BY m.captured_at DESC LIMIT 1) AS later
         FROM ai_decisions d
        WHERE d.created_at >= ?
        ORDER BY d.created_at DESC LIMIT ?`,
    )
    .all(since, limit) as {
    id: number; created_at: string; token_mint: string; symbol: string | null; action: string;
    lane: string | null; token_score: number | null; price_usd: number | null; later: number | null;
  }[];
  return {
    rows: rows.map((r) => ({
      decisionId: r.id,
      createdAt: r.created_at,
      mint: r.token_mint,
      symbol: r.symbol,
      action: r.action,
      lane: r.lane,
      score: r.token_score,
      priceUsd: r.price_usd,
      laterPriceUsd: r.later,
      movePct: r.price_usd && r.price_usd > 0 && r.later !== null
        ? Math.round(((r.later - r.price_usd) / r.price_usd) * 10_000) / 100
        : null,
    })),
    biasNote:
      'Replay over our own decisions and snapshots: only coins seen again have an outcome (survivor bias), ' +
      'raw price moves with no slippage or fees, and old decisions were made by old gates. Directional evidence, not a promise of results.',
  };
}
