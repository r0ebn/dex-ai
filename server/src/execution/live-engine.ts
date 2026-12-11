/**
 * The autonomous live loop: the same hunters, the same decisions, real SOL.
 *
 * The scanner and P6 approve candidates exactly as they do for paper; when a
 * live session is running they hand the approved candidate to `buy()` here
 * instead of the paper executor. Exits reuse the paper lifecycle's pure
 * rules (the owner's TP/SL/trailing per position, behaviour brake, P6 time
 * rules) and sell through the Jupiter executor. Nothing in this file reads
 * or writes a paper row.
 *
 * Money safety, mechanically:
 *   - one idempotency key per decision (buy) and per sell attempt; an order
 *     whose fate is uncertain BLOCKS further orders on that mint/position
 *     until reconciliation settles it against the chain — never a blind retry;
 *   - the session budget in SOL caps what open positions may commit at once,
 *     on top of the executor's untouchable gas reserve;
 *   - sells are sized from the smaller of the ledger and the chain, and a
 *     position the chain no longer shows is flagged, never silently closed;
 *   - reconciliation at start and on a rhythm resolves uncertain orders and
 *     compares SOL + token balances with the book, in writing.
 */
import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import type { Logger } from '../lib/logger.js';
import { createLiveExecutor, type LiveExecutor, type LiveResult, type LiveSwapRequest } from './live.js';
import type { JupiterSwapClient } from './jupiter-swap.js';
import type { SolanaTransport } from './solana-rpc.js';
import type { TradingSigner } from '../wallet/signer.js';
import { activeWallet } from '../wallet/store.js';
import { activeLiveSession, recordLiveEvent, uncertainLiveOrders } from '../trading/live-session.js';
import { ticketSettingsFor } from '../trading/session-strategies.js';
import { evaluateExit, evaluateMarkExit, latestMarks, trailingStopPrice, type MarketMark } from '../positions/lifecycle.js';
import type { PositionRow } from '../positions/types.js';
import { paperSettings } from './paper.js';
import { getPriceSource, type PriceSource } from '../market-data/price-source.js';
import { getMintInfo } from '../market-data/rpc.js';
import { tradingBlock } from '../safety/breakers.js';
import { clearFillBlock, recordFillBlock } from './fill-block.js';

export interface LiveCandidate {
  tokenMint: string;
  pairAddress: string;
  symbol: string | null;
  strategyKey: string | null;
  decisionId: number | null;
  desiredUsd: number;
  expectedPrice: number;
  liquidityUsd: number | null;
  lane?: string | null;
  signals?: Record<string, unknown> | null;
}

export interface LiveBuyOutcome {
  ok: boolean;
  reason: string | null;
  positionId: number | null;
  sizeUsd: number;
  status: string;
}

export interface LiveEngineDeps {
  db: Db;
  logger: Logger;
  signer: TradingSigner;
  jupiter: JupiterSwapClient;
  transport: SolanaTransport;
  prices?: PriceSource;
  now?: () => Date;
  /** Test seam: a fake swap executor. Production always builds the real one. */
  executor?: Pick<LiveExecutor, 'execute' | 'resolveUncertain'>;
  decimalsFor?: (mint: string) => Promise<number | null>;
  notify?: (kind: string, text: string) => void;
}

export interface LiveEngine {
  buy(candidate: LiveCandidate): Promise<LiveBuyOutcome>;
  manageExits(marks?: Map<string, MarketMark>): Promise<{ checked: number; exits: { positionId: number; reason: string; status: string; error: string | null }[]; errors: string[] }>;
  reconcile(reason: string): Promise<Record<string, unknown>>;
  readonly executor: Pick<LiveExecutor, 'execute' | 'resolveUncertain'>;
}

export function liveExecutionSettings(db: Db) {
  const settings = getSettings(db);
  return {
    swap_fee_bps: Number(settings.swap_fee_bps ?? 0),
    priority_fee_usd: Number(settings.priority_fee_usd ?? 0),
    slippage_bps: Number(settings.max_slippage_bps ?? 100),
    min_sol_reserve: Number(settings.min_sol_reserve ?? 0.05),
  };
}

export function createLiveEngine(deps: LiveEngineDeps): LiveEngine {
  const { db, logger, signer, transport } = deps;
  const now = deps.now ?? (() => new Date());
  const prices = deps.prices ?? getPriceSource();
  const executor =
    deps.executor ??
    createLiveExecutor({
      db,
      settings: liveExecutionSettings(db),
      signer,
      jupiter: deps.jupiter,
      transport,
      logger,
      now: deps.now,
      solPrice: () => prices.solPriceUsd(),
    });
  const decimalsFor = deps.decimalsFor ?? (async (mint: string) => (await getMintInfo(mint).catch(() => null))?.decimals ?? null);
  let exitRunning = false;

  async function buy(c: LiveCandidate): Promise<LiveBuyOutcome> {
    // Every refusal lands on the decision too, with its code and the exact
    // sentence (and figures) it was refused on, so the Brain never shrugs.
    const refuse = (reason: string, sizeUsd = 0, code = 'LIVE_REFUSED', detail: Record<string, unknown> = {}): LiveBuyOutcome => {
      recordFillBlock(db, c.decisionId, { code, mode: 'live', detail: { message: reason, ...detail } });
      return { ok: false, reason, positionId: null, sizeUsd, status: 'refused' };
    };
    const session = activeLiveSession(db);
    if (!session) return refuse('no live session is running', 0, 'NO_LIVE_SESSION');
    if (getSettings(db).system_paused === true) return refuse('the engine is paused', 0, 'SYSTEM_PAUSED');
    const block = tradingBlock(db);
    if (block.blocked) return refuse(`a technical guard is open: ${block.reasons.map((r) => r.key).join(', ')}`, 0, 'TECHNICAL_GUARD', { breakers: block.reasons });
    if (!signer.status().unlocked) return refuse('the wallet is locked; start live again with the wallet password', 0, 'WALLET_LOCKED');
    if (db.prepare(`SELECT 1 FROM positions WHERE mode = 'live' AND state = 'open' AND token_mint = ?`).get(c.tokenMint)) {
      return refuse('already holding this coin live', 0, 'DUPLICATE_POSITION');
    }
    const uncertain = uncertainLiveOrders(db).find((o) => o.token_mint === c.tokenMint);
    if (uncertain) {
      return refuse(`order #${String(uncertain.id)} on this coin is still uncertain (${String(uncertain.status)}); reconciliation must settle it before any new order`, 0, 'UNCERTAIN_ORDER', { orderId: uncertain.id, orderStatus: uncertain.status });
    }
    const ticket = ticketSettingsFor(db, c.strategyKey, 'live');
    if (!ticket) return refuse(`strategy ${c.strategyKey ?? 'unknown'} is not on the live ticket`, 0, 'STRATEGY_NOT_SELECTED', { strategyKey: c.strategyKey });

    // Size in SOL when the ticket says SOL: the lane factor the scanner applied
    // to the dollar figure (Trial = half) is carried over, then repriced fresh.
    let amountUsd = c.desiredUsd;
    let spendLamports: bigint;
    const solPrice = await prices.solPriceUsd().catch(() => null);
    if (!solPrice || !(solPrice.priceUsd > 0) || solPrice.stale) return refuse('no fresh Jupiter SOL price to size real money on', 0, 'STALE_SOL_PRICE', { stale: solPrice?.stale ?? null, priceUsd: solPrice?.priceUsd ?? null });
    if (ticket.sizeSol) {
      const factor = ticket.sizeUsd > 0 ? Math.min(1, c.desiredUsd / ticket.sizeUsd) : 1;
      spendLamports = BigInt(Math.floor(ticket.sizeSol * factor * 1e9));
      amountUsd = (Number(spendLamports) / 1e9) * solPrice.priceUsd;
    } else {
      spendLamports = BigInt(Math.floor((amountUsd / solPrice.priceUsd) * 1e9));
    }
    // Session budget: open live positions of THIS session plus this buy may
    // never commit more SOL than the owner put on the ticket.
    const committed = (db
      .prepare(`SELECT COALESCE(SUM(CAST(entry_sol_lamports AS INTEGER)), 0) AS n FROM positions WHERE mode = 'live' AND state = 'open' AND session_id = ?`)
      .get(session.id) as { n: number }).n;
    if (BigInt(Math.floor(committed)) + spendLamports > BigInt(session.budget_sol_lamports)) {
      return refuse(
        `the session budget is committed: ${(committed / 1e9).toFixed(4)} SOL open + ${(Number(spendLamports) / 1e9).toFixed(4)} SOL asked, budget ${(Number(session.budget_sol_lamports) / 1e9).toFixed(4)} SOL`,
        amountUsd,
        'SESSION_BUDGET',
        { committedSol: committed / 1e9, askedSol: Number(spendLamports) / 1e9, budgetSol: Number(session.budget_sol_lamports) / 1e9 },
      );
    }
    const decimals = await decimalsFor(c.tokenMint);
    if (decimals === null || decimals < 0 || decimals > 18) return refuse('the mint decimals could not be read from the chain; refusing to guess with real money', amountUsd, 'DECIMALS_UNKNOWN');

    const req: LiveSwapRequest = {
      side: 'buy',
      tokenMint: c.tokenMint,
      pairAddress: c.pairAddress,
      symbol: c.symbol,
      amountUsd,
      decimals,
      idempotencyKey: `live:${session.id}:buy:${c.decisionId ? `decision:${c.decisionId}` : `mint:${c.tokenMint}`}`,
      decisionId: c.decisionId,
      strategyKey: c.strategyKey,
      expectedPrice: c.expectedPrice,
      takeProfitPct: ticket.takeProfitPct,
      stopLossPct: ticket.stopLossPct,
      trailingStopPct: ticket.trailingPct,
      sessionId: session.id,
      lane: c.lane ?? null,
      signals: c.signals ?? null,
      entryLiquidityUsd: c.liquidityUsd,
    };
    const result: LiveResult = await executor.execute(req);
    recordLiveEvent(db, session.id, `buy_${result.status}`, {
      mint: c.tokenMint, symbol: c.symbol, strategy: c.strategyKey, orderId: result.orderId,
      positionId: result.positionId, signature: result.signature, error: result.error, amountUsd,
    }, now());
    if (result.status === 'filled') {
      clearFillBlock(db, c.decisionId);
      logger.info('live', `LIVE BUY ${c.symbol ?? c.tokenMint} $${amountUsd.toFixed(2)}`, { positionId: result.positionId, signature: result.signature });
      deps.notify?.('buy', `LIVE BUY #${result.positionId ?? '?'} ${c.symbol ?? c.tokenMint.slice(0, 6)} $${amountUsd.toFixed(2)} · real money`);
      return { ok: true, reason: null, positionId: result.positionId, sizeUsd: amountUsd, status: result.status };
    }
    // The executor's own verdict (NO_ROUTE, SEND_FAILED, an uncertain order
    // still awaiting reconciliation, …), kept verbatim on the decision.
    const [head, ...rest] = (result.error ?? result.status).split(':');
    recordFillBlock(db, c.decisionId, {
      code: /^[A-Z_]+$/.test((head ?? '').trim()) ? (head as string).trim() : 'LIVE_ORDER_FAILED',
      mode: 'live',
      detail: { message: rest.join(':').trim() || (result.error ?? result.status), orderStatus: result.status, orderId: result.orderId, sizeUsd: amountUsd },
    });
    return { ok: false, reason: result.error ?? result.status, positionId: result.positionId, sizeUsd: amountUsd, status: result.status };
  }

  async function manageExits(marks?: Map<string, MarketMark>) {
    const exits: { positionId: number; reason: string; status: string; error: string | null }[] = [];
    const errors: string[] = [];
    const session = activeLiveSession(db);
    const open = db.prepare(`SELECT * FROM positions WHERE mode = 'live' AND state = 'open' ORDER BY opened_at ASC`).all() as (PositionRow & { token_decimals: number | null })[];
    if (!session || exitRunning) return { checked: 0, exits, errors };
    if (!signer.status().unlocked) return { checked: 0, exits, errors: ['wallet locked; live exits cannot sign'] };
    exitRunning = true;
    try {
      const at = now();
      const cfg = paperSettings(getSettings(db));
      const book = marks ?? latestMarks(db);
      const wallet = activeWallet(db);
      let chain: Map<string, { rawAmount: string; decimals: number }> | null = null;
      if (wallet && transport.getTokenBalances) {
        chain = new Map((await transport.getTokenBalances(wallet.address).catch(() => [])).map((b) => [b.mint, b]));
      }
      for (const pos of open) {
        const mark = book.get(pos.token_mint);
        const priceUsd = mark?.priceUsd ?? pos.last_price ?? pos.entry_price;
        const highWater = Math.max(pos.high_water_price ?? pos.entry_price, priceUsd);
        db.prepare(
          `UPDATE positions SET last_price = ?, last_checked_at = ?, high_water_price = ?, stop_price = ?,
             last_liquidity_usd = COALESCE(?, last_liquidity_usd) WHERE id = ? AND mode = 'live'`,
        ).run(priceUsd, at.toISOString(), highWater, trailingStopPrice(pos.entry_price, highWater, pos.stop_loss_pct, pos.trailing_stop_pct), mark?.liquidityUsd ?? null, pos.id);
        const hydrated = { ...pos, last_price: priceUsd, high_water_price: highWater, last_liquidity_usd: mark?.liquidityUsd ?? pos.last_liquidity_usd };
        const decision = mark ? evaluateMarkExit(hydrated, mark, cfg, at) : evaluateExit(hydrated, priceUsd, cfg, at);
        if (!decision) continue;
        const uncertain = uncertainLiveOrders(db).find((o) => Number(o.position_id) === pos.id || o.token_mint === pos.token_mint);
        if (uncertain) {
          errors.push(`position ${pos.id}: order #${String(uncertain.id)} is uncertain (${String(uncertain.status)}); exit waits for reconciliation, never a blind retry`);
          continue;
        }
        const decimals = pos.token_decimals ?? (await decimalsFor(pos.token_mint));
        if (decimals === null) { errors.push(`position ${pos.id}: decimals unknown; refusing to sell a guessed power of ten`); continue; }
        let qty = pos.qty_remaining;
        if (chain) {
          const held = chain.get(pos.token_mint);
          const chainQty = held ? Number(held.rawAmount) / 10 ** held.decimals : 0;
          if (chainQty <= 0) {
            errors.push(`position ${pos.id}: the chain shows none of this token; flagged for reconciliation, not silently closed`);
            recordLiveEvent(db, session.id, 'position_missing_on_chain', { positionId: pos.id, mint: pos.token_mint }, at);
            continue;
          }
          qty = Math.min(qty, chainQty);
        }
        const attempt = (db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE mode = 'live' AND side = 'sell' AND position_id = ?`).get(pos.id) as { n: number }).n + 1;
        try {
          const result = await executor.execute({
            side: 'sell',
            tokenMint: pos.token_mint,
            pairAddress: pos.pair_address,
            symbol: pos.symbol,
            tokenAmount: qty,
            decimals,
            idempotencyKey: `live:sell:${pos.id}:attempt:${attempt}`,
            positionId: pos.id,
            strategyKey: pos.strategy_key,
            expectedPrice: decision.priceUsd,
            sessionId: pos.session_id ?? session.id,
            exitReason: decision.reason,
          });
          exits.push({ positionId: pos.id, reason: decision.reason, status: result.status, error: result.error });
          recordLiveEvent(db, session.id, `sell_${result.status}`, { positionId: pos.id, reason: decision.reason, detail: decision.detail, orderId: result.orderId, signature: result.signature, error: result.error }, at);
          if (result.status === 'filled') {
            logger.info('live', `LIVE SELL #${pos.id} ${pos.symbol ?? pos.token_mint} — ${decision.reason}`, { signature: result.signature });
            deps.notify?.('exit', `LIVE SELL #${pos.id} ${pos.symbol ?? pos.token_mint.slice(0, 6)} — ${decision.reason.replace(/_/g, '-').toUpperCase()} · real money`);
          }
        } catch (err) {
          errors.push(`position ${pos.id}: ${String(err)}`);
        }
      }
      return { checked: open.length, exits, errors };
    } finally {
      exitRunning = false;
    }
  }

  async function reconcile(reason: string): Promise<Record<string, unknown>> {
    const at = now();
    const wallet = activeWallet(db);
    const session = activeLiveSession(db);
    const resolved: unknown[] = [];
    for (const order of uncertainLiveOrders(db)) {
      resolved.push(await executor.resolveUncertain(Number(order.id)).catch((err: unknown) => ({ orderId: order.id, outcome: 'still_uncertain', detail: String(err) })));
    }
    const warnings: string[] = [];
    let balanceSol: number | null = null;
    let tokenChecks: Record<string, unknown>[] = [];
    if (wallet) {
      balanceSol = await transport.getBalance(wallet.address).then((l) => l / 1e9).catch(() => null);
      if (balanceSol === null) warnings.push('the RPC could not read the SOL balance');
      if (transport.getTokenBalances) {
        const chain = new Map((await transport.getTokenBalances(wallet.address).catch(() => [])).map((b) => [b.mint, b]));
        const open = db.prepare(`SELECT id, token_mint, symbol, qty_remaining, token_decimals FROM positions WHERE mode = 'live' AND state = 'open'`).all() as Record<string, unknown>[];
        tokenChecks = open.map((p) => {
          const held = chain.get(String(p.token_mint));
          const chainQty = held ? Number(held.rawAmount) / 10 ** held.decimals : 0;
          const bookQty = Number(p.qty_remaining);
          const ok = chainQty > 0 && Math.abs(chainQty - bookQty) / Math.max(bookQty, 1e-12) < 0.01;
          if (!ok) warnings.push(`position #${String(p.id)} ${String(p.symbol ?? p.token_mint)}: book ${bookQty}, chain ${chainQty}`);
          return { positionId: p.id, mint: p.token_mint, bookQty, chainQty, ok };
        });
      }
    }
    const report: Record<string, unknown> = {
      at: at.toISOString(), reason, wallet: wallet?.address ?? null, balanceSol,
      resolvedOrders: resolved, stillUncertain: uncertainLiveOrders(db).map((o) => o.id),
      tokenChecks, warnings,
    };
    if (session) {
      db.prepare(`UPDATE live_sessions SET last_reconciled_at = ?, reconcile_json = ? WHERE id = ?`).run(at.toISOString(), JSON.stringify(report), session.id);
    }
    recordLiveEvent(db, session?.id ?? null, 'reconciled', { reason, warnings, stillUncertain: report.stillUncertain }, at);
    if (warnings.length) logger.warn('live', 'Live reconciliation warnings', { warnings });
    return report;
  }

  return { buy, manageExits, reconcile, executor };
}
