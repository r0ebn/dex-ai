/**
 * Portfolio accounting. One source of truth for cash, market value, realized and unrealized
 * P&L, daily rollups and the equity curve. Invariant enforced by tests:
 *
 *   cash + Σ open cost basis == starting capital + Σ realized P&L
 *
 * so equity == starting + realized + unrealized, to the cent.
 */
import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import { activeSessionId } from '../trading/paper-session.js';

/**
 * Session used only by read-only portfolio/reporting views.
 * Operational risk gates must continue using activeSessionId() exclusively.
 * Older sessions without a migrated ledger are intentionally not guessed from
 * the global portfolio row.
 */
export function displayPaperSessionId(db: Db): string | null {
  const active = activeSessionId(db);
  if (active) return active;
  const latest = db.prepare(`
    SELECT s.id
      FROM paper_sessions s
      INNER JOIN paper_session_ledgers l ON l.session_id = s.id
     WHERE s.status = 'stopped'
     ORDER BY COALESCE(s.stopped_at, s.started_at) DESC, s.started_at DESC
     LIMIT 1
  `).get() as { id: string } | undefined;
  return latest?.id ?? null;
}
import {
  evaluateCapital,
  toCapitalSettings,
  type CapitalSettings,
  type LedgerSnapshot,
  type LimitResult,
  type OpenPositionLite,
} from '../capital/limits.js';
import type { PositionRow } from '../positions/types.js';

export const round2 = (v: number): number => Math.round(v * 100) / 100;
export const round9 = (v: number): number => Math.round(v * 1e9) / 1e9;

export interface PortfolioRow {
  mode: string;
  starting_capital_usd: number;
  cash_usd: number;
  reserved_usd: number;
  realized_pnl_usd: number;
  fees_paid_usd: number;
  high_water_usd: number | null;
  updated_at: string;
}

export function loadPortfolioForSession(db: Db, mode = 'paper', sessionId: string | null = activeSessionId(db)): PortfolioRow {
  if (mode === 'paper' && sessionId) {
    const sessionRow = db.prepare(`SELECT 'paper' AS mode, starting_capital_usd, cash_usd, reserved_usd,
      realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at
      FROM paper_session_ledgers WHERE session_id = ?`).get(sessionId) as PortfolioRow | undefined;
    if (!sessionRow) throw new Error(`Missing paper session ledger for ${sessionId}`);
    return sessionRow;
  }
  // A stopped Paper run is a read-only view. Keep the legacy global row available
  // only as a read-only compatibility fallback; never create it as a side effect
  // of an API/report/snapshot read when there is no active session.
  if (mode === 'paper') {
    const legacy = db.prepare(`SELECT * FROM portfolio WHERE mode = ?`).get(mode) as PortfolioRow | undefined;
    if (legacy) return legacy;
    const settings = getSettings(db);
    const starting = Number(settings.paper_starting_equity_usd ?? settings.total_capital_usd ?? 1000);
    return {
      mode,
      starting_capital_usd: starting,
      cash_usd: starting,
      reserved_usd: 0,
      realized_pnl_usd: 0,
      fees_paid_usd: 0,
      high_water_usd: starting,
      updated_at: new Date(0).toISOString(),
    };
  }
  const row = db.prepare(`SELECT * FROM portfolio WHERE mode = ?`).get(mode) as PortfolioRow | undefined;
  if (row) return row;
  const settings = getSettings(db);
  const starting = Number(settings.total_capital_usd ?? 1000);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO portfolio (mode, starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at)
     VALUES (?, ?, ?, 0, 0, 0, ?, ?)`,
  ).run(mode, starting, starting, starting, now);
  return db.prepare(`SELECT * FROM portfolio WHERE mode = ?`).get(mode) as PortfolioRow;
}

export function loadPortfolio(db: Db, mode = 'paper'): PortfolioRow {
  return loadPortfolioForSession(db, mode, activeSessionId(db));
}

export function loadLedger(db: Db, mode = 'paper'): LedgerSnapshot {
  const p = loadPortfolio(db, mode);
  return {
    startingCapitalUsd: p.starting_capital_usd,
    cashUsd: p.cash_usd,
    realizedPnlUsd: p.realized_pnl_usd,
    highWaterUsd: p.high_water_usd ?? p.starting_capital_usd,
  };
}

export function loadOpenPositions(db: Db, mode = 'paper', sessionId?: string | null): PositionRow[] {
  // Lifecycle callers omit sessionId and must manage carryovers from every prior session.
  // Accounting callers pass an explicit session ID and remain isolated to that ledger.
  if (mode === 'paper' && sessionId === undefined) {
    return db.prepare(`SELECT * FROM positions WHERE state = 'open' AND mode = ? ORDER BY opened_at DESC`)
      .all(mode) as PositionRow[];
  }
  if (mode === 'paper' && sessionId) {
    return db.prepare(`SELECT * FROM positions WHERE state = 'open' AND mode = ? AND session_id = ? ORDER BY opened_at DESC`)
      .all(mode, sessionId) as PositionRow[];
  }
  if (mode === 'paper') {
    return db.prepare(`SELECT * FROM positions WHERE state = 'open' AND mode = ? AND session_id IS NULL ORDER BY opened_at DESC`)
      .all(mode) as PositionRow[];
  }
  return db.prepare(`SELECT * FROM positions WHERE state = 'open' AND mode = ? ORDER BY opened_at DESC`)
    .all(mode) as PositionRow[];
}

export function positionMarketValue(pos: PositionRow): number {
  const price = pos.last_price ?? pos.entry_price;
  return round2(pos.qty_remaining * price);
}

export function toLite(pos: PositionRow): OpenPositionLite {
  return {
    id: pos.id,
    tokenMint: pos.token_mint,
    costBasisUsd: round2(pos.cost_basis_usd),
    marketValueUsd: positionMarketValue(pos),
  };
}

export function todayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function dailyRealizedPnl(
  db: Db, day = todayKey(), mode = 'paper', sessionId: string | null = activeSessionId(db),
): number {
  const sessionFilter = mode === 'paper' ? (sessionId ? ' AND session_id = ?' : ' AND session_id IS NULL') : '';
  const args = mode === 'paper' && sessionId ? [mode, day, sessionId] : [mode, day];
  const row = db.prepare(`SELECT COALESCE(SUM(net_pnl_usd), 0) AS pnl FROM trades
    WHERE mode = ? AND side = 'sell' AND substr(executed_at, 1, 10) = ?${sessionFilter}`)
    .get(...args) as { pnl: number };
  return round2(row.pnl);
}

export interface EquityState {
  equityUsd: number;
  cashUsd: number;
  investedUsd: number;
  marketValueUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  highWaterUsd: number;
  drawdownPct: number;
  startingCapitalUsd: number;
  feesPaidUsd: number;
  openPositions: number;
}

export function equityState(db: Db, mode = 'paper', sessionId: string | null = activeSessionId(db)): EquityState {
  const p = loadPortfolioForSession(db, mode, sessionId);
  const open = loadOpenPositions(db, mode, sessionId);
  const investedUsd = round2(open.reduce((s, pos) => s + pos.cost_basis_usd, 0));
  const marketValueUsd = round2(open.reduce((s, pos) => s + positionMarketValue(pos), 0));
  const cashUsd = round2(p.cash_usd);
  const equityUsd = round2(cashUsd + marketValueUsd);
  const unrealizedPnlUsd = round2(marketValueUsd - investedUsd);
  const highWaterUsd = round2(Math.max(p.high_water_usd ?? 0, p.starting_capital_usd, equityUsd));
  const drawdownPct =
    highWaterUsd > 0 ? Math.round(((highWaterUsd - equityUsd) / highWaterUsd) * 10_000) / 100 : 0;
  return {
    equityUsd,
    cashUsd,
    investedUsd,
    marketValueUsd,
    realizedPnlUsd: round2(p.realized_pnl_usd),
    unrealizedPnlUsd,
    highWaterUsd,
    drawdownPct,
    startingCapitalUsd: p.starting_capital_usd,
    feesPaidUsd: round2(p.fees_paid_usd),
    openPositions: open.length,
  };
}

export function capitalSettings(db: Db): CapitalSettings {
  return toCapitalSettings(getSettings(db));
}

/** Admit a new position of `desiredUsd` for `tokenMint` against live ledger and limits. */
export function assessAllocation(db: Db, tokenMint: string, desiredUsd: number, liquidityUsd?: number | null, overrides?: Partial<CapitalSettings>): LimitResult {
  const sessionId = activeSessionId(db);
  const open = loadOpenPositions(db, 'paper', sessionId);
  const p = loadPortfolioForSession(db, 'paper', sessionId);
  return evaluateCapital({
    settings: { ...capitalSettings(db), ...(overrides ?? {}) },
    ledger: {
      startingCapitalUsd: p.starting_capital_usd,
      cashUsd: p.cash_usd,
      realizedPnlUsd: p.realized_pnl_usd,
      highWaterUsd: p.high_water_usd ?? p.starting_capital_usd,
    },
    positions: open.map(toLite),
    dailyRealizedPnlUsd: dailyRealizedPnl(db, todayKey(), 'paper', sessionId),
    tokenMint,
    desiredUsd,
    ...(liquidityUsd !== undefined ? { liquidityUsd } : {}),
  });
}

export function snapshotEquity(db: Db, now = new Date(), mode = 'paper'): EquityState {
  const sessionId = activeSessionId(db);
  const state = equityState(db, mode, sessionId);
  // A stopped paper run is a read-only state. Do not append NULL-session
  // snapshots or mutate the legacy global portfolio during that period.
  if (mode === 'paper' && !sessionId) return state;
  db.prepare(
    `INSERT INTO equity_snapshots
       (captured_at, mode, equity_usd, cash_usd, invested_usd, realized_pnl_usd, unrealized_pnl_usd, drawdown_pct, session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(now.toISOString(), mode, state.equityUsd, state.cashUsd, state.investedUsd,
    state.realizedPnlUsd, state.unrealizedPnlUsd, state.drawdownPct, sessionId);
  if (mode === 'paper' && sessionId) {
    db.prepare(`UPDATE paper_session_ledgers SET high_water_usd = ?, updated_at = ? WHERE session_id = ?`)
      .run(state.highWaterUsd, now.toISOString(), sessionId);
  } else {
    db.prepare(`UPDATE portfolio SET high_water_usd = ?, updated_at = ? WHERE mode = ?`)
      .run(state.highWaterUsd, now.toISOString(), mode);
  }
  return state;
}

export function rollupDaily(
  db: Db, now = new Date(), mode = 'paper', sessionId: string | null = activeSessionId(db),
): void {
  // Daily rollups are operational writes; never roll a stopped paper session
  // into the legacy NULL-session row.
  if (mode === 'paper' && !sessionId) return;
  const day = todayKey(now);
  const state = equityState(db, mode, sessionId);
  const sessionFilter = mode === 'paper' ? (sessionId ? ' AND session_id = ?' : ' AND session_id IS NULL') : '';
  const statArgs = mode === 'paper' && sessionId ? [mode, day, sessionId] : [mode, day];
  const stats = db.prepare(`SELECT COUNT(*) AS trades,
      COALESCE(SUM(CASE WHEN net_pnl_usd > 0 THEN 1 ELSE 0 END), 0) AS wins,
      COALESCE(SUM(CASE WHEN net_pnl_usd < 0 THEN 1 ELSE 0 END), 0) AS losses,
      COALESCE(SUM(net_pnl_usd), 0) AS realized, COALESCE(SUM(fees_usd), 0) AS fees
    FROM trades WHERE mode = ? AND side = 'sell' AND substr(executed_at, 1, 10) = ?${sessionFilter}`)
    .get(...statArgs) as { trades: number; wins: number; losses: number; realized: number; fees: number };

  if (mode === 'paper' && sessionId) {
    const previous = db.prepare(`SELECT ending_equity FROM paper_session_daily_performance
      WHERE session_id = ? AND trading_day < ? ORDER BY trading_day DESC LIMIT 1`)
      .get(sessionId, day) as { ending_equity: number } | undefined;
    db.prepare(`INSERT INTO paper_session_daily_performance
      (session_id, trading_day, mode, starting_equity, ending_equity, realized_pnl_usd,
       unrealized_pnl_usd, trades, wins, losses, fees_usd)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, trading_day) DO UPDATE SET
       ending_equity = excluded.ending_equity, realized_pnl_usd = excluded.realized_pnl_usd,
       unrealized_pnl_usd = excluded.unrealized_pnl_usd, trades = excluded.trades,
       wins = excluded.wins, losses = excluded.losses, fees_usd = excluded.fees_usd`)
      .run(sessionId, day, mode, round2(previous?.ending_equity ?? state.startingCapitalUsd),
        state.equityUsd, round2(stats.realized), state.unrealizedPnlUsd,
        stats.trades, stats.wins, stats.losses, round2(stats.fees));
    return;
  }

  const previous = db.prepare(`SELECT ending_equity FROM daily_performance
    WHERE mode = ? AND trading_day < ? ORDER BY trading_day DESC LIMIT 1`)
    .get(mode, day) as { ending_equity: number } | undefined;
  db.prepare(`INSERT INTO daily_performance
    (trading_day, mode, starting_equity, ending_equity, realized_pnl_usd, unrealized_pnl_usd, trades, wins, losses, fees_usd, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(trading_day, mode) DO UPDATE SET
      ending_equity = excluded.ending_equity, realized_pnl_usd = excluded.realized_pnl_usd,
      unrealized_pnl_usd = excluded.unrealized_pnl_usd, trades = excluded.trades,
      wins = excluded.wins, losses = excluded.losses, fees_usd = excluded.fees_usd, session_id = NULL`)
    .run(day, mode, round2(previous?.ending_equity ?? state.startingCapitalUsd), state.equityUsd,
      round2(stats.realized), state.unrealizedPnlUsd, stats.trades, stats.wins, stats.losses, round2(stats.fees));
}

export interface PerformanceReport {
  state: EquityState;
  summary: {
    trades: number;
    wins: number;
    losses: number;
    winRatePct: number | null;
    avgWinUsd: number | null;
    avgLossUsd: number | null;
    profitFactor: number | null;
    bestTradeUsd: number | null;
    worstTradeUsd: number | null;
    netPnlUsd: number;
    feesUsd: number;
    maxDrawdownPct: number;
    /** Net P&L per closed trade. Null until at least one trade has closed. */
    expectancyUsd: number | null;
  };
  /**
   * Where the score became a fill. Decisions are what the brain proposed, orders are what the
   * executor accepted (filled) or refused (blocked/rejected) — an accepted order is not a trade
   * until it fills, so the two counts are kept apart.
   */
  activity: {
    decisions: { buy: number; wait: number; reject: number };
    orders: { filled: number; blocked: number; rejected: number };
    fills: { buy: number; sell: number };
    entrySlippageBps: number | null;
    exitSlippageBps: number | null;
    avgFeeUsd: number | null;
  };
  /** Open positions are marked to last price; their P&L is unrealised and not a result. */
  open: { positions: number; costBasisUsd: number; marketValueUsd: number; unrealizedPnlUsd: number };
  days: {
    tradingDay: string;
    startingEquity: number;
    endingEquity: number;
    realizedPnlUsd: number;
    unrealizedPnlUsd: number;
    trades: number;
    wins: number;
    losses: number;
    feesUsd: number;
  }[];
  curve: { t: string; equity: number; realized: number; unrealized: number; drawdownPct: number }[];
}

export function performanceReport(db: Db, mode = 'paper'): PerformanceReport {
  // Reporting follows the active session, or the newest completed session when
  // stopped. This selector is read-only and never changes operational risk scope.
  const sessionId = mode === 'paper' ? displayPaperSessionId(db) : null;
  const state = equityState(db, mode, sessionId);
  const sessionClause = mode === 'paper'
    ? (sessionId ? ' AND session_id = ?' : ' AND session_id IS NULL')
    : '';
  const sessionArgs: unknown[] = mode === 'paper' && sessionId ? [sessionId] : [];
  const agg = db
    .prepare(
      `SELECT
         COUNT(*) AS trades,
         COALESCE(SUM(CASE WHEN net_pnl_usd > 0 THEN 1 ELSE 0 END), 0) AS wins,
         COALESCE(SUM(CASE WHEN net_pnl_usd < 0 THEN 1 ELSE 0 END), 0) AS losses,
         COALESCE(SUM(net_pnl_usd), 0) AS net,
         COALESCE(SUM(fees_usd), 0) AS fees,
         COALESCE(AVG(CASE WHEN net_pnl_usd > 0 THEN net_pnl_usd END), 0) AS avg_win,
         COALESCE(AVG(CASE WHEN net_pnl_usd < 0 THEN net_pnl_usd END), 0) AS avg_loss,
         COALESCE(SUM(CASE WHEN net_pnl_usd > 0 THEN net_pnl_usd ELSE 0 END), 0) AS gross_win,
         COALESCE(SUM(CASE WHEN net_pnl_usd < 0 THEN -net_pnl_usd ELSE 0 END), 0) AS gross_loss,
         MAX(net_pnl_usd) AS best,
         MIN(net_pnl_usd) AS worst
       FROM trades WHERE mode = ? AND side = 'sell'${sessionClause}`,
    )
    .get(mode, ...sessionArgs) as {
    trades: number;
    wins: number;
    losses: number;
    net: number;
    fees: number;
    avg_win: number;
    avg_loss: number;
    gross_win: number;
    gross_loss: number;
    best: number | null;
    worst: number | null;
  };

  const dailyTable = sessionId ? 'paper_session_daily_performance' : 'daily_performance';
  const days = db
    .prepare(
      `SELECT trading_day, starting_equity, ending_equity, realized_pnl_usd, unrealized_pnl_usd, trades, wins, losses, fees_usd
       FROM ${dailyTable} WHERE mode = ?${sessionClause} ORDER BY trading_day DESC LIMIT 90`,
    )
    .all(mode, ...sessionArgs) as {
    trading_day: string;
    starting_equity: number;
    ending_equity: number;
    realized_pnl_usd: number;
    unrealized_pnl_usd: number;
    trades: number;
    wins: number;
    losses: number;
    fees_usd: number;
  }[];

  const curveRows = db
    .prepare(
      `SELECT captured_at, equity_usd, realized_pnl_usd, unrealized_pnl_usd, drawdown_pct
       FROM equity_snapshots WHERE mode = ?${sessionClause} ORDER BY captured_at ASC LIMIT 1000`,
    )
    .all(mode, ...sessionArgs) as {
    captured_at: string;
    equity_usd: number;
    realized_pnl_usd: number;
    unrealized_pnl_usd: number;
    drawdown_pct: number;
  }[];

  const maxDrawdownPct = curveRows.reduce((max, r) => Math.max(max, r.drawdown_pct), 0);

  const decisions = db
    .prepare(`SELECT action, COUNT(*) AS n FROM ai_decisions GROUP BY action`)
    .all() as { action: string; n: number }[];
  const decisionCount = (action: string): number => decisions.find((d) => d.action === action)?.n ?? 0;

  const orders = db
    .prepare(`SELECT side, status, AVG(slippage_bps) AS slippage, AVG(fee_usd) AS fee, COUNT(*) AS n
              FROM orders WHERE mode = ?${sessionClause} GROUP BY side, status`)
    .all(mode, ...sessionArgs) as { side: string; status: string; slippage: number | null; fee: number | null; n: number }[];
  const orderCount = (status: string): number => orders.filter((o) => o.status === status).reduce((s, o) => s + o.n, 0);
  const filledCount = (side: string): number =>
    orders.filter((o) => o.side === side && o.status === 'filled').reduce((s, o) => s + o.n, 0);
  const sideStat = (side: string, column: 'slippage' | 'fee'): number | null => {
    const rows = orders.filter((o) => o.side === side && o.status === 'filled' && o[column] !== null);
    const n = rows.reduce((s, o) => s + o.n, 0);
    if (n === 0) return null;
    return Math.round((rows.reduce((s, o) => s + (o[column] as number) * o.n, 0) / n) * 100) / 100;
  };
  const feeRows = orders.filter((o) => o.status === 'filled' && o.fee !== null);
  const feeN = feeRows.reduce((s, o) => s + o.n, 0);

  return {
    state,
    summary: {
      trades: agg.trades,
      wins: agg.wins,
      losses: agg.losses,
      winRatePct: agg.trades > 0 ? Math.round((agg.wins / agg.trades) * 10_000) / 100 : null,
      avgWinUsd: agg.wins > 0 ? round2(agg.avg_win) : null,
      avgLossUsd: agg.losses > 0 ? round2(agg.avg_loss) : null,
      profitFactor: agg.gross_loss > 0 ? Math.round((agg.gross_win / agg.gross_loss) * 100) / 100 : null,
      bestTradeUsd: agg.best === null ? null : round2(agg.best),
      worstTradeUsd: agg.worst === null ? null : round2(agg.worst),
      netPnlUsd: round2(agg.net),
      feesUsd: round2(agg.fees),
      maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
      expectancyUsd: agg.trades > 0 ? round2(agg.net / agg.trades) : null,
    },
    activity: {
      decisions: { buy: decisionCount('BUY'), wait: decisionCount('WAIT'), reject: decisionCount('REJECT') },
      orders: {
        filled: orderCount('filled'),
        blocked: orderCount('blocked'),
        rejected: orderCount('rejected'),
      },
      fills: { buy: filledCount('buy'), sell: filledCount('sell') },
      entrySlippageBps: sideStat('buy', 'slippage'),
      exitSlippageBps: sideStat('sell', 'slippage'),
      avgFeeUsd:
        feeN === 0 ? null : Math.round((feeRows.reduce((s, o) => s + (o.fee as number) * o.n, 0) / feeN) * 100) / 100,
    },
    open: {
      positions: state.openPositions,
      costBasisUsd: state.investedUsd,
      marketValueUsd: state.marketValueUsd,
      unrealizedPnlUsd: state.unrealizedPnlUsd,
    },
    days: days.map((d) => ({
      tradingDay: d.trading_day,
      startingEquity: round2(d.starting_equity),
      endingEquity: round2(d.ending_equity),
      realizedPnlUsd: round2(d.realized_pnl_usd),
      unrealizedPnlUsd: round2(d.unrealized_pnl_usd),
      trades: d.trades,
      wins: d.wins,
      losses: d.losses,
      feesUsd: round2(d.fees_usd),
    })),
    curve: curveRows.map((r) => ({
      t: r.captured_at,
      equity: round2(r.equity_usd),
      realized: round2(r.realized_pnl_usd),
      unrealized: round2(r.unrealized_pnl_usd),
      drawdownPct: Math.round(r.drawdown_pct * 100) / 100,
    })),
  };
}
