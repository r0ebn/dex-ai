/**
 * Paper execution. Simulates the swap a live run would send: Jupiter quote for price impact and
 * route availability, modelled slippage, protocol fee and priority fee. Every attempt that passes
 * the capital gate writes an append-only `orders` row under a unique idempotency key, so a retried
 * scan, an API retry or a process restart cannot double-fill the same trade.
 */
import type { Db } from '../db/client.js';
import { MIN_TRADE_USD, toCapitalSettings, type CapitalSettings } from '../capital/limits.js';
import { assessAllocation, loadLedger, loadPortfolio, loadPortfolioForSession, rollupDaily, round2, round9, todayKey } from '../portfolio/accounting.js';
import type { OrderRow, PositionRow } from '../positions/types.js';
import { USDC_MINT, type JupiterClient } from './jupiter.js';
import { DEFAULT_SLIPPAGE_CONFIG, priceImpactPct, quoteSlippage, type SlippageQuote } from './slippage.js';
import { activeSessionId, paperTradingEnabled } from '../trading/paper-session.js';
import { activeSessionConfig, activeStrategyKeys, strategyBudgetStatus, strategyOpenCount, ticketSettingsFor } from '../trading/session-strategies.js';
import { clearFillBlock, fillBlockFromPaperOrder, recordFillBlock } from './fill-block.js';

export interface PaperSettings {
  capital: CapitalSettings;
  max_slippage_bps: number;
  max_price_impact_pct: number;
  swap_fee_bps: number;
  priority_fee_usd: number;
  take_profit_pct: number;
  stop_loss_pct: number;
  trailing_stop_pct: number;
  max_position_age_minutes: number;
  liquidity_drop_exit_pct: number;
  momentum_reversal_pct: number;
  system_paused: boolean;
  trading_mode: string;
  live_trading_enabled: boolean;
}

const num = (v: unknown, fallback: number): number => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : fallback;
};
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function paperSettings(settings: Record<string, unknown>): PaperSettings {
  return {
    capital: toCapitalSettings(settings),
    max_slippage_bps: Math.floor(num(settings.max_slippage_bps, 100)),
    max_price_impact_pct: num(settings.max_price_impact_pct, 3),
    swap_fee_bps: num(settings.swap_fee_bps, 25),
    priority_fee_usd: num(settings.priority_fee_usd, 0.02),
    take_profit_pct: num(settings.take_profit_pct, 20),
    stop_loss_pct: num(settings.stop_loss_pct, 10),
    trailing_stop_pct: num(settings.trailing_stop_pct, 8),
    max_position_age_minutes: Math.floor(num(settings.max_position_age_minutes, 240)),
    liquidity_drop_exit_pct: num(settings.liquidity_drop_exit_pct, 40),
    momentum_reversal_pct: num(settings.momentum_reversal_pct, -8),
    system_paused: bool(settings.system_paused),
    trading_mode: String(settings.trading_mode ?? 'paper'),
    live_trading_enabled: bool(settings.live_trading_enabled),
  };
}

export interface ExecutionDeps {
  db: Db;
  /** Raw settings map (from getSettings). */
  settings: Record<string, unknown>;
  quote?: JupiterClient | null;
  now?: () => Date;
}

export interface BuyContext {
  tokenMint: string;
  pairAddress: string;
  symbol: string | null;
  strategyKey: string | null;
  decisionId: number | null;
  desiredUsd: number;
  expectedPrice: number;
  liquidityUsd: number | null;
  /** Overrides the derived key. Required for manual buys with no decision id. */
  idempotencyKey?: string;
  /** Skip the Jupiter call (tests, or when the network is unreachable). */
  skipQuote?: boolean;
  /** DEX AI 2.0 lane stamp ('istimewa' | 'uji' | 'p6') and its signal bundle. */
  lane?: string | null;
  signals?: Record<string, unknown> | null;
}

export interface SellContext {
  positionId: number;
  reason: string;
  markPrice: number;
  liquidityUsd?: number | null;
  idempotencyKey?: string;
}

export interface ExecutionResult {
  ok: boolean;
  duplicate: boolean;
  orderId: number | null;
  positionId: number | null;
  reason: string | null;
  sizeUsd: number;
  fillPrice: number | null;
  tokenAmount: number | null;
  feeUsd: number | null;
  realizedPnlUsd: number | null;
  quoteSource: 'jupiter' | 'reference';
  priceImpactPct: number | null;
}

/** A second open position on the same mint, caught inside the fill transaction. */
class DuplicateOpenError extends Error {
  constructor(readonly mint: string) {
    super(`DUPLICATE_POSITION:${mint}`);
    this.name = 'DuplicateOpenError';
  }
}

const empty = (reason: string): ExecutionResult => ({  ok: false,
  duplicate: false,
  orderId: null,
  positionId: null,
  reason,
  sizeUsd: 0,
  fillPrice: null,
  tokenAmount: null,
  feeUsd: null,
  realizedPnlUsd: null,
  quoteSource: 'reference',
  priceImpactPct: null,
});

function findOrder(db: Db, key: string): OrderRow | undefined {
  return db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(key) as OrderRow | undefined;
}

/** Record a refused attempt without ever colliding with the filled-order key. */
function recordBlocked(
  db: Db,
  key: string,
  ctx: { tokenMint: string; pairAddress: string | null; strategyKey?: string | null; decisionId?: number | null },
  side: 'buy' | 'sell',
  status: 'blocked' | 'rejected',
  error: string,
  raw: Record<string, unknown>,
): number {
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `INSERT INTO orders
         (idempotency_key, created_at, updated_at, token_mint, pair_address, side, mode, status, error, raw_json, session_id, strategy_key)
       VALUES (?, ?, ?, ?, ?, ?, 'paper', ?, ?, ?, ?, ?)`,
    )
    .run(`${key}:${status}:${now}:${Math.random().toString(36).slice(2, 8)}`, now, now, ctx.tokenMint, ctx.pairAddress, side, status, error, JSON.stringify(raw), activeSessionId(db), ctx.strategyKey ?? null);
  // The same refusal, on the decision itself, so the Brain can say exactly
  // why an approved coin was never bought instead of listing possibilities.
  if (side === 'buy') recordFillBlock(db, ctx.decisionId, fillBlockFromPaperOrder(error, raw, now));
  return Number(row.lastInsertRowid);
}

/** Price impact in percent for a known pool depth; kept for the backtest engine's cost model. */
export function modelledImpactPct(sizeUsd: number, liquidityUsd: number | null): number {
  return priceImpactPct({ sizeUsd, liquidityUsd });
}

/** Impact plus the taker half-spread, capped at the configured maximum. Backtest cost model only. */
export function modelledSlippageBps(impactPct: number, maxSlippageBps: number): number {
  const required = Math.max(0, Math.round(impactPct * 100)) + DEFAULT_SLIPPAGE_CONFIG.halfSpreadBps;
  return Math.round(clamp(required, 0, Math.max(0, maxSlippageBps)));
}

export async function executePaperBuy(deps: ExecutionDeps, ctx: BuyContext): Promise<ExecutionResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const settings = paperSettings(deps.settings);
  const sessionId = activeSessionId(db);
  // The session is part of the key: the same token bought again in a new session is a new order,
  // not a replay of the previous session's fill.
  const key =
    ctx.idempotencyKey ??
    `paper:buy:${sessionId ?? 'nosession'}:${ctx.strategyKey ?? 'unattributed'}:${ctx.tokenMint}:${ctx.decisionId ?? 'manual'}`;

  const existing = findOrder(db, key);
  if (existing) {
    const pos = db
      .prepare(`SELECT id FROM positions WHERE token_mint = ? AND mode = 'paper' AND state = 'open'`)
      .get(ctx.tokenMint) as { id: number } | undefined;
    return {
      ok: existing.status === 'filled',
      duplicate: true,
      orderId: existing.id,
      positionId: existing.position_id ?? pos?.id ?? null,
      reason: 'DUPLICATE_ORDER',
      sizeUsd: existing.amount_usd ?? 0,
      fillPrice: existing.executed_price,
      tokenAmount: existing.token_amount,
      feeUsd: existing.fee_usd,
      realizedPnlUsd: null,
      quoteSource: 'reference',
      priceImpactPct: existing.price_impact_pct,
    };
  }

  if (settings.system_paused) {
    recordBlocked(db, key, ctx, 'buy', 'rejected', 'SYSTEM_PAUSED', { paused: true });
    return empty('SYSTEM_PAUSED');
  }
  if (settings.trading_mode !== 'paper') {
    recordBlocked(db, key, ctx, 'buy', 'rejected', 'MODE_NOT_PAPER', { mode: settings.trading_mode });
    return empty('MODE_NOT_PAPER');
  }
  if (!paperTradingEnabled(db)) {
    recordBlocked(db, key, ctx, 'buy', 'rejected', 'PAPER_TRADING_STOPPED', { paused: false });
    return empty('PAPER_TRADING_STOPPED');
  }
  // Only strategies selected for the running session may open positions. Legacy sessions that
  // recorded no selection (activeStrategyKeys returns null) keep the pre-selection behaviour.
  const selected = activeStrategyKeys(db);
  if (selected !== null && (ctx.strategyKey === null || !selected.has(ctx.strategyKey))) {
    recordBlocked(db, key, ctx, 'buy', 'blocked', 'STRATEGY_NOT_SELECTED', {
      strategyKey: ctx.strategyKey,
      selected: [...selected],
    });
    return empty('STRATEGY_NOT_SELECTED');
  }
  if (!Number.isFinite(ctx.expectedPrice) || ctx.expectedPrice <= 0) {
    recordFillBlock(db, ctx.decisionId, { code: 'NO_REFERENCE_PRICE', mode: 'paper', detail: { expectedPrice: ctx.expectedPrice ?? null } });
    return empty('NO_REFERENCE_PRICE');
  }

  // DEX AI 2.0 ticket: one wallet, slots per strategy. When the session carries
  // ticket settings they govern size, slots and exits; the global reserve,
  // exposure and equal-share budget of the pre-2.0 book do not also apply, or a
  // $300 ticket of 15 x $20 slots could never be used as the owner filled it in.
  // Cash, the pool-liquidity cap, duplicates and slippage limits still apply.
  const ticket = ticketSettingsFor(db, ctx.strategyKey);
  if (ticket && sessionId && ctx.strategyKey && strategyOpenCount(db, sessionId, ctx.strategyKey) >= ticket.maxPositions) {
    recordBlocked(db, key, ctx, 'buy', 'blocked', 'STRATEGY_SLOTS', { strategyKey: ctx.strategyKey, maxPositions: ticket.maxPositions, openPositions: strategyOpenCount(db, sessionId, ctx.strategyKey) });
    return empty('STRATEGY_SLOTS');
  }
  const totalSlots = (activeSessionConfig(db)?.config ?? []).reduce((sum, c) => sum + (c.settings?.maxPositions ?? 0), 0);
  const allocation = assessAllocation(
    db,
    ctx.tokenMint,
    ticket ? Math.min(ctx.desiredUsd, ticket.sizeUsd) : ctx.desiredUsd,
    ctx.liquidityUsd,
    ticket
      ? {
          reserve_capital_usd: 0,
          max_position_usd: ticket.sizeUsd,
          max_position_pct: 100,
          max_open_positions: Math.max(totalSlots, ticket.maxPositions),
          max_portfolio_exposure_pct: 100,
        }
      : undefined,
  );
  if (!allocation.allowed) {
    const reason = allocation.blockedBy[0] ?? 'CAPITAL_LIMIT';
    recordBlocked(db, key, ctx, 'buy', 'blocked', allocation.blockedBy.join(','), {
      sizeUsd: allocation.sizeUsd,
      checks: allocation.checks,
      limits: allocation,
      at: now().toISOString(),
    });
    return { ...empty(reason), sizeUsd: 0, priceImpactPct: null };
  }

  let sizeUsd = allocation.sizeUsd;
  // Per-strategy equal-share budget: a cap on this strategy's open cost basis, never extra capital.
  if (!ticket && selected !== null && ctx.strategyKey) {
    const budget = strategyBudgetStatus(db, ctx.strategyKey);
    if (budget && sizeUsd > budget.remainingUsd + 0.005) {
      sizeUsd = Math.floor(budget.remainingUsd * 100) / 100;
    }
    if (budget && sizeUsd < MIN_TRADE_USD) {
      recordBlocked(db, key, ctx, 'buy', 'blocked', 'STRATEGY_BUDGET', { budget, sizeUsd });
      return { ...empty('STRATEGY_BUDGET'), sizeUsd: 0 };
    }
  }
  let quoteOut: string | null = null;
  let quoteImpactPct: number | null = null;
  let quoteSource: 'jupiter' | 'reference' = 'reference';
  let quoteRaw: Record<string, unknown> = {};

  if (deps.quote && !ctx.skipQuote) {
    const amountRaw = String(BigInt(Math.max(1, Math.round(sizeUsd * 1e6))));
    const q = await deps.quote.quote({
      inputMint: USDC_MINT,
      outputMint: ctx.tokenMint,
      amount: amountRaw,
      slippageBps: settings.max_slippage_bps,
    });
    if (q) {
      quoteSource = 'jupiter';
      quoteImpactPct = q.priceImpactPct;
      quoteOut = q.outAmount;
      quoteRaw = {
        inAmount: q.inAmount,
        outAmount: q.outAmount,
        priceImpactPct: q.priceImpactPct,
        routeLabels: q.routeLabels,
        quotedAt: q.quotedAt,
      };
    } else {
      quoteRaw = { quoteError: deps.quote.lastError() ?? 'unavailable' };
    }
  }

  // The quote call above is asynchronous. The owner may stop this run, or start
  // another session, while the quote is in flight. Never fill against a stale
  // session/ledger after that boundary has changed.
  if (!paperTradingEnabled(db) || activeSessionId(db) !== sessionId) {
    recordBlocked(db, key, ctx, 'buy', 'rejected', 'PAPER_TRADING_STOPPED', {
      capturedSessionId: sessionId,
      activeSessionId: activeSessionId(db),
    });
    return empty('PAPER_TRADING_STOPPED');
  }

  let slip = quoteSlippage({
    side: 'buy',
    sizeUsd,
    liquidityUsd: ctx.liquidityUsd,
    quoteImpactPct,
    maxSlippageBps: settings.max_slippage_bps,
  });

  if (slip.blockReason === 'LIQUIDITY_UNKNOWN') {
    recordBlocked(db, key, ctx, 'buy', 'blocked', 'LIQUIDITY_UNKNOWN', { slippage: slip, quote: quoteRaw });
    return { ...empty('LIQUIDITY_UNKNOWN'), priceImpactPct: null };
  }

  if (slip.impactPct > settings.max_price_impact_pct) {
    recordBlocked(db, key, ctx, 'buy', 'blocked', `PRICE_IMPACT_LIMIT:${slip.impactPct}%`, {
      impactPct: slip.impactPct,
      limit: settings.max_price_impact_pct,
      sizeUsd,
      liquidityUsd: ctx.liquidityUsd,
      quote: quoteRaw,
    });
    return { ...empty('PRICE_IMPACT_LIMIT'), priceImpactPct: slip.impactPct };
  }

  if (slip.exceedsLimit) {
    recordBlocked(db, key, ctx, 'buy', 'blocked', `SLIPPAGE_LIMIT:${slip.requiredBps}bps>${settings.max_slippage_bps}bps`, {
      requiredBps: slip.requiredBps,
      maxSlippageBps: settings.max_slippage_bps,
      impactPct: slip.impactPct,
      sizeUsd,
      slippage: slip,
      quote: quoteRaw,
    });
    return { ...empty('SLIPPAGE_LIMIT'), priceImpactPct: slip.impactPct };
  }

  let feeUsd = round2((sizeUsd * settings.swap_fee_bps) / 10_000 + settings.priority_fee_usd);

  const portfolio = loadPortfolioForSession(db, 'paper', sessionId);
  if (portfolio.cash_usd < sizeUsd + feeUsd) {
    sizeUsd = Math.floor((portfolio.cash_usd - feeUsd) * 100) / 100;
    feeUsd = round2((sizeUsd * settings.swap_fee_bps) / 10_000 + settings.priority_fee_usd);
    // A smaller trade has a smaller impact: price the fill the size that will actually be filled.
    slip = quoteSlippage({
      side: 'buy',
      sizeUsd,
      liquidityUsd: ctx.liquidityUsd,
      quoteImpactPct,
      maxSlippageBps: settings.max_slippage_bps,
    });
  }
  if (sizeUsd < MIN_TRADE_USD) {
    recordBlocked(db, key, ctx, 'buy', 'blocked', 'BELOW_MIN_TRADE', { sizeUsd, cash: portfolio.cash_usd, minTradeUsd: MIN_TRADE_USD, feeUsd });
    return { ...empty('BELOW_MIN_TRADE'), priceImpactPct: slip.impactPct };
  }

  const { slippageBps, impactPct } = slip;
  const fillPrice = ctx.expectedPrice * slip.fillMultiplier;
  const tokenAmount = round9(sizeUsd / fillPrice);
  const costBasis = round2(sizeUsd + feeUsd);
  const at = now().toISOString();
  const takeProfitPct = ticket?.takeProfitPct ?? settings.take_profit_pct;
  const stopLossPct = ticket?.stopLossPct ?? settings.stop_loss_pct;
  const trailingPct = ticket?.trailingPct ?? settings.trailing_stop_pct;
  const stopPrice = ctx.expectedPrice * (1 - stopLossPct / 100);

  const write = db.transaction((): { orderId: number; positionId: number } => {
    const ledger = loadPortfolioForSession(db, 'paper', sessionId);
    if (ledger.cash_usd < sizeUsd + feeUsd) throw new Error('Insufficient paper cash at fill');
    // Re-checked inside the write transaction: the duplicate gate ran before any await resolved,
    // so a concurrent call for the same mint could otherwise open a second position.
    const alreadyOpen = db
      .prepare(`SELECT 1 FROM positions WHERE mode = 'paper' AND state = 'open' AND token_mint = ? LIMIT 1`)
      .get(ctx.tokenMint);
    if (alreadyOpen) throw new DuplicateOpenError(ctx.tokenMint);
    const orderRes = db
      .prepare(
        `INSERT INTO orders
           (idempotency_key, created_at, updated_at, token_mint, pair_address, side, mode, status,
            amount_usd, token_amount, expected_price, executed_price, slippage_bps, price_impact_pct, fee_usd, raw_json, session_id, strategy_key)
         VALUES (?, ?, ?, ?, ?, 'buy', 'paper', 'filled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        at,
        at,
        ctx.tokenMint,
        ctx.pairAddress,
        sizeUsd,
        tokenAmount,
        ctx.expectedPrice,
        fillPrice,
        slippageBps,
        impactPct,
        feeUsd,
        JSON.stringify({ source: quoteSource, quote: quoteRaw, outAmount: quoteOut, slippage: slip }),
        sessionId,
        ctx.strategyKey,
      );
    const orderId = Number(orderRes.lastInsertRowid);

    const posRes = db
      .prepare(
        `INSERT INTO positions
           (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at, entry_price, entry_amount_usd,
            token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct,
            high_water_price, stop_price, last_price, last_checked_at, fees_usd, decision_id, entry_liquidity_usd,
            last_liquidity_usd, entry_fee_usd, quote_source, session_id, lane, signals_json)
         VALUES (?, ?, ?, ?, 'paper', 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.tokenMint,
        ctx.pairAddress,
        ctx.symbol,
        ctx.strategyKey,
        at,
        fillPrice,
        sizeUsd,
        tokenAmount,
        tokenAmount,
        costBasis,
        takeProfitPct,
        stopLossPct,
        trailingPct,
        fillPrice,
        stopPrice,
        fillPrice,
        at,
        feeUsd,
        ctx.decisionId,
        ctx.liquidityUsd,
        ctx.liquidityUsd,
        feeUsd,
        quoteSource,
        sessionId,
        ctx.lane ?? null,
        ctx.signals ? JSON.stringify(ctx.signals) : null,
      );
    const positionId = Number(posRes.lastInsertRowid);

    db.prepare('UPDATE orders SET position_id = ? WHERE id = ?').run(positionId, orderId);
    if (sessionId) {
      db.prepare(`UPDATE paper_session_ledgers SET cash_usd = ?, fees_paid_usd = fees_paid_usd + ?, updated_at = ? WHERE session_id = ?`)
        .run(round2(ledger.cash_usd - sizeUsd - feeUsd), feeUsd, at, sessionId);
    } else {
      db.prepare(`UPDATE portfolio SET cash_usd = ?, fees_paid_usd = fees_paid_usd + ?, updated_at = ? WHERE mode = 'paper'`)
        .run(round2(ledger.cash_usd - sizeUsd - feeUsd), feeUsd, at);
    }
    db.prepare(
      `INSERT INTO trades
         (order_id, position_id, token_mint, symbol, side, mode, executed_at, price, amount_usd, token_amount,
          gross_pnl_usd, fees_usd, net_pnl_usd, strategy_key, session_id)
       VALUES (?, ?, ?, ?, 'buy', 'paper', ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
    ).run(orderId, positionId, ctx.tokenMint, ctx.symbol, at, fillPrice, sizeUsd, tokenAmount, feeUsd, ctx.strategyKey, sessionId);

    return { orderId, positionId };
  });

  try {
    const { orderId, positionId } = write();
    clearFillBlock(db, ctx.decisionId);
    return {
      ok: true,
      duplicate: false,
      orderId,
      positionId,
      reason: null,
      sizeUsd,
      fillPrice,
      tokenAmount,
      feeUsd,
      realizedPnlUsd: null,
      quoteSource,
      priceImpactPct: impactPct,
    };
  } catch (err) {
    if (err instanceof DuplicateOpenError) {
      recordBlocked(db, key, ctx, 'buy', 'blocked', 'DUPLICATE_POSITION', { strategyKey: ctx.strategyKey, sizeUsd });
      return empty('DUPLICATE_POSITION');
    }
    recordBlocked(db, key, ctx, 'buy', 'rejected', `FILL_FAILED: ${String(err)}`, { sizeUsd, feeUsd });
    return empty('FILL_FAILED');
  }
}

export async function executePaperSell(deps: ExecutionDeps, ctx: SellContext): Promise<ExecutionResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const settings = paperSettings(deps.settings);
  const key = ctx.idempotencyKey ?? `paper:sell:${ctx.positionId}:${ctx.reason}`;

  const existing = findOrder(db, key);
  if (existing) {
    return {
      ok: existing.status === 'filled',
      duplicate: true,
      orderId: existing.id,
      positionId: existing.position_id ?? ctx.positionId,
      reason: 'DUPLICATE_ORDER',
      sizeUsd: existing.amount_usd ?? 0,
      fillPrice: existing.executed_price,
      tokenAmount: existing.token_amount,
      feeUsd: existing.fee_usd,
      realizedPnlUsd: null,
      quoteSource: 'reference',
      priceImpactPct: existing.price_impact_pct,
    };
  }

  const pos = db.prepare('SELECT * FROM positions WHERE id = ? AND mode = ?').get(ctx.positionId, 'paper') as
    | PositionRow
    | undefined;
  if (!pos) return empty('POSITION_NOT_FOUND');
  if (pos.state !== 'open') return empty('POSITION_CLOSED');
  if (!paperTradingEnabled(db)) {
    recordBlocked(
      db,
      key,
      { tokenMint: pos.token_mint, pairAddress: pos.pair_address },
      'sell',
      'rejected',
      'PAPER_TRADING_STOPPED',
      { positionId: pos.id },
    );
    return empty('PAPER_TRADING_STOPPED');
  }
  if (!Number.isFinite(ctx.markPrice) || ctx.markPrice <= 0) return empty('NO_MARK_PRICE');

  const positionSessionId = pos.session_id;
  const qty = pos.qty_remaining;
  const notional = round2(qty * ctx.markPrice);
  const liquidity = ctx.liquidityUsd ?? pos.last_liquidity_usd ?? pos.entry_liquidity_usd;
  const slip = quoteSlippage({
    side: 'sell',
    sizeUsd: notional,
    liquidityUsd: liquidity ?? null,
    maxSlippageBps: settings.max_slippage_bps,
  });
  const { slippageBps, impactPct } = slip;
  const fillPrice = ctx.markPrice * slip.fillMultiplier;
  const proceeds = round2(qty * fillPrice);
  const feeUsd = round2(Math.max(0, (proceeds * settings.swap_fee_bps) / 10_000) + settings.priority_fee_usd);
  const netProceeds = round2(Math.max(0, proceeds - feeUsd));
  const realized = round2(netProceeds - pos.cost_basis_usd);
  const at = now().toISOString();

  const write = db.transaction((): { orderId: number } => {
    const ledger = loadPortfolioForSession(db, 'paper', positionSessionId);
    const orderRes = db
      .prepare(
        `INSERT INTO orders
           (idempotency_key, created_at, updated_at, position_id, token_mint, pair_address, side, mode, status,
            amount_usd, token_amount, expected_price, executed_price, slippage_bps, price_impact_pct, fee_usd, raw_json, session_id, strategy_key)
         VALUES (?, ?, ?, ?, ?, ?, 'sell', 'paper', 'filled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        at,
        at,
        pos.id,
        pos.token_mint,
        pos.pair_address,
        proceeds,
        qty,
        ctx.markPrice,
        fillPrice,
        slippageBps,
        impactPct,
        feeUsd,
        JSON.stringify({
          source: 'reference',
          exitReason: ctx.reason,
          markPrice: ctx.markPrice,
          realisedUsd: realized,
          slippage: slip,
        }),
        positionSessionId,
        pos.strategy_key,
      );
    const orderId = Number(orderRes.lastInsertRowid);

    db.prepare(
      `UPDATE positions SET
         state = 'closed', closed_at = ?, qty_remaining = 0, cost_basis_usd = 0, last_price = ?,
         last_checked_at = ?, exit_reason = ?, realized_pnl_usd = ?,
         fees_usd = fees_usd + ?, high_water_price = COALESCE(high_water_price, ?)
       WHERE id = ?`,
    ).run(at, fillPrice, at, ctx.reason, realized, feeUsd, ctx.markPrice, pos.id);

    if (positionSessionId) {
      db.prepare(`UPDATE paper_session_ledgers SET cash_usd = ?, realized_pnl_usd = ?,
        fees_paid_usd = fees_paid_usd + ?, updated_at = ? WHERE session_id = ?`)
        .run(round2(ledger.cash_usd + netProceeds), round2(ledger.realized_pnl_usd + realized), feeUsd, at, positionSessionId);
    } else {
      db.prepare(`UPDATE portfolio SET cash_usd = ?, realized_pnl_usd = ?, fees_paid_usd = fees_paid_usd + ?, updated_at = ?
        WHERE mode = 'paper'`)
        .run(round2(ledger.cash_usd + netProceeds), round2(ledger.realized_pnl_usd + realized), feeUsd, at);
    }

    db.prepare(
      `INSERT INTO trades
         (order_id, position_id, token_mint, symbol, side, mode, executed_at, price, amount_usd, token_amount,
          gross_pnl_usd, fees_usd, net_pnl_usd, strategy_key, session_id)
       VALUES (?, ?, ?, ?, 'sell', 'paper', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      orderId,
      pos.id,
      pos.token_mint,
      pos.symbol,
      at,
      fillPrice,
      proceeds,
      qty,
      round2(proceeds - pos.cost_basis_usd),
      feeUsd,
      realized,
      pos.strategy_key,
      positionSessionId,
    );

    return { orderId };
  });

  try {
    const { orderId } = write();
    if (positionSessionId) {
      const ledger = loadPortfolioForSession(db, 'paper', positionSessionId);
      const remaining = db.prepare(`SELECT COUNT(*) AS n,
        COALESCE(SUM(qty_remaining * COALESCE(last_price, entry_price)), 0) AS market_value
        FROM positions WHERE mode = 'paper' AND state = 'open' AND session_id = ?`)
        .get(positionSessionId) as { n: number; market_value: number };
      const finalEquity = round2(ledger.cash_usd + remaining.market_value);
      db.prepare(`UPDATE paper_session_ledgers SET high_water_usd = MAX(COALESCE(high_water_usd, 0), ?), updated_at = ? WHERE session_id = ?`)
        .run(finalEquity, at, positionSessionId);
      db.prepare(`UPDATE paper_sessions SET final_equity_usd = ?, realized_pnl_usd = ?, fees_usd = ?, open_positions = ?
        WHERE id = ? AND status = 'stopped'`)
        .run(finalEquity, ledger.realized_pnl_usd, ledger.fees_paid_usd, remaining.n, positionSessionId);
      rollupDaily(db, now(), 'paper', positionSessionId);
    }
    return {
      ok: true,
      duplicate: false,
      orderId,
      positionId: pos.id,
      reason: null,
      sizeUsd: proceeds,
      fillPrice,
      tokenAmount: qty,
      feeUsd,
      realizedPnlUsd: realized,
      quoteSource: 'reference',
      priceImpactPct: impactPct,
    };
  } catch (err) {
    recordBlocked(db, key, { tokenMint: pos.token_mint, pairAddress: pos.pair_address }, 'sell', 'rejected', `FILL_FAILED: ${String(err)}`, {
      positionId: pos.id,
    });
    return empty('FILL_FAILED');
  }
}

/** Today's realized P&L, for the daily-loss gate and the UI. */
export function dailyPnl(db: Db, day = todayKey()): number {
  const sessionId = activeSessionId(db);
  const filter = sessionId ? ' AND session_id = ?' : ' AND session_id IS NULL';
  const row = db.prepare(`SELECT COALESCE(SUM(net_pnl_usd), 0) AS pnl FROM trades
    WHERE mode = 'paper' AND side = 'sell' AND substr(executed_at, 1, 10) = ?${filter}`)
    .get(...(sessionId ? [day, sessionId] : [day])) as { pnl: number };
  return round2(row.pnl);
}

export function paperLedgerSnapshot(db: Db) {
  const p = loadPortfolio(db);
  const ledger = loadLedger(db);
  return { ...ledger, feesPaidUsd: p.fees_paid_usd, updatedAt: p.updated_at };
}
