/**
 * Paper trading run control. One owner-controlled switch (`settings.paper_trading_state`) and at
 * most one running `paper_sessions` row decide whether paper execution may write anything.
 *
 * A session is a bounded run with its own starting equity. Starting a session:
 *   - refuses while a run is active (no order may race the archive),
 *   - freezes the previous session's final accounting on its row,
 *   - carries open paper positions forward with their original session attribution,
 *   - creates a separate ledger for the new starting equity,
 *   - records the selected strategies and their versions as an immutable snapshot.
 *
 * Orders, trades, positions, equity snapshots and daily rollups written during a session carry
 * `session_id`, so a new run cannot inherit an old run's P&L. Orders, positions and trades also
 * carry `strategy_key`; the session snapshot is what restricts execution to the selected set.
 */
import type { Db } from '../db/client.js';
import { getSettings, setSetting } from '../db/seed.js';
import { resolveStrategySelection } from '../strategies/paper-compat.js';
import {
  parseStrategyConfig,
  resolveTicketSettings,
  strategyAllocation,
  strategyAttribution,
  type SessionStrategyConfig,
} from './session-strategies.js';

const round2 = (v: number): number => Math.round(v * 100) / 100;

export type PaperRunState = 'running' | 'stopped';

/** The intervals the scheduler accepts. 300 s is the fresh-install default, 14400 s the 4-hour option. */
export const SUPPORTED_SCAN_INTERVALS = [300, 600, 1800, 3600, 14_400] as const;
export const DEFAULT_SCAN_INTERVAL_SECONDS = 300;

export interface PaperSessionRow {
  id: string;
  status: 'running' | 'stopped';
  started_at: string;
  stopped_at: string | null;
  starting_equity_usd: number;
  final_equity_usd: number | null;
  realized_pnl_usd: number | null;
  fees_usd: number | null;
  open_positions: number;
  note: string | null;
  strategy_config_json: string | null;
  scan_interval_seconds: number | null;
}

/** A session as history shows it: its immutable configuration and the frozen result. */
export interface PaperSessionSummary {
  id: string;
  status: 'running' | 'stopped';
  startedAt: string;
  stoppedAt: string | null;
  startingEquityUsd: number;
  finalEquityUsd: number | null;
  realizedPnlUsd: number | null;
  feesUsd: number | null;
  openPositions: number;
  scanIntervalSeconds: number | null;
  /** null = started before strategy selection existed. */
  strategies: SessionStrategyConfig[] | null;
  note: string | null;
}

export function paperSessionSummary(row: PaperSessionRow): PaperSessionSummary {
  return {
    id: row.id,
    status: row.status,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    startingEquityUsd: row.starting_equity_usd,
    finalEquityUsd: row.final_equity_usd,
    realizedPnlUsd: row.realized_pnl_usd,
    feesUsd: row.fees_usd,
    openPositions: row.open_positions,
    scanIntervalSeconds: row.scan_interval_seconds,
    strategies: parseStrategyConfig(row.strategy_config_json),
    note: row.note,
  };
}

export class PaperControlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = 'PaperControlError';
  }
}

export function activeSessionId(db: Db): string | null {
  const row = db
    .prepare(`SELECT id FROM paper_sessions WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`)
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

export function activeSession(db: Db): PaperSessionRow | null {
  return (
    (db
      .prepare(`SELECT * FROM paper_sessions WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`)
      .get() as PaperSessionRow | undefined) ?? null
  );
}

export function listPaperSessions(db: Db, limit = 20): PaperSessionRow[] {
  return db
    .prepare(`SELECT * FROM paper_sessions ORDER BY started_at DESC LIMIT ?`)
    .all(Math.max(1, Math.min(limit, 100))) as PaperSessionRow[];
}

/** The control switch is authoritative: a restart, or a lost session row, reads as stopped. */
export function paperRunState(db: Db): PaperRunState {
  const settings = getSettings(db);
  return settings.paper_trading_state === 'running' && activeSessionId(db) !== null ? 'running' : 'stopped';
}

export function paperTradingEnabled(db: Db): boolean {
  return paperRunState(db) === 'running';
}

export function paperStatePayload(db: Db) {
  const settings = getSettings(db);
  // `session` is operational state and must remain null while stopped.
  // `displaySession` is read-only context for showing the last completed ledger.
  const session = activeSession(db);
  const displaySession = session ?? (db.prepare(`
    SELECT s.* FROM paper_sessions s
    INNER JOIN paper_session_ledgers l ON l.session_id = s.id
    WHERE s.status = 'stopped'
    ORDER BY COALESCE(s.stopped_at, s.started_at) DESC, s.started_at DESC
    LIMIT 1
  `).get() as PaperSessionRow | undefined) ?? null;
  const sessionId = displaySession?.id ?? null;
  const portfolio = sessionId
    ? db.prepare(`SELECT starting_capital_usd, cash_usd, realized_pnl_usd, fees_paid_usd
        FROM paper_session_ledgers WHERE session_id = ?`).get(sessionId) as
        { starting_capital_usd: number; cash_usd: number; realized_pnl_usd: number; fees_paid_usd: number } | undefined
    : undefined;
  const openRow = sessionId
    ? db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cost_basis_usd), 0) AS cost FROM positions
        WHERE mode = 'paper' AND state = 'open' AND session_id = ?`).get(sessionId) as { n: number; cost: number }
    : db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cost_basis_usd), 0) AS cost FROM positions
        WHERE mode = 'paper' AND state = 'open' AND session_id IS NULL`).get() as { n: number; cost: number };
  const strategyConfig = session ? parseStrategyConfig(session.strategy_config_json) : null;
  return {
    status: paperRunState(db),
    session: session ? { id: session.id, startedAt: session.started_at,
      startingEquityUsd: round2(session.starting_equity_usd) } : null,
    displaySession: displaySession ? {
      id: displaySession.id,
      startedAt: displaySession.started_at,
      stoppedAt: displaySession.stopped_at,
      startingEquityUsd: round2(displaySession.starting_equity_usd),
      finalEquityUsd: displaySession.final_equity_usd === null ? null : round2(displaySession.final_equity_usd),
    } : null,
    startingEquityUsd: round2(displaySession?.starting_equity_usd ?? Number(settings.paper_starting_equity_usd ?? 100)),
    strategies: {
      config: strategyConfig,
      selectionRecorded: strategyConfig !== null,
      allocation: strategyConfig ? strategyAllocation(strategyConfig, settings as Record<string, unknown>) : null,
      attribution: session && strategyConfig ? strategyAttribution(db, session.id, strategyConfig) : [],
    },
    ledger: {
      startingCapitalUsd: round2(portfolio?.starting_capital_usd ?? 0),
      cashUsd: round2(portfolio?.cash_usd ?? 0),
      realizedPnlUsd: round2(portfolio?.realized_pnl_usd ?? 0),
      feesPaidUsd: round2(portfolio?.fees_paid_usd ?? 0),
      openPositions: openRow.n,
      openCostUsd: round2(openRow.cost),
    },
  };
}

function recordEvent(db: Db, at: string, action: 'started' | 'stopped' | 'session_started' | 'session_finalised', sessionId: string | null, actor: string | null, detail: Record<string, unknown>): void {
  db.prepare(
    `INSERT INTO paper_trading_events (created_at, action, session_id, actor, detail_json) VALUES (?, ?, ?, ?, ?)`,
  ).run(at, action, sessionId, actor ?? null, JSON.stringify(detail));
}

/**
 * Current equity of the paper ledger (cash + open positions marked to last price). Computed here
 * with SQL so this module does not import the accounting layer, which imports it in turn.
 */
function currentEquity(db: Db, sessionId: string | null): { equity: number; realized: number; fees: number; openPositions: number } {
  const p = sessionId
    ? db.prepare(`SELECT cash_usd, realized_pnl_usd, fees_paid_usd FROM paper_session_ledgers WHERE session_id = ?`).get(sessionId) as
        { cash_usd: number; realized_pnl_usd: number; fees_paid_usd: number } | undefined
    : db.prepare(`SELECT cash_usd, realized_pnl_usd, fees_paid_usd FROM portfolio WHERE mode = 'paper'`).get() as
        { cash_usd: number; realized_pnl_usd: number; fees_paid_usd: number } | undefined;
  const open = sessionId
    ? db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(qty_remaining * COALESCE(last_price, entry_price)), 0) AS value
        FROM positions WHERE mode = 'paper' AND state = 'open' AND session_id = ?`).get(sessionId) as { n: number; value: number }
    : db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(qty_remaining * COALESCE(last_price, entry_price)), 0) AS value
        FROM positions WHERE mode = 'paper' AND state = 'open' AND session_id IS NULL`).get() as { n: number; value: number };
  return { equity: round2((p?.cash_usd ?? 0) + open.value),
    realized: round2(p?.realized_pnl_usd ?? 0), fees: round2(p?.fees_paid_usd ?? 0), openPositions: open.n };
}

export interface StartSessionOptions {
  startingEquityUsd?: number;
  /** Strategy keys to trade. Omitted keeps the pre-selection behaviour: all paper-compatible strategies. */
  strategyKeys?: string[];
  /**
   * DEX AI 2.0 start ticket, per strategy key; every field optional over the
   * uniform defaults (20/10/10/5/$20). Present at all — or P6 selected — and
   * every selected strategy snapshots its effective settings. Absent keeps the
   * pre-2.0 behaviour exactly (global settings, equal-share budget).
   */
  strategySettings?: Record<string, unknown>;
  actor?: string | null;
  now?: Date;
  note?: string | null;
}

export function startPaperSession(db: Db, options: StartSessionOptions = {}) {
  const now = options.now ?? new Date();
  const at = now.toISOString();
  const settings = getSettings(db);
  const starting = options.startingEquityUsd ?? Number(settings.paper_starting_equity_usd ?? 100);
  if (!Number.isFinite(starting) || starting <= 0 || starting > 1_000_000) {
    throw new PaperControlError('invalid_starting_equity', 'startingEquityUsd must be between 0 and 1,000,000', 400);
  }
  if (paperRunState(db) === 'running') {
    throw new PaperControlError('already_running', 'Paper trading is already running; stop it before starting a session');
  }
  // Validated before anything is written: zero strategies, unknown keys and paper-incompatible
  // strategies all refuse the start instead of silently trading a different set.
  const resolved = resolveStrategySelection(db, options.strategyKeys);
  // Ticket settings are validated before anything is written, like the selection.
  const withTicket = options.strategySettings !== undefined || resolved.some((c) => c.key === 'p6');
  // Settings for an unticked strategy are ignored, not an error: a ticket form
  // may always carry all three hunters, and only the ticked ones trade.
  const selection: SessionStrategyConfig[] = resolved.map((c) => ({
    ...c,
    ...(withTicket ? { settings: resolveTicketSettings(c.key, options.strategySettings?.[c.key]) } : {}),
  }));

  const id = `ps_${at.replace(/[-:.TZ]/g, '').slice(0, 14)}_${Math.random().toString(36).slice(2, 8)}`;

  return db.transaction(() => {
    const previous = activeSession(db);
    if (previous) {
      const final = currentEquity(db, previous.id);
      db.prepare(
        `UPDATE paper_sessions SET status = 'stopped', stopped_at = ?, final_equity_usd = ?, realized_pnl_usd = ?, fees_usd = ?, open_positions = ? WHERE id = ?`,
      ).run(at, final.equity, final.realized, final.fees, final.openPositions, previous.id);
      recordEvent(db, at, 'session_finalised', previous.id, options.actor ?? null, {
        finalEquityUsd: final.equity, realizedPnlUsd: final.realized, openPositions: final.openPositions,
      });
    }
    // Positions remain open and retain their original session_id. Their exits will settle
    // against that session's ledger even while a newer session is active.
    const carriedPositions = (db.prepare(`SELECT COUNT(*) AS n FROM positions
      WHERE mode = 'paper' AND state = 'open'`).get() as { n: number }).n;

    db.prepare(
      `INSERT INTO paper_sessions (id, status, started_at, starting_equity_usd, note, strategy_config_json, scan_interval_seconds) VALUES (?, 'running', ?, ?, ?, ?, ?)`,
    ).run(id, at, round2(starting), options.note ?? null, JSON.stringify(selection), Number(settings.scan_interval_seconds ?? 0) || null);

    db.prepare(`INSERT INTO paper_session_ledgers
      (session_id, starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at)
      VALUES (?, ?, ?, 0, 0, 0, ?, ?)`)
      .run(id, round2(starting), round2(starting), round2(starting), at);

    setSetting(db, 'paper_trading_state', 'running');

    // Scale the capital policy with the bankroll so a $100 run is not starved by limits written
    // for a $1,000 book (a $250 reserve would leave no deployable cash). Ratios are preserved.
    const previousTotal = Number(settings.total_capital_usd ?? 0);
    const previousReserve = Number(settings.reserve_capital_usd ?? 0);
    const previousMaxPosition = Number(settings.max_position_usd ?? 0);
    let scaledFrom: Record<string, number> | null = null;
    if (previousTotal > 0 && Math.abs(previousTotal - starting) > 0.005) {
      const scale = starting / previousTotal;
      const nextReserve = Math.min(previousReserve, round2(previousReserve * scale));
      const nextMaxPosition = Math.min(previousMaxPosition, round2(previousMaxPosition * scale));
      setSetting(db, 'total_capital_usd', round2(starting));
      setSetting(db, 'reserve_capital_usd', nextReserve);
      setSetting(db, 'max_position_usd', nextMaxPosition);
      scaledFrom = { total: previousTotal, reserve: previousReserve, maxPosition: previousMaxPosition };
    }

    recordEvent(db, at, 'session_started', id, options.actor ?? null, {
      startingEquityUsd: round2(starting),
      carriedOpenPositions: carriedPositions,
      strategies: selection,
      ...(scaledFrom ? { capitalPolicyScaledFrom: scaledFrom } : {}),
    });
    recordEvent(db, at, 'started', id, options.actor ?? null, { startingEquityUsd: round2(starting) });

    return { session: activeSession(db)!, archivedPositions: 0, carriedPositions, previousSessionId: previous?.id ?? null };
  })();
}

export function stopPaperTrading(db: Db, options: { actor?: string | null; now?: Date; reason?: string } = {}) {  const at = (options.now ?? new Date()).toISOString();
  if (paperRunState(db) === 'stopped') {
    // Idempotent: stopping a stopped run is not an error and writes no second audit row.
    return { alreadyStopped: true, session: null };
  }
  const session = activeSession(db);
  const final = currentEquity(db, session?.id ?? null);
  return db.transaction(() => {
    setSetting(db, 'paper_trading_state', 'stopped');
    if (session) {
      db.prepare(
        `UPDATE paper_sessions SET status = 'stopped', stopped_at = ?, final_equity_usd = ?, realized_pnl_usd = ?, fees_usd = ?, open_positions = ? WHERE id = ?`,
      ).run(at, final.equity, final.realized, final.fees, final.openPositions, session.id);
      recordEvent(db, at, 'session_finalised', session.id, options.actor ?? null, {
        finalEquityUsd: final.equity,
        reason: options.reason ?? 'owner_stop',
      });
    }
    recordEvent(db, at, 'stopped', session?.id ?? null, options.actor ?? null, { reason: options.reason ?? 'owner_stop' });
    return { alreadyStopped: false, session: session ? { ...session, status: 'stopped' as const } : null };
  })();
}

/**
 * A paper session is deliberately short-lived across a restart: the process that owned it is gone,
 * and a resumption would run a trading loop nobody asked for, with an order book changed underneath
 * it by restart reconciliation. The session row and every fill are kept; only the run switch is
 * closed, so the owner sees why and starts a new session on purpose.
 */
export function haltPaperOnBoot(db: Db, options: { now?: Date } = {}) {
  if (paperRunState(db) !== 'running') return { halted: false, session: null };
  const session = activeSession(db);
  const now = options.now ?? new Date();
  // `stopPaperTrading` writes the single finalisation row and carries the restart reason into it.
  const stopped = stopPaperTrading(db, {
    actor: 'boot',
    now,
    reason: 'backend_restart: paper trading never resumes automatically',
  });
  return { halted: !stopped.alreadyStopped, session: session?.id ?? null };
}

export function scanIntervalSeconds(db: Db): number {
  const raw = Number(getSettings(db).scan_interval_seconds ?? DEFAULT_SCAN_INTERVAL_SECONDS);
  return (SUPPORTED_SCAN_INTERVALS as readonly number[]).includes(raw) ? raw : DEFAULT_SCAN_INTERVAL_SECONDS;
}

export function setScanInterval(db: Db, seconds: number): void {
  if (!(SUPPORTED_SCAN_INTERVALS as readonly number[]).includes(seconds)) {
    throw new PaperControlError(
      'invalid_scan_interval',
      `scan_interval_seconds must be one of ${SUPPORTED_SCAN_INTERVALS.join(', ')}`,
      400,
    );
  }
  setSetting(db, 'scan_interval_seconds', seconds);
}
