/**
 * Live swap execution: quote → build swap transaction → sign → send → confirm → verify on chain →
 * reconcile the ledger. The same path runs in rehearsal (`rehearsal: true`), where a simulated
 * transport stands in for the network and every record is flagged as rehearsal, so the code that
 * will move real money is exercised before live mode is ever unlocked.
 *
 * There are no eligibility gates here (11 Dec 2026): a running live session whose wallet the
 * owner unlocked is the authorization. What still guards every order is mechanical — the
 * narrow signer, the gas reserve, idempotency, and on-chain verification before the ledger.
 *
 * Live money is native SOL (11 Dec 2026): a buy is SOL→token and a sell token→SOL, sized from
 * a dollar ticket at Jupiter's fresh SOL price, with the owner's gas reserve left untouched.
 * Dollars in the ledger are the SOL that moved, valued at that same price. Paper trading is a
 * different executor and stays in dollars. The 0.5% developer fee rides only when
 * execution/dev-fee.ts has verified its account on chain; otherwise the swap proceeds without
 * it and the order record says why.
 */
import type { Db } from '../db/client.js';
import type { SwapQuote } from './jupiter.js';
import { WSOL_MINT, getPriceSource, type SolPrice } from '../market-data/price-source.js';
import { SolPlanError, TOKEN_ACCOUNT_RENT_LAMPORTS, lamportsToUsd, planLiveBuy, planLiveSellGas } from './sol.js';
import { isFeeError, resolveDevFee, type DevFeeDecision } from './dev-fee.js';
import type { JupiterSwapClient } from './jupiter-swap.js';
import type { SolanaTransport, TransactionResult, SignatureStatus } from './solana-rpc.js';
import type { TradingSigner } from '../wallet/signer.js';
import { activeWallet } from '../wallet/store.js';

export interface LiveSettings {
  swap_fee_bps: number;
  priority_fee_usd: number;
  slippage_bps: number;
  /** Untouchable gas reserve in SOL (the owner's min_sol_reserve setting). */
  min_sol_reserve: number;
}

export interface LiveSwapRequest {
  side: 'buy' | 'sell';
  tokenMint: string;
  pairAddress?: string | null;
  symbol?: string | null;
  /** Buy: USD to spend. */
  amountUsd?: number;
  /** Sell: token amount in UI units together with its decimals. */
  tokenAmount?: number;
  decimals?: number;
  slippageBps?: number;
  idempotencyKey: string;
  positionId?: number | null;
  decisionId?: number | null;
  strategyKey?: string | null;
  expectedPrice?: number | null;
  takeProfitPct?: number;
  stopLossPct?: number;
  trailingStopPct?: number;
  rehearsal?: boolean;
  /** Live session this order belongs to (ls_…); stamped on order, position and trade. */
  sessionId?: string | null;
  lane?: string | null;
  signals?: Record<string, unknown> | null;
  entryLiquidityUsd?: number | null;
  /** Why a sell is happening (take_profit, stop_loss, …); written on the closed position. */
  exitReason?: string | null;
}

export type LiveStatus = 'filled' | 'rehearsed' | 'rejected' | 'duplicate' | 'unconfirmed';

export interface LiveResult {
  status: LiveStatus;
  mode: 'live' | 'rehearsal';
  orderId: number;
  tradeId: number | null;
  positionId: number | null;
  signature: string | null;
  error: string | null;
  quote: SwapQuote | null;
  programIds: string[];
  slot: number | null;
  onchainVerified: boolean;
  /** Lamports that moved (spent on a buy, received on a sell), exact integer string. */
  solLamports?: string | null;
  solPriceUsd?: number | null;
  devFee?: DevFeeDecision | null;
}

export interface LiveExecutorDeps {
  db: Db;
  settings: LiveSettings;
  signer: TradingSigner;
  jupiter: JupiterSwapClient;
  transport: SolanaTransport;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  confirmTimeoutMs?: number;
  confirmPollMs?: number;
  /** Jupiter SOL price; injectable so offline tests never touch the network. */
  solPrice?: () => Promise<SolPrice | null>;
  /** Environment the developer-fee switch is read from (tests). */
  devFeeEnv?: NodeJS.ProcessEnv;
  logger?: { info: (scope: string, message: string, meta?: Record<string, unknown>) => void; warn: (scope: string, message: string, meta?: Record<string, unknown>) => void };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface OrderRow {
  id: number;
  status: string;
}

function findOrder(db: Db, key: string): OrderRow | undefined {
  return db.prepare('SELECT id, status FROM orders WHERE idempotency_key = ?').get(key) as OrderRow | undefined;
}

function insertOrder(db: Db, req: LiveSwapRequest, mode: string, at: string, wallet: string | null): number {
  const info = db
    .prepare(
      `INSERT INTO orders
         (idempotency_key, created_at, updated_at, position_id, token_mint, pair_address, side, mode, status,
          amount_usd, token_amount, wallet_address, rehearsal, session_id, request_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      req.idempotencyKey,
      at,
      at,
      req.positionId ?? null,
      req.tokenMint,
      req.pairAddress ?? null,
      req.side,
      mode,
      req.amountUsd ?? null,
      req.tokenAmount ?? null,
      wallet,
      mode === 'rehearsal' ? 1 : 0,
      req.sessionId ?? null,
      // The request itself, so an uncertain order can be resolved against the chain later.
      // Mints, sizes and brakes only — no key material ever travels in a swap request.
      JSON.stringify(req),
    );
  return Number(info.lastInsertRowid);
}

function updateOrder(db: Db, id: number, fields: Record<string, unknown>, at: string): void {
  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const set = keys.map((key) => `${key} = ?`).join(', ');
  db.prepare(`UPDATE orders SET ${set}, updated_at = ? WHERE id = ?`).run(
    ...keys.map((key) => (typeof fields[key] === 'object' && fields[key] !== null ? JSON.stringify(fields[key]) : fields[key])),
    at,
    id,
  );
}

/** Signed raw-unit deltas for one owner and pair of mints, read from the confirmed transaction. */
export function verifiedDeltas(
  tx: TransactionResult,
  owner: string,
  inputMint: string,
  outputMint: string,
): { inRaw: bigint; outRaw: bigint } {
  const sum = (list: typeof tx.preTokenBalances, mint: string): bigint =>
    list
      .filter((balance) => balance.owner === owner && balance.mint === mint)
      .reduce((total, balance) => total + BigInt(balance.amount), 0n);
  const inDelta = sum(tx.postTokenBalances, inputMint) - sum(tx.preTokenBalances, inputMint);
  const outDelta = sum(tx.postTokenBalances, outputMint) - sum(tx.preTokenBalances, outputMint);
  return { inRaw: -inDelta, outRaw: outDelta };
}

/** Native lamport change for one wallet, from pre/post balances and the account keys. */
export function nativeSolDelta(tx: TransactionResult, wallet: string): bigint | null {
  const index = tx.accountKeys.indexOf(wallet);
  if (index < 0) return null;
  const pre = tx.preBalances[index];
  const post = tx.postBalances[index];
  if (pre === undefined || post === undefined) return null;
  return BigInt(post) - BigInt(pre);
}

export interface SolSwapVerification {
  ok: boolean;
  error: string | null;
  /** Token raw units received (buy) or sent (sell). */
  tokenRaw: bigint;
  /**
   * Lamports the ledger records: on a buy the ExactIn spend Jupiter was handed (the developer
   * fee is inside it), on a sell the native SOL that actually arrived plus the network fee.
   */
  solLamports: bigint;
  networkFeeLamports: bigint;
  nativeDeltaLamports: bigint | null;
}

/**
 * Verify a confirmed SOL swap against what was quoted. Native SOL is not a token balance —
 * the wSOL account is wrapped and closed inside the transaction — so the SOL side is read
 * from lamport balances, and the token side from token balances. The bounds are the honest
 * ones:
 *   - buy: tokens arrived, at least the slippage threshold when Jupiter stated one, and the
 *     wallet's total lamport drop is no more than the spend + network fee + two token-account
 *     rents. That ceiling is the drain alarm. No floor is enforced: unwrapping a pre-existing
 *     wSOL balance legitimately makes the drop smaller, and the ExactIn spend is the ledger fact.
 *   - sell: exactly the quoted token amount left (more would be a drain, less a different
 *     trade), and the SOL that arrived (native delta + network fee, which may include a wSOL
 *     rent refund) is positive and at least the slippage threshold when stated.
 */
export function verifySolSwap(input: {
  side: 'buy' | 'sell';
  tx: TransactionResult;
  wallet: string;
  tokenMint: string;
  quoteInRaw: string;
  otherAmountThreshold: string | null;
}): SolSwapVerification {
  const fee = BigInt(Math.max(0, Math.floor(input.tx.feeLamports || 0)));
  const delta = nativeSolDelta(input.tx, input.wallet);
  const fail = (error: string, tokenRaw = 0n, solLamports = 0n): SolSwapVerification => ({
    ok: false, error, tokenRaw, solLamports, networkFeeLamports: fee, nativeDeltaLamports: delta,
  });
  if (delta === null) return fail('the wallet is not in the confirmed transaction account keys, so the SOL side cannot be verified');
  const threshold = input.otherAmountThreshold ? BigInt(input.otherAmountThreshold) : null;
  const quoteIn = BigInt(input.quoteInRaw);

  if (input.side === 'buy') {
    const { outRaw } = verifiedDeltas(input.tx, input.wallet, WSOL_MINT, input.tokenMint);
    if (outRaw <= 0n) return fail(`no ${input.tokenMint.slice(0, 8)}… arrived in the wallet`);
    if (threshold !== null && outRaw < threshold) {
      return fail(`tokens received (${outRaw}) are below the quoted slippage threshold (${threshold})`, outRaw);
    }
    const dropped = -delta;
    const ceiling = quoteIn + fee + 2n * TOKEN_ACCOUNT_RENT_LAMPORTS;
    if (dropped > ceiling) {
      return fail(`the wallet dropped ${dropped} lamports, more than the ${quoteIn} spend + ${fee} fee + rent allowance — refusing to reconcile a transaction that took more than the ticket`, outRaw);
    }
    return { ok: true, error: null, tokenRaw: outRaw, solLamports: quoteIn, networkFeeLamports: fee, nativeDeltaLamports: delta };
  }

  const { inRaw } = verifiedDeltas(input.tx, input.wallet, input.tokenMint, WSOL_MINT);
  if (inRaw !== quoteIn) {
    return fail(`tokens sent (${inRaw}) are not the quoted ExactIn amount (${quoteIn})`, inRaw);
  }
  const received = delta + fee;
  if (received <= 0n) return fail('no SOL arrived for the tokens sent', inRaw);
  if (threshold !== null && received < threshold) {
    return fail(`SOL received (${received} lamports) is below the quoted slippage threshold (${threshold})`, inRaw, received);
  }
  return { ok: true, error: null, tokenRaw: inRaw, solLamports: received, networkFeeLamports: fee, nativeDeltaLamports: delta };
}

/** Rehearsal transport: deterministic confirmation derived from the quote, no network, flagged in the ledger. */
export function createRehearsalTransport(
  signature: string,
  plan: { wallet: string; inputMint: string; outputMint: string; inRaw: string; outRaw: string; side?: 'buy' | 'sell'; tokenMint?: string },
): SolanaTransport {
  let sends = 0;
  const status: SignatureStatus = { signature, slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' };
  const side = plan.side ?? (plan.inputMint === WSOL_MINT ? 'buy' : 'sell');
  const tokenMint = plan.tokenMint ?? (side === 'buy' ? plan.outputMint : plan.inputMint);
  return {
    lastError: () => null,
    async sendTransaction() {
      sends += 1;
      if (sends > 1) throw new Error('Rehearsal transport was reused for a second transaction');
      return signature;
    },
    async getSignatureStatuses(signatures) {
      return signatures.map(() => status);
    },
    async getTransaction() {
      const entry = (mint: string, amount: string) => ({ accountIndex: 1, mint, owner: plan.wallet, amount, decimals: 6 });
      // The same shape a real SOL swap leaves behind: the token balance moves, native lamports
      // move by the spend/proceeds plus the base fee, and no wSOL token balance survives the
      // unwrap. Rehearsal therefore exercises the real verification, not a friendlier one.
      const preLamports = 10_000_000_000;
      const postLamports =
        side === 'buy' ? preLamports - Number(BigInt(plan.inRaw)) - 5000 : preLamports + Number(BigInt(plan.outRaw)) - 5000;
      return {
        signature,
        slot: 1,
        blockTime: Math.floor(Date.now() / 1000),
        err: null,
        feeLamports: 5000,
        preTokenBalances: [entry(tokenMint, side === 'buy' ? '0' : plan.inRaw)],
        postTokenBalances: [entry(tokenMint, side === 'buy' ? plan.outRaw : '0')],
        preBalances: [preLamports],
        postBalances: [postLamports],
        accountKeys: [plan.wallet],
      };
    },
    async getBalance() {
      return 0;
    },
    async getAccountInfo() {
      return null;
    },
    async getMultipleAccountsBase64() {
      return [];
    },
  };
}

function modeOf(req: LiveSwapRequest): 'live' | 'rehearsal' {
  return req.rehearsal ? 'rehearsal' : 'live';
}

function ensurePortfolio(db: Db, mode: string, at: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO portfolio (mode, starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at)
     VALUES (?, 0, 0, 0, 0, 0, 0, ?)`,
  ).run(mode, at);
}

export class LiveExecutor {
  constructor(private readonly deps: LiveExecutorDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  async execute(req: LiveSwapRequest): Promise<LiveResult> {
    const db = this.deps.db;
    const mode = modeOf(req);
    const at = this.now().toISOString();
    const base: LiveResult = {
      status: 'rejected',
      mode,
      orderId: 0,
      tradeId: null,
      positionId: null,
      signature: null,
      error: null,
      quote: null,
      programIds: [],
      slot: null,
      onchainVerified: false,
    };

    const wallet = activeWallet(db);
    if (!wallet) return this.reject(null, mode, at, 'NO_WALLET: no trading wallet configured');
    if (findOrder(db, req.idempotencyKey)) {
      const existing = findOrder(db, req.idempotencyKey)!;
      return { ...base, status: 'duplicate', orderId: existing.id, error: 'DUPLICATE: this order key was already executed' };
    }

    const orderId = insertOrder(db, req, mode, at, wallet.address);
    base.orderId = orderId;

    if (req.tokenMint === WSOL_MINT) {
      return this.fail(db, orderId, at, 'BAD_REQUEST: SOL is the live money itself, not a token to swap into', base);
    }
    const inputMint = req.side === 'buy' ? WSOL_MINT : req.tokenMint;
    const outputMint = req.side === 'buy' ? req.tokenMint : WSOL_MINT;
    // The token's own decimals, both directions. (The USDC era hardcoded 6 on buys, which
    // would have misread every 9-decimal memecoin position by a thousand times.)
    const decimals = req.decimals ?? 6;

    // Size the ticket in SOL before asking Jupiter for anything: fresh SOL price, gas reserve
    // untouched on a buy, gas actually present on a sell. Rehearsal plans against a simulated
    // balance — its job is to exercise the path, not to require a funded wallet — but the
    // conversion and the reserve math are the real ones.
    const solPrice = this.deps.solPrice ? await this.deps.solPrice() : await getPriceSource().solPriceUsd();
    let rawAmount: bigint;
    let priorityLamports: bigint;
    let solPriceUsd: number;
    try {
      const balanceLamports =
        mode === 'live' ? BigInt(Math.max(0, Math.floor(await this.deps.transport.getBalance(wallet.address)))) : 1_000_000_000_000n;
      if (req.side === 'buy') {
        const plan = planLiveBuy({
          amountUsd: req.amountUsd ?? 0,
          solPrice,
          balanceLamports,
          minSolReserve: this.deps.settings.min_sol_reserve,
          priorityFeeUsd: this.deps.settings.priority_fee_usd,
        });
        rawAmount = plan.spendLamports;
        priorityLamports = plan.priorityLamports;
        solPriceUsd = plan.solPriceUsd;
      } else {
        const gas = planLiveSellGas({ solPrice, balanceLamports, priorityFeeUsd: this.deps.settings.priority_fee_usd });
        priorityLamports = gas.priorityLamports;
        solPriceUsd = gas.solPriceUsd;
        rawAmount = BigInt(Math.round((req.tokenAmount ?? 0) * 10 ** decimals));
        if (rawAmount <= 0n) throw new SolPlanError('Sell amount must be positive.', 'BAD_AMOUNT');
      }
    } catch (err) {
      if (err instanceof SolPlanError) return this.fail(db, orderId, at, `${err.code}: ${err.message}`, base);
      return this.fail(db, orderId, at, `PLAN_FAILED: ${err instanceof Error ? err.message : String(err)}`, base);
    }
    base.solPriceUsd = solPriceUsd;

    // One fee decision, before the quote. Inactive is a normal, logged state — an
    // uninitialised fee account or DEV_FEE_BPS=0 never costs the user their swap.
    let devFee = await resolveDevFee({
      mode,
      inputMint,
      outputMint,
      transport: this.deps.transport,
      env: this.deps.devFeeEnv,
      now: this.deps.now,
    });
    base.devFee = devFee;
    if (mode === 'live') {
      this.deps.logger?.[devFee.active ? 'info' : 'warn']('live', devFee.reason, { bps: devFee.bps, feeAccount: devFee.feeAccount });
    }

    const askQuote = (withFee: boolean) =>
      this.deps.jupiter.quote({
        inputMint,
        outputMint,
        amount: rawAmount.toString(),
        slippageBps: req.slippageBps ?? this.deps.settings.slippage_bps,
        ...(withFee ? { platformFeeBps: devFee.bps } : {}),
      });

    let bundle = await askQuote(devFee.active);
    if (!bundle) {
      return this.fail(db, orderId, at, `NO_ROUTE: ${this.deps.jupiter.lastError() ?? 'Jupiter returned no quote'}`, base);
    }
    let swap = await this.deps.jupiter.buildSwap(bundle, wallet.address, {
      prioritizationFeeLamports: Number(priorityLamports),
      ...(devFee.active ? { feeAccount: devFee.feeAccount } : {}),
    });
    if (!swap && devFee.active && isFeeError(this.deps.jupiter.lastError())) {
      // The one fee fallback: Jupiter refused the fee itself. The fee steps aside, a FRESH
      // quote without it is asked for (a fee-bearing quote is never reused), and the user's
      // swap continues. Any other build error is the swap's own and is not swallowed here.
      this.deps.logger?.warn('live', 'Jupiter refused the developer fee; continuing without it', {
        error: this.deps.jupiter.lastError(),
      });
      devFee = { ...devFee, active: false, reason: `developer fee inactive: Jupiter refused the fee account (${this.deps.jupiter.lastError()}); the swap proceeded without it` };
      base.devFee = devFee;
      bundle = await askQuote(false);
      if (!bundle) {
        return this.fail(db, orderId, at, `NO_ROUTE: ${this.deps.jupiter.lastError() ?? 'Jupiter returned no quote'}`, base);
      }
      swap = await this.deps.jupiter.buildSwap(bundle, wallet.address, { prioritizationFeeLamports: Number(priorityLamports) });
    }
    if (!swap) {
      return this.fail(db, orderId, at, `BUILD_FAILED: ${this.deps.jupiter.lastError() ?? 'no swap transaction'}`, base);
    }
    const quote = bundle.quote;
    base.quote = quote;
    const expectedPrice = expectedPriceFor(req, quote, decimals, solPriceUsd);
    updateOrder(
      db,
      orderId,
      {
        status: 'quoted',
        expected_price: expectedPrice,
        price_impact_pct: quote.priceImpactPct,
        slippage_bps: quote.slippageBps,
        quote_out_amount: quote.outAmount,
        sol_price_usd: solPriceUsd,
        dev_fee_bps: devFee.active ? devFee.bps : 0,
        dev_fee_reported: devFee.active ? (quote.platformFee?.amount ?? null) : null,
        dev_fee_account: devFee.active ? devFee.feeAccount : null,
        dev_fee_reason: devFee.reason,
        // The exact raw ExactIn, so an uncertain order settles against the chain
        // with the number that was really sent, never a rounded reconstruction.
        request_json: JSON.stringify({ ...req, quoteInRaw: quote.inAmount }),
      },
      at,
    );

    let signed;
    try {
      const arm = this.deps.signer.arm(req.idempotencyKey);
      signed = await this.deps.signer.signSwap(swap.swapTransaction, arm.token);
    } catch (err) {
      return this.fail(db, orderId, at, `SIGN_REFUSED: ${(err as Error).message}`, base);
    }
    base.programIds = signed.programIds;
    updateOrder(
      db,
      orderId,
      {
        status: 'signed',
        signature: signed.signature,
        raw_json: { programIds: signed.programIds, quote: quote.routeLabels, rehearsal: mode === 'rehearsal' },
      },
      at,
    );

    let transport = this.deps.transport;
    if (mode === 'rehearsal') {
      transport = createRehearsalTransport(signed.signature, {
        wallet: wallet.address,
        inputMint,
        outputMint,
        inRaw: quote.inAmount,
        outRaw: quote.outAmount,
        side: req.side,
        tokenMint: req.tokenMint,
      });
    }

    let signature: string;
    try {
      signature = await transport.sendTransaction(signed.signedTxBase64);
    } catch (err) {
      return this.fail(db, orderId, at, `SEND_FAILED: ${(err as Error).message}`, base);
    }
    if (signature !== signed.signature) {
      return this.fail(db, orderId, at, 'SIGNATURE_MISMATCH: RPC returned a different signature', base);
    }
    base.signature = signature;
    updateOrder(db, orderId, { status: 'sent' }, at);

    const confirmation = await this.confirm(transport, signature);
    if (confirmation.kind === 'failed') {
      return this.fail(db, orderId, at, `TX_FAILED: ${JSON.stringify(confirmation.err)}`, base, signature);
    }
    if (confirmation.kind === 'timeout') {
      updateOrder(db, orderId, { status: 'unconfirmed', error: 'CONFIRM_TIMEOUT' }, at);
      return { ...base, status: 'unconfirmed', error: 'CONFIRM_TIMEOUT: not confirmed in time; verify before retrying' };
    }

    const tx = await transport.getTransaction(signature);
    if (!tx) {
      updateOrder(db, orderId, { status: 'confirmed', error: 'VERIFY_UNAVAILABLE', onchain_verified: 0 }, at);
      return {
        ...base,
        status: 'unconfirmed',
        error: 'VERIFY_UNAVAILABLE: transaction confirmed but could not be read back; not reconciled',
      };
    }
    if (tx.err) {
      return this.fail(db, orderId, at, `ONCHAIN_ERROR: ${JSON.stringify(tx.err)}`, base, signature);
    }
    const verification = verifySolSwap({
      side: req.side,
      tx,
      wallet: wallet.address,
      tokenMint: req.tokenMint,
      quoteInRaw: quote.inAmount,
      otherAmountThreshold: quote.otherAmountThreshold,
    });
    if (!verification.ok) {
      return this.fail(db, orderId, at, `VERIFY_MISMATCH: ${verification.error}`, base, signature);
    }
    base.solLamports = verification.solLamports.toString();

    let reconciled: { status: LiveStatus; tradeId: number; positionId: number | null; signature: string };
    try {
      reconciled = this.reconcile({
        req,
        mode,
        orderId,
        at,
        wallet,
        quote,
        tx,
        verification,
        solPriceUsd,
        signature,
        decimals,
        expectedPrice,
      });
    } catch (err) {
      const message = (err as Error).message;
      updateOrder(db, orderId, { status: 'confirmed', error: `RECONCILE_FAILED: ${message}`, onchain_verified: 0 }, at);
      return {
        ...base,
        status: 'unconfirmed',
        error: `RECONCILE_FAILED: on-chain swap verified but the ledger write failed (${message})`,
        signature,
        slot: tx.slot,
      };
    }
    return { ...base, ...reconciled, slot: tx.slot, onchainVerified: mode === 'live' };
  }

  /**
   * Settle one uncertain live order against the chain — the only honest way out of a timeout
   * or a restart. Never re-sends anything:
   *   - no signature stored  → the transaction was never broadcast (the signature is written
   *     before sending), so the order is failed as abandoned;
   *   - chain says error     → failed;
   *   - chain has it         → verified exactly like a fresh fill and reconciled once;
   *   - chain has never seen it and it is old enough that its blockhash is long dead → failed;
   *   - anything else        → still uncertain, and it keeps blocking retries.
   */
  async resolveUncertain(orderId: number, options: { expiredAfterMs?: number } = {}): Promise<{ orderId: number; outcome: 'filled' | 'failed' | 'still_uncertain'; detail: string }> {
    const db = this.deps.db;
    const at = this.now().toISOString();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
    if (!order) return { orderId, outcome: 'failed', detail: 'order not found' };
    if (order.status === 'confirmed' && order.onchain_verified === 1 && !order.error) {
      return { orderId, outcome: 'filled', detail: 'already confirmed and verified' };
    }
    if (!['pending', 'quoted', 'signed', 'sent', 'unconfirmed', 'confirmed'].includes(String(order.status))) {
      return { orderId, outcome: order.status === 'failed' || order.status === 'rejected' ? 'failed' : 'filled', detail: `already ${String(order.status)}` };
    }
    const signature = typeof order.signature === 'string' && order.signature ? order.signature : null;
    if (!signature) {
      updateOrder(db, orderId, { status: 'failed', error: 'ABANDONED_BEFORE_SEND: no signature was ever stored, so nothing was broadcast' }, at);
      return { orderId, outcome: 'failed', detail: 'never broadcast (no signature)' };
    }
    let tx = null;
    try { tx = await this.deps.transport.getTransaction(signature); } catch { tx = null; }
    if (!tx) {
      let status = null;
      try { status = (await this.deps.transport.getSignatureStatuses([signature]))[0] ?? null; } catch { status = null; }
      if (status?.err) {
        updateOrder(db, orderId, { status: 'failed', error: `TX_FAILED: ${JSON.stringify(status.err)}` }, at);
        return { orderId, outcome: 'failed', detail: 'the chain reports the transaction failed' };
      }
      const ageMs = this.now().getTime() - Date.parse(String(order.created_at));
      if (!status && ageMs > (options.expiredAfterMs ?? 10 * 60_000)) {
        updateOrder(db, orderId, { status: 'failed', error: 'EXPIRED_UNSEEN: the chain never saw it and its blockhash is long dead' }, at);
        return { orderId, outcome: 'failed', detail: 'never landed; blockhash expired' };
      }
      return { orderId, outcome: 'still_uncertain', detail: 'the chain cannot answer yet; retries stay blocked' };
    }
    if (tx.err) {
      updateOrder(db, orderId, { status: 'failed', error: `ONCHAIN_ERROR: ${JSON.stringify(tx.err)}` }, at);
      return { orderId, outcome: 'failed', detail: 'on-chain error' };
    }
    const req = (order.request_json ? JSON.parse(String(order.request_json)) : null) as LiveSwapRequest | null;
    const wallet = activeWallet(db);
    if (!req || !wallet) return { orderId, outcome: 'still_uncertain', detail: 'confirmed on chain but the original request is missing; a human must look' };
    const decimals = req.decimals ?? 6;
    const solPriceUsd = Number(order.sol_price_usd ?? 0) || (this.deps.solPrice ? (await this.deps.solPrice())?.priceUsd ?? 0 : 0);
    if (!solPriceUsd) return { orderId, outcome: 'still_uncertain', detail: 'confirmed on chain; waiting for a SOL price to book it' };
    const quoteIn = (req as { quoteInRaw?: string }).quoteInRaw ?? (req.side === 'buy'
      ? String(BigInt(Math.floor(((req.amountUsd ?? 0) / solPriceUsd) * 1e9)))
      : String(BigInt(Math.round((req.tokenAmount ?? 0) * 10 ** decimals))));
    const verification = verifySolSwap({ side: req.side, tx, wallet: wallet.address, tokenMint: req.tokenMint, quoteInRaw: quoteIn, otherAmountThreshold: null });
    if (!verification.ok) {
      updateOrder(db, orderId, { status: 'confirmed', error: `VERIFY_MISMATCH: ${verification.error}` }, at);
      return { orderId, outcome: 'still_uncertain', detail: `confirmed but verification disagrees: ${verification.error}` };
    }
    try {
      this.reconcile({
        req, mode: 'live', orderId, at, wallet,
        quote: { inAmount: quoteIn, outAmount: String(verification.tokenRaw) } as SwapQuote,
        tx, verification, solPriceUsd, signature, decimals, expectedPrice: req.expectedPrice ?? null,
      });
    } catch (err) {
      return { orderId, outcome: 'still_uncertain', detail: `verified on chain but the ledger write failed: ${(err as Error).message}` };
    }
    return { orderId, outcome: 'filled', detail: 'confirmed on chain and booked exactly once' };
  }

  private async confirm(
    transport: SolanaTransport,
    signature: string,
  ): Promise<{ kind: 'confirmed' | 'failed' | 'timeout'; err?: unknown }> {
    const timeout = this.deps.confirmTimeoutMs ?? 45_000;
    const pollMs = this.deps.confirmPollMs ?? 1_500;
    const sleep = this.deps.sleep ?? defaultSleep;
    const started = Date.now();
    for (;;) {
      let status: SignatureStatus | null = null;
      try {
        const statuses = await transport.getSignatureStatuses([signature]);
        status = statuses[0] ?? null;
      } catch {
        status = null;
      }
      if (status?.err) return { kind: 'failed', err: status.err };
      if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
        return { kind: 'confirmed' };
      }
      if (Date.now() - started >= timeout) return { kind: 'timeout' };
      await sleep(pollMs);
    }
  }

  private reconcile(input: {
    req: LiveSwapRequest;
    mode: 'live' | 'rehearsal';
    orderId: number;
    at: string;
    wallet: { address: string };
    quote: SwapQuote;
    tx: TransactionResult;
    verification: SolSwapVerification;
    solPriceUsd: number;
    signature: string;
    decimals: number;
    expectedPrice: number | null;
  }): { status: LiveStatus; tradeId: number; positionId: number | null; signature: string } {
    const { db } = this.deps;
    const { req, mode, orderId, at, tx, verification, solPriceUsd, signature, decimals } = input;
    // The SOL that moved, in dollars at the price the ticket was sized on. Pool fees, slippage
    // and the developer fee are already inside these numbers (Jupiter's outAmount is net), so
    // the only fee line added is the network fee the chain actually charged — the old modelled
    // swap_fee_bps estimate would double-count costs the fill already paid.
    const solUsd = lamportsToUsd(verification.solLamports, solPriceUsd);
    const tokenQty = Number(verification.tokenRaw) / 10 ** decimals;
    const price = solUsd / tokenQty;
    const feeUsd = Math.round(lamportsToUsd(verification.networkFeeLamports, solPriceUsd) * 1e6) / 1e6;

    const write = db.transaction((): { status: LiveStatus; tradeId: number; positionId: number | null; signature: string } => {
      let positionId: number | null = input.req.positionId ?? null;
      let pnl: number | null = null;

      if (req.side === 'buy') {
        const info = db
          .prepare(
            `INSERT INTO positions
               (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at, entry_price, entry_amount_usd,
                token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct,
                high_water_price, entry_fee_usd, quote_source, decision_id, notes, entry_sol_lamports, session_id, lane, signals_json, entry_liquidity_usd, last_liquidity_usd, token_decimals)
             VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'jupiter', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            req.tokenMint,
            req.pairAddress ?? '',
            req.symbol ?? null,
            req.strategyKey ?? null,
            mode,
            at,
            price,
            solUsd,
            tokenQty,
            tokenQty,
            // Cost basis carries the network fee too: it was real money out of the wallet.
            solUsd + feeUsd,
            req.takeProfitPct ?? 20,
            req.stopLossPct ?? 10,
            req.trailingStopPct ?? 10,
            price,
            feeUsd,
            req.decisionId ?? null,
            `${mode === 'rehearsal' ? 'REHEARSAL' : 'LIVE'} ${signature.slice(0, 12)}`,
            verification.solLamports.toString(),
            req.sessionId ?? null,
            req.lane ?? null,
            req.signals ? JSON.stringify(req.signals) : null,
            req.entryLiquidityUsd ?? null,
            req.entryLiquidityUsd ?? null,
            decimals,
          );
        positionId = Number(info.lastInsertRowid);
        if (mode === 'live') {
          ensurePortfolio(db, mode, at);
          db.prepare(
            `UPDATE portfolio
                SET cash_usd = cash_usd - ?, fees_paid_usd = fees_paid_usd + ?, updated_at = ?
              WHERE mode = ?`,
          ).run(solUsd + feeUsd, feeUsd, at, mode);
        }
      } else {
        const position =
          positionId !== null
            ? (db.prepare('SELECT * FROM positions WHERE id = ?').get(positionId) as Record<string, unknown> | undefined)
            : (db
                .prepare(`SELECT * FROM positions WHERE token_mint = ? AND mode = ? AND state = 'open' ORDER BY id DESC LIMIT 1`)
                .get(req.tokenMint, mode) as Record<string, unknown> | undefined);
        if (!position) throw new Error('SELL_WITHOUT_POSITION');
        positionId = Number(position.id);
        const qtyRemaining = Number(position.qty_remaining);
        const closedQty = Math.min(qtyRemaining, tokenQty);
        const costPortion = (Number(position.cost_basis_usd) * closedQty) / (qtyRemaining || 1);
        pnl = Math.round((solUsd - costPortion - feeUsd) * 100) / 100;
        const remaining = Math.max(0, qtyRemaining - closedQty);
        db.prepare(
          `UPDATE positions
              SET qty_remaining = ?, cost_basis_usd = MAX(0, cost_basis_usd - ?), realized_pnl_usd = realized_pnl_usd + ?,
                  fees_usd = fees_usd + ?, last_price = ?, last_checked_at = ?,
                  state = CASE WHEN ? <= 0.0000001 THEN 'closed' ELSE state END,
                  closed_at = CASE WHEN ? <= 0.0000001 THEN ? ELSE closed_at END,
                  exit_reason = CASE WHEN ? <= 0.0000001 THEN ? ELSE exit_reason END
            WHERE id = ?`,
        ).run(remaining, costPortion, pnl, feeUsd, price, at, remaining, remaining, at, remaining, req.exitReason ?? 'live-sell', positionId);
        if (mode === 'live') {
          ensurePortfolio(db, mode, at);
          db.prepare(
            `UPDATE portfolio
                SET cash_usd = cash_usd + ?, fees_paid_usd = fees_paid_usd + ?, realized_pnl_usd = realized_pnl_usd + ?, updated_at = ?
              WHERE mode = ?`,
          ).run(solUsd - feeUsd, feeUsd, pnl, at, mode);
        }
      }

      const trade = db
        .prepare(
          `INSERT INTO trades
             (order_id, position_id, token_mint, symbol, side, mode, executed_at, price, amount_usd, token_amount,
              gross_pnl_usd, fees_usd, net_pnl_usd, strategy_key, signature, sol_lamports, sol_price_usd, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          orderId,
          positionId,
          req.tokenMint,
          req.symbol ?? null,
          req.side,
          mode,
          at,
          price,
          req.side === 'buy' ? solUsd : solUsd,
          tokenQty,
          pnl === null ? null : Math.round((pnl + feeUsd) * 100) / 100,
          feeUsd,
          pnl,
          req.strategyKey ?? null,
          mode === 'rehearsal' ? null : signature,
          verification.solLamports.toString(),
          solPriceUsd,
          req.sessionId ?? null,
        );

      updateOrder(
        db,
        orderId,
        {
          status: mode === 'rehearsal' ? 'rehearsed' : 'confirmed',
          position_id: positionId,
          executed_price: price,
          fee_usd: feeUsd,
          verified_out_amount: String(verification.tokenRaw),
          sol_lamports: verification.solLamports.toString(),
          network_fee_lamports: verification.networkFeeLamports.toString(),
          confirmed_slot: tx.slot,
          confirmed_at: at,
          onchain_verified: mode === 'live' ? 1 : 0,
        },
        at,
      );

      return {
        status: mode === 'rehearsal' ? 'rehearsed' : 'filled',
        tradeId: Number(trade.lastInsertRowid),
        positionId,
        signature,
      };
    });

    return write();
  }

  private reject(_id: number | null, mode: 'live' | 'rehearsal', at: string, message: string): LiveResult {
    return {
      status: 'rejected',
      mode,
      orderId: 0,
      tradeId: null,
      positionId: null,
      signature: null,
      error: message,
      quote: null,
      programIds: [],
      slot: null,
      onchainVerified: false,
    };
  }

  private fail(db: Db, orderId: number, at: string, message: string, base: LiveResult, signature?: string): LiveResult {
    updateOrder(db, orderId, { status: 'failed', error: message, signature: signature ?? null }, at);
    return { ...base, status: 'rejected', error: message, signature: signature ?? null };
  }
}

function expectedPriceFor(req: LiveSwapRequest, quote: SwapQuote, decimals: number, solPriceUsd: number): number | null {
  if (req.expectedPrice && req.expectedPrice > 0) return req.expectedPrice;
  if (req.side === 'buy') {
    const inUsd = lamportsToUsd(BigInt(quote.inAmount), solPriceUsd);
    const tokens = Number(quote.outAmount) / 10 ** decimals;
    return tokens > 0 ? inUsd / tokens : null;
  }
  const tokens = Number(quote.inAmount) / 10 ** decimals;
  const outUsd = lamportsToUsd(BigInt(quote.outAmount), solPriceUsd);
  return tokens > 0 ? outUsd / tokens : null;
}

export function createLiveExecutor(deps: LiveExecutorDeps): LiveExecutor {
  return new LiveExecutor(deps);
}
