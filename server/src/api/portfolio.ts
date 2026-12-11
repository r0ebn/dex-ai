import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import { displayPaperSessionId, equityState, loadPortfolioForSession, performanceReport, round2, todayKey } from '../portfolio/accounting.js';
import { paperSettings } from '../execution/paper.js';
import { EXIT_LABELS, type ExitReason, trailingStopPrice } from '../positions/lifecycle.js';
import type { PositionRow } from '../positions/types.js';
import { dexscreenerUrl, logoUrl } from './sahabat.js';

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

export function positionPayload(db: Db, pos: PositionRow) {
  const price = pos.last_price ?? pos.entry_price;
  const marketValue = round2(pos.qty_remaining * price);
  const unrealized = round2(marketValue - pos.cost_basis_usd);
  const ageMinutes = Math.round((Date.now() - new Date(pos.opened_at).getTime()) / 60_000);
  // Logo and pair page from rows the scanner already stored — same joins the
  // sahabat payloads use, so the whole trade book (not just the journal's
  // newest thirty) can wear its coin's face and lane chip.
  const coin = db
    .prepare(
      `SELECT t.image_url AS image_url, tp.url AS pair_url
         FROM (SELECT ? AS mint, ? AS pair_address) k
         LEFT JOIN tokens t ON t.mint = k.mint
         LEFT JOIN token_pairs tp ON tp.pair_address = k.pair_address`,
    )
    .get(pos.token_mint, pos.pair_address) as { image_url: string | null; pair_url: string | null } | undefined;
  return {
    id: pos.id,
    mint: pos.token_mint,
    symbol: pos.symbol,
    pairAddress: pos.pair_address,
    state: pos.state,
    strategyKey: pos.strategy_key,
    openedAt: pos.opened_at,
    closedAt: pos.closed_at,
    entryPrice: pos.entry_price,
    lastPrice: price,
    entryAmountUsd: round2(pos.entry_amount_usd),
    tokenAmount: pos.token_amount,
    qtyRemaining: pos.qty_remaining,
    costBasisUsd: round2(pos.cost_basis_usd),
    marketValueUsd: marketValue,
    unrealizedPnlUsd: pos.state === 'open' ? unrealized : 0,
    unrealizedPnlPct: pos.cost_basis_usd > 0 ? round4((unrealized / pos.cost_basis_usd) * 100) : 0,
    realizedPnlUsd: round2(pos.realized_pnl_usd),
    feesUsd: round2(pos.fees_usd),
    takeProfitPct: pos.take_profit_pct,
    stopLossPct: pos.stop_loss_pct,
    trailingStopPct: pos.trailing_stop_pct,
    takeProfitPrice: pos.entry_price * (1 + pos.take_profit_pct / 100),
    stopPrice: pos.stop_price ?? trailingStopPrice(pos.entry_price, pos.high_water_price ?? pos.entry_price, pos.stop_loss_pct, pos.trailing_stop_pct),
    highWaterPrice: pos.high_water_price ?? pos.entry_price,
    lastCheckedAt: pos.last_checked_at,
    exitReason: pos.exit_reason,
    exitReasonLabel: pos.exit_reason ? (EXIT_LABELS[pos.exit_reason as ExitReason] ?? pos.exit_reason) : null,
    ageMinutes,
    liquidityUsd: pos.last_liquidity_usd,
    entryLiquidityUsd: pos.entry_liquidity_usd,
    quoteSource: pos.quote_source,
    decisionId: pos.decision_id,
    lane: pos.lane ?? null,
    imageUrl: logoUrl(coin?.image_url),
    pairUrl: dexscreenerUrl({ mint: pos.token_mint, pairAddress: pos.pair_address, storedUrl: coin?.pair_url }),
  };
}

export function listPositions(db: Db, { state = 'open', limit = 100 }: { state?: string; limit?: number } = {}) {
  const stateClause = state === 'all' ? '' : ` AND state = '${state === 'closed' ? 'closed' : 'open'}'`;
  const rows = db
    .prepare(`SELECT * FROM positions WHERE mode = 'paper'${stateClause} ORDER BY opened_at DESC LIMIT ?`)
    .all(Math.min(Math.max(1, limit), 500)) as PositionRow[];
  const items = rows.map((p) => positionPayload(db, p));
  const open = db
    .prepare(`SELECT COUNT(*) AS n FROM positions WHERE state = 'open' AND mode = 'paper'`)
    .get() as { n: number };
  return { items, count: items.length, openCount: open.n };
}

export function listTrades(db: Db, { limit = 100, side, mint }: { limit?: number; side?: string; mint?: string } = {}) {
  const clauses = [`t.mode = 'paper'`];
  const args: unknown[] = [];
  // Default history is one coherent ledger, not a silent aggregation of sessions.
  const sessionId = displayPaperSessionId(db);
  clauses.push(sessionId ? 't.session_id = ?' : 't.session_id IS NULL');
  if (sessionId) args.push(sessionId);
  // Both trades and orders carry `side`/`token_mint`; qualify the columns or SQLite rejects the
  // filtered query as ambiguous (the unfiltered one works, so this only broke the Trade History tabs).
  if (side === 'buy' || side === 'sell') {
    clauses.push('t.side = ?');
    args.push(side);
  }
  if (mint) {
    clauses.push('t.token_mint = ?');
    args.push(mint);
  }
  const rows = db
    .prepare(
      `SELECT t.*, o.slippage_bps, o.price_impact_pct, o.expected_price, o.idempotency_key
       FROM trades t LEFT JOIN orders o ON o.id = t.order_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY t.executed_at DESC, t.id DESC LIMIT ?`,
    )
    .all(...args, Math.min(Math.max(1, limit), 500)) as (Record<string, unknown> & {
    id: number;
    order_id: number | null;
    position_id: number | null;
    token_mint: string;
    symbol: string | null;
    side: string;
    executed_at: string;
    price: number;
    amount_usd: number;
    token_amount: number;
    gross_pnl_usd: number | null;
    fees_usd: number;
    net_pnl_usd: number | null;
    strategy_key: string | null;
    slippage_bps: number | null;
    price_impact_pct: number | null;
  })[];
  return {
    items: rows.map((t) => ({
      id: t.id,
      orderId: t.order_id,
      positionId: t.position_id,
      mint: t.token_mint,
      symbol: t.symbol,
      side: t.side,
      executedAt: t.executed_at,
      price: t.price,
      amountUsd: round2(t.amount_usd),
      tokenAmount: t.token_amount,
      grossPnlUsd: t.gross_pnl_usd === null ? null : round2(t.gross_pnl_usd),
      netPnlUsd: t.net_pnl_usd === null ? null : round2(t.net_pnl_usd),
      feesUsd: round2(t.fees_usd),
      strategyKey: t.strategy_key,
      slippageBps: t.slippage_bps,
      priceImpactPct: t.price_impact_pct,
    })),
  };
}

export function portfolioPayload(db: Db) {
  const settings = getSettings(db);
  const sessionId = displayPaperSessionId(db);
  const state = equityState(db, 'paper', sessionId);
  const portfolio = loadPortfolioForSession(db, 'paper', sessionId);
  const dailyPnl = round2(
    (db.prepare(
      `SELECT COALESCE(SUM(net_pnl_usd), 0) AS pnl FROM trades
       WHERE mode = 'paper' AND side = 'sell'
         AND substr(executed_at, 1, 10) = ?
         AND ${sessionId ? 'session_id = ?' : 'session_id IS NULL'}`,
    ).get(...(sessionId ? [todayKey(), sessionId] : [todayKey()])) as { pnl: number }).pnl,
  );
  const cfg = paperSettings(settings);
  const exposurePct = state.equityUsd > 0
    ? Math.round((state.investedUsd / state.equityUsd) * 10_000) / 100
    : 0;
  const availableUsd = round2(Math.max(0, state.cashUsd - cfg.capital.reserve_capital_usd));
  return {
    mode: 'paper' as const,
    state,
    portfolio: {
      startingCapitalUsd: portfolio.starting_capital_usd,
      cashUsd: round2(portfolio.cash_usd),
      realizedPnlUsd: round2(portfolio.realized_pnl_usd),
      feesPaidUsd: round2(portfolio.fees_paid_usd),
      updatedAt: portfolio.updated_at,
    },
    limits: {
      reserveCapitalUsd: cfg.capital.reserve_capital_usd,
      maxPositionUsd: cfg.capital.max_position_usd,
      maxPositionPct: cfg.capital.max_position_pct,
      maxOpenPositions: cfg.capital.max_open_positions,
      maxPortfolioExposurePct: cfg.capital.max_portfolio_exposure_pct,
      dailyLossLimitUsd: cfg.capital.daily_loss_limit_usd,
      maxDrawdownPct: cfg.capital.max_drawdown_pct,
      dailyRealizedPnlUsd: dailyPnl,
      exposurePct,
      drawdownPct: state.drawdownPct,
      openPositions: state.openPositions,
      availableUsd,
    },
    trading: {
      systemPaused: cfg.system_paused,
      tradingMode: cfg.trading_mode,
      liveTradingEnabled: cfg.live_trading_enabled,
      takeProfitPct: cfg.take_profit_pct,
      stopLossPct: cfg.stop_loss_pct,
      trailingStopPct: cfg.trailing_stop_pct,
      maxPositionAgeMinutes: cfg.max_position_age_minutes,
      maxSlippageBps: cfg.max_slippage_bps,
      swapFeeBps: cfg.swap_fee_bps,
    },
    disclaimer: 'Paper portfolio. Simulated fills are not real money and not a prediction of returns.',
  };
}

export function performancePayload(db: Db) {
  return performanceReport(db);
}
