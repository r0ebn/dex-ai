/**
 * Live trading sessions (11 Dec 2026): the real-money twin of a paper session,
 * in its own table, with its own history. One ticket — hunters ticked, the
 * owner's brakes per strategy (20/10/10 by default), a budget in SOL — and
 * at most one running session. Paper sessions, ledgers and history are never
 * read or written here; live rows carry mode='live' and an ls_ session id.
 *
 * There are no eligibility gates in front of this. Starting live needs a
 * wallet, its password (checked by the caller, which owns the signer), a
 * budget the wallet can actually cover, and one clear confirmation in the
 * dashboard. That is the whole list, on purpose.
 */
import type { Db } from '../db/client.js';
import { getSettings, setSetting } from '../db/seed.js';
import { resolveStrategySelection } from '../strategies/paper-compat.js';
import { parseStrategyConfig, resolveTicketSettings, type SessionStrategyConfig } from './session-strategies.js';
import { paperRunState } from './paper-session.js';
import { gasReserveSol } from '../execution/sol.js';

export interface LiveSessionRow {
  id: string;
  status: 'running' | 'stopped';
  started_at: string;
  stopped_at: string | null;
  stop_reason: string | null;
  wallet_address: string;
  budget_sol_lamports: string;
  starting_sol_lamports: string;
  sol_price_usd: number | null;
  strategy_config_json: string;
  last_reconciled_at: string | null;
  reconcile_json: string | null;
  note: string | null;
}

export class LiveControlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = 'LiveControlError';
  }
}

export function activeLiveSession(db: Db): LiveSessionRow | null {
  return (
    (db
      .prepare(`SELECT * FROM live_sessions WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`)
      .get() as LiveSessionRow | undefined) ?? null
  );
}

export function liveRunState(db: Db): 'running' | 'stopped' {
  return activeLiveSession(db) ? 'running' : 'stopped';
}

export function tradingMode(db: Db): 'paper' | 'live' {
  return getSettings(db).trading_mode === 'live' ? 'live' : 'paper';
}

export function recordLiveEvent(db: Db, sessionId: string | null, action: string, detail: Record<string, unknown> = {}, now = new Date()): void {
  db.prepare(`INSERT INTO live_session_events (created_at, session_id, action, detail_json) VALUES (?, ?, ?, ?)`).run(
    now.toISOString(),
    sessionId,
    action,
    JSON.stringify(detail),
  );
}

export interface StartLiveOptions {
  /** The money on the ticket, in SOL. Buys may never commit more than this at once. */
  budgetSol: number;
  strategyKeys?: string[];
  strategySettings?: Record<string, unknown>;
  walletAddress: string;
  /** Wallet balance read from the chain by the caller, in lamports. */
  balanceLamports: bigint;
  solPriceUsd: number | null;
  now?: Date;
}

export function startLiveSession(db: Db, options: StartLiveOptions): LiveSessionRow {
  const now = options.now ?? new Date();
  const at = now.toISOString();
  if (activeLiveSession(db)) {
    throw new LiveControlError('already_running', 'A live session is already running; stop it before starting another.');
  }
  if (paperRunState(db) === 'running') {
    throw new LiveControlError('paper_running', 'A paper session is running. Stop it first — paper and live never hunt at the same time, so their books can never mix.');
  }
  if (!Number.isFinite(options.budgetSol) || options.budgetSol <= 0 || options.budgetSol > 100_000) {
    throw new LiveControlError('invalid_budget', 'budgetSol must be a positive amount of SOL', 400);
  }
  const settings = getSettings(db);
  const reserveSol = gasReserveSol(Number(settings.min_sol_reserve ?? 0));
  const budgetLamports = BigInt(Math.floor(options.budgetSol * 1e9));
  const reserveLamports = BigInt(Math.ceil(reserveSol * 1e9));
  if (budgetLamports + reserveLamports > options.balanceLamports) {
    throw new LiveControlError(
      'budget_over_balance',
      `The ticket asks for ${options.budgetSol} SOL plus the ${reserveSol} SOL gas reserve, but the wallet holds ${(Number(options.balanceLamports) / 1e9).toFixed(4)} SOL. Lower the budget or fund the wallet first.`,
      400,
    );
  }
  const resolved = resolveStrategySelection(db, options.strategyKeys);
  const selection: SessionStrategyConfig[] = resolved.map((c) => ({
    ...c,
    settings: resolveTicketSettings(c.key, options.strategySettings?.[c.key]),
  }));
  const id = `ls_${at.replace(/[-:.TZ]/g, '').slice(0, 14)}_${Math.random().toString(36).slice(2, 8)}`;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO live_sessions (id, status, started_at, wallet_address, budget_sol_lamports,
         starting_sol_lamports, sol_price_usd, strategy_config_json)
       VALUES (?, 'running', ?, ?, ?, ?, ?, ?)`,
    ).run(id, at, options.walletAddress, budgetLamports.toString(), options.balanceLamports.toString(), options.solPriceUsd, JSON.stringify(selection));
    setSetting(db, 'trading_mode', 'live');
    setSetting(db, 'live_trading_enabled', true);
    recordLiveEvent(db, id, 'started', { budgetSol: options.budgetSol, strategies: selection.map((c) => c.key) }, now);
  })();
  return activeLiveSession(db)!;
}

/**
 * Graceful stop: hunting ends now, open live positions are left exactly as
 * they are on chain (never force-sold by a stop button), and the caller locks
 * the signer. Exits only run inside a running session, so the dashboard says
 * plainly that open positions wait for the next session or a manual decision.
 */
export function stopLiveSession(db: Db, options: { reason?: string; now?: Date } = {}) {
  const session = activeLiveSession(db);
  const now = options.now ?? new Date();
  if (!session) return { alreadyStopped: true, session: null, openPositions: 0 };
  const open = (db.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = 'live' AND state = 'open'`).get() as { n: number }).n;
  db.transaction(() => {
    db.prepare(`UPDATE live_sessions SET status = 'stopped', stopped_at = ?, stop_reason = ? WHERE id = ?`).run(
      now.toISOString(),
      options.reason ?? 'owner_stop',
      session.id,
    );
    setSetting(db, 'live_trading_enabled', false);
    recordLiveEvent(db, session.id, 'stopped', { reason: options.reason ?? 'owner_stop', openPositions: open }, now);
  })();
  return { alreadyStopped: false, session: { ...session, status: 'stopped' as const }, openPositions: open };
}

/**
 * A live session never outlives its process either: the signer key lived only
 * in that process's memory, so after a restart nothing can sign until the
 * owner starts live again with the wallet password. Positions and uncertain
 * orders are preserved for reconciliation at that next start.
 */
export function haltLiveOnBoot(db: Db, options: { now?: Date } = {}) {
  const session = activeLiveSession(db);
  if (!session) return { halted: false, session: null };
  stopLiveSession(db, { reason: 'backend_restart: live trading never resumes automatically', now: options.now });
  return { halted: true, session: session.id };
}

/** Orders whose on-chain fate is not settled yet. These block retries, never invite them. */
export const UNCERTAIN_ORDER_STATUSES = ['pending', 'quoted', 'signed', 'sent', 'unconfirmed', 'confirmed'] as const;

export function uncertainLiveOrders(db: Db) {
  // 'confirmed' alone is a finished, verified fill; confirmed-but-unverified
  // (verify/reconcile failed after landing) is the uncertain one.
  return db
    .prepare(
      `SELECT * FROM orders WHERE mode = 'live' AND (
          status IN ('pending', 'quoted', 'signed', 'sent', 'unconfirmed')
          OR (status = 'confirmed' AND (COALESCE(onchain_verified, 0) = 0 OR error IS NOT NULL))
        ) ORDER BY id ASC`,
    )
    .all() as Record<string, unknown>[];
}

const solOf = (lamports: string | null): number | null => (lamports ? Number(lamports) / 1e9 : null);

export function liveSessionView(row: LiveSessionRow) {
  return {
    id: row.id,
    status: row.status,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    stopReason: row.stop_reason,
    walletAddress: row.wallet_address,
    budgetSol: solOf(row.budget_sol_lamports),
    startingSol: solOf(row.starting_sol_lamports),
    solPriceUsdAtStart: row.sol_price_usd,
    strategies: parseStrategyConfig(row.strategy_config_json) ?? [],
    lastReconciledAt: row.last_reconciled_at,
    reconcile: row.reconcile_json ? (JSON.parse(row.reconcile_json) as Record<string, unknown>) : null,
  };
}

/** Everything the live dashboard reads: session, live positions, live journal. No paper row can appear. */
export function liveStatePayload(db: Db) {
  const session = activeLiveSession(db);
  const last =
    session ??
    ((db.prepare(`SELECT * FROM live_sessions ORDER BY started_at DESC LIMIT 1`).get() as LiveSessionRow | undefined) ?? null);
  const positions = db
    .prepare(
      `SELECT p.*, t.image_url AS image_url, tp.url AS pair_url FROM positions p
         LEFT JOIN tokens t ON t.mint = p.token_mint
         LEFT JOIN token_pairs tp ON tp.pair_address = p.pair_address
        WHERE p.mode = 'live' ORDER BY p.opened_at DESC LIMIT 100`,
    )
    .all() as Record<string, unknown>[];
  const view = (p: Record<string, unknown>) => {
    const qty = Number(p.qty_remaining);
    const price = typeof p.last_price === 'number' ? p.last_price : null;
    const value = p.state === 'open' && price !== null ? qty * price : null;
    return {
      id: p.id,
      state: p.state,
      sessionId: p.session_id,
      mint: p.token_mint,
      pairAddress: p.pair_address || null,
      pairUrl: p.pair_url ?? null,
      symbol: p.symbol ?? String(p.token_mint).slice(0, 6),
      imageUrl: typeof p.image_url === 'string' && /^https:\/\//.test(p.image_url) ? p.image_url : null,
      strategy: p.strategy_key,
      lane: p.lane,
      openedAt: p.opened_at,
      closedAt: p.closed_at,
      entryPriceUsd: p.entry_price,
      entryUsd: p.entry_amount_usd,
      entrySol: solOf(p.entry_sol_lamports as string | null),
      costBasisUsd: p.cost_basis_usd,
      qtyRemaining: qty,
      priceUsd: price,
      valueUsd: value,
      pnlUsd: p.state === 'open' ? (value === null ? null : value - Number(p.cost_basis_usd)) : p.realized_pnl_usd,
      realizedPnlUsd: p.realized_pnl_usd,
      takeProfitPct: p.take_profit_pct,
      stopLossPct: p.stop_loss_pct,
      trailingPct: p.trailing_stop_pct,
      // The peak the trailing stop actually trails, for the TP/SL bar.
      highWaterPrice: typeof p.high_water_price === 'number' ? p.high_water_price : null,
      exitReason: p.exit_reason,
      notes: p.notes,
    };
  };
  const trades = db
    .prepare(`SELECT * FROM trades WHERE mode = 'live' ORDER BY executed_at DESC, id DESC LIMIT 100`)
    .all() as Record<string, unknown>[];
  return {
    mode: tradingMode(db),
    status: session ? 'running' : 'stopped',
    session: session ? liveSessionView(session) : null,
    lastSession: last ? liveSessionView(last) : null,
    sessions: (db.prepare(`SELECT * FROM live_sessions ORDER BY started_at DESC LIMIT 20`).all() as LiveSessionRow[]).map(liveSessionView),
    openPositions: positions.filter((p) => p.state === 'open').map(view),
    closedPositions: positions.filter((p) => p.state !== 'open').map(view),
    trades: trades.map((t) => ({
      id: t.id,
      sessionId: t.session_id,
      mint: t.token_mint,
      symbol: t.symbol,
      side: t.side,
      executedAt: t.executed_at,
      priceUsd: t.price,
      amountUsd: t.amount_usd,
      sol: solOf(t.sol_lamports as string | null),
      tokenAmount: t.token_amount,
      netPnlUsd: t.net_pnl_usd,
      feesUsd: t.fees_usd,
      strategy: t.strategy_key,
      signature: t.signature,
    })),
    uncertainOrders: uncertainLiveOrders(db).map((o) => ({
      id: o.id,
      createdAt: o.created_at,
      mint: o.token_mint,
      side: o.side,
      status: o.status,
      signature: o.signature,
      error: o.error,
      sessionId: o.session_id,
    })),
    events: (db.prepare(`SELECT * FROM live_session_events ORDER BY id DESC LIMIT 30`).all() as Record<string, unknown>[]).map((e) => ({
      id: e.id,
      at: e.created_at,
      sessionId: e.session_id,
      action: e.action,
      detail: e.detail_json ? JSON.parse(String(e.detail_json)) : null,
    })),
  };
}
