import { describe, expect, it } from 'vitest';
import { makeDb } from './helpers.js';
import { PASSPHRASE, JUPITER, buildTransaction, seedWallet } from './wallet-helpers.js';
import {
  LIVE_SETTINGS,
  USDC_MINT,
  fakeSwapClient,
  fakeTransport,
  meetGates,
  testSolPrice,
} from './live-helpers.js';
import { createSigner, type TradingSigner } from '../src/wallet/signer.js';
import { createLiveExecutor, verifiedDeltas, type LiveExecutorDeps } from '../src/execution/live.js';
import { assertLiveAllowed, evaluateLiveGates, LiveGateError } from '../src/wallet/live-gates.js';
import { recordSecurityCheck } from '../src/wallet/store.js';

const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'; // a memecoin, not SOL itself
const WSOL = 'So11111111111111111111111111111111111111112';
const DAY = 86_400_000;

function setup() {
  const db = makeDb();
  const { seed, address } = seedWallet(db);
  const signer = createSigner({ db, passphrase: () => PASSPHRASE });
  signer.unlock();
  return { db, seed, address, signer };
}

function executor(
  db: ReturnType<typeof makeDb>,
  signer: TradingSigner,
  address: string,
  txBase64: string | (() => string),
  opts: { inRaw?: string; outRaw?: string; status?: 'confirmed' | 'failed'; txErr?: unknown; swap?: boolean; quote?: boolean; confirmTimeoutMs?: number; side?: 'buy' | 'sell' } = {},
) {
  const jupiter = fakeSwapClient(txBase64, { swap: opts.swap, quote: opts.quote, inAmount: opts.inRaw ?? (opts.side === 'sell' ? '40000000' : '50000000'), outAmount: opts.outRaw });
  const sell = opts.side === 'sell';
  const transport = fakeTransport({
    wallet: address,
    inputMint: sell ? MINT : WSOL,
    outputMint: sell ? WSOL : MINT,
    // $10 at the $200 test SOL price is 0.05 SOL.
    inRaw: opts.inRaw ?? (sell ? '40000000' : '50000000'),
    outRaw: opts.outRaw ?? (sell ? '5000000' : '1000000000'),
    status: opts.status,
    txErr: opts.txErr,
  });
  const live = createLiveExecutor({
    db,
    settings: LIVE_SETTINGS,
    signer,
    jupiter,
    transport,
    confirmTimeoutMs: opts.confirmTimeoutMs ?? 0,
    confirmPollMs: 1,
    solPrice: testSolPrice,
    devFeeEnv: {},
  } satisfies LiveExecutorDeps);
  return { jupiter, transport, live };
}

describe('live gates', () => {
  it('starts fully locked on a fresh database and names every missing gate', () => {
    const { db } = setup();
    const report = evaluateLiveGates(db);
    expect(report.allMet).toBe(false);
    expect(report.missing.sort()).toEqual(['owner', 'paper', 'security', 'wallet']);
    for (const gate of report.gates) {
      expect(gate.detail.length).toBeGreaterThan(0);
      expect(gate.action.length).toBeGreaterThan(0);
    }
    expect(() => assertLiveAllowed(db)).toThrow(LiveGateError);
  });

  it('counts real paper days and fills, and refuses a stale security run', () => {
    const { db, address } = setup();
    meetGates(db, address);
    const fresh = evaluateLiveGates(db);
    expect(fresh.allMet).toBe(true);
    expect(fresh.gates.find((gate) => gate.key === 'paper')?.detail).toMatch(/Paper day 14 of 14/);
    expect(fresh.gates.find((gate) => gate.key === 'paper')?.detail).toMatch(/12\/10 paper fills/);

    recordSecurityCheck(db, { total: 5, failed: 1 });
    const failing = evaluateLiveGates(db);
    expect(failing.allMet).toBe(false);
    expect(failing.missing).toContain('security');
  });

  it('locks again when the stored wallet is not the authorized one', () => {
    const { db, address } = setup();
    meetGates(db, address);
    db.prepare('UPDATE wallets SET verified_at = NULL WHERE address = ?').run(address);
    const report = evaluateLiveGates(db);
    expect(report.missing).toContain('wallet');
  });
});

describe('verified on-chain deltas', () => {
  it('reads spent and received raw amounts from token balance changes', () => {
    const tx = {
      signature: 'sig',
      slot: 1,
      blockTime: 1,
      err: null,
      feeLamports: 0,
      preTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: 'wallet', amount: '25000000', decimals: 6 },
        { accountIndex: 2, mint: MINT, owner: 'wallet', amount: '500', decimals: 6 },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: 'wallet', amount: '15000000', decimals: 6 },
        { accountIndex: 2, mint: MINT, owner: 'wallet', amount: '1500', decimals: 6 },
      ],
      preBalances: [],
      postBalances: [],
      accountKeys: ['wallet'],
    };
    const deltas = verifiedDeltas(tx, 'wallet', USDC_MINT, MINT);
    expect(deltas.inRaw).toBe(10_000_000n);
    expect(deltas.outRaw).toBe(1000n);
  });
});

describe('rehearsal runs the whole path and changes nothing live', () => {
  it('quotes, builds, signs, confirms, verifies and reconciles a buy as rehearsal', async () => {
    const { db, signer, address } = setup();
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const { live, transport } = executor(db, signer, address, tx);
    const result = await live.execute({
      side: 'buy',
      tokenMint: MINT,
      amountUsd: 10,
      decimals: 6,
      idempotencyKey: 'rehearsal-buy-1',
      rehearsal: true,
    });
    expect(result.status).toBe('rehearsed');
    expect(result.signature).toBeTruthy();
    expect(result.programIds).toContain(JUPITER);
    expect(result.onchainVerified).toBe(false);
    expect(transport.sent).toHaveLength(0);

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(result.orderId) as Record<string, unknown>;
    expect(order.mode).toBe('rehearsal');
    expect(order.status).toBe('rehearsed');
    expect(order.rehearsal).toBe(1);
    expect(order.onchain_verified).toBe(0);

    const position = db.prepare('SELECT * FROM positions WHERE mode = ?').get('rehearsal') as Record<string, unknown>;
    expect(position.state).toBe('open');
    expect(Number(position.qty_remaining)).toBeCloseTo(1000, 6);
    expect(Number(position.entry_price)).toBeCloseTo(0.01, 6);

    const trade = db.prepare('SELECT * FROM trades WHERE mode = ?').get('rehearsal') as Record<string, unknown>;
    expect(trade.signature).toBeNull();
    expect(Number(trade.amount_usd)).toBeCloseTo(10, 6);

    const liveCash = db.prepare(`SELECT cash_usd FROM portfolio WHERE mode = 'live'`).get() as { cash_usd: number } | undefined;
    expect(liveCash).toBeUndefined();
  });

  it('rehearses a sell that closes part of the position', async () => {
    const { db, signer, address } = setup();
    const buyTx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const buy = executor(db, signer, address, buyTx);
    await buy.live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, decimals: 6, idempotencyKey: 'r-buy-2', rehearsal: true });

    const sellTx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const sell = executor(db, signer, address, sellTx, { side: 'sell', inRaw: '40000000', outRaw: '5000000' });
    const result = await sell.live.execute({
      side: 'sell',
      tokenMint: MINT,
      tokenAmount: 40,
      decimals: 6,
      idempotencyKey: 'r-sell-2',
      rehearsal: true,
    });
    expect(result.status).toBe('rehearsed');
    const position = db.prepare(`SELECT * FROM positions WHERE mode = 'rehearsal' ORDER BY id DESC LIMIT 1`).get() as Record<string, unknown>;
    expect(Number(position.qty_remaining)).toBeCloseTo(960, 6);
    const trades = db.prepare(`SELECT side, mode FROM trades WHERE mode = 'rehearsal' ORDER BY id`).all() as { side: string }[];
    expect(trades.map((trade) => trade.side)).toEqual(['buy', 'sell']);
  });

  it('rejects when Jupiter has no route or no swap transaction', async () => {
    const { db, signer, address } = setup();
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const noRoute = executor(db, signer, address, tx, { quote: false });
    const first = await noRoute.live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'r-noroute', rehearsal: true });
    expect(first.status).toBe('rejected');
    expect(first.error).toMatch(/NO_ROUTE/);

    const noSwap = executor(db, signer, address, tx, { swap: false });
    const second = await noSwap.live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'r-noswap', rehearsal: true });
    expect(second.status).toBe('rejected');
    expect(second.error).toMatch(/BUILD_FAILED/);
  });
});

describe('live execution', () => {
  it('refuses live orders while the gates are closed and records why', async () => {
    const { db, signer, address } = setup();
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const { live, transport } = executor(db, signer, address, tx);
    const result = await live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'locked-1' });
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/LIVE_LOCKED/);
    expect(transport.sent).toHaveLength(0);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(result.orderId) as Record<string, unknown>;
    expect(order.status).toBe('rejected');
    expect(String(order.error)).toMatch(/LIVE_LOCKED/);
  });

  it('fills a live buy only when every gate is open, and reconciles the ledger', async () => {
    const { db, signer, address } = setup();
    meetGates(db, address);
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const { live, transport, jupiter } = executor(db, signer, address, tx);
    const result = await live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, decimals: 6, idempotencyKey: 'live-buy-1' });
    expect(result.status).toBe('filled');
    expect(result.onchainVerified).toBe(true);
    expect(transport.sent).toHaveLength(1);
    expect(jupiter.buildCalls).toBe(1);

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(result.orderId) as Record<string, unknown>;
    expect(order.status).toBe('confirmed');
    expect(order.onchain_verified).toBe(1);
    expect(order.wallet_address).toBe(address);
    expect(order.signature).toBe(result.signature);

    const trade = db.prepare(`SELECT * FROM trades WHERE mode = 'live'`).get() as Record<string, unknown>;
    expect(trade.signature).toBe(result.signature);
    const portfolio = db.prepare(`SELECT cash_usd, fees_paid_usd FROM portfolio WHERE mode = 'live'`).get() as {
      cash_usd: number;
      fees_paid_usd: number;
    };
    // $10 of SOL plus the 5,000-lamport network fee at $200/SOL — no modelled fee on top.
    expect(portfolio.cash_usd).toBeCloseTo(-10.001, 3);
    expect(portfolio.fees_paid_usd).toBeCloseTo(0.001, 6);
    expect(order.sol_lamports).toBe('50000000');
    expect(Number(order.sol_price_usd)).toBe(200);
    // The developer fee account is not initialised in this fake chain: inactive, stated.
    expect(order.dev_fee_bps).toBe(0);
    expect(String(order.dev_fee_reason)).toMatch(/inactive/);
  });

  it('does not reconcile a transaction that failed on chain', async () => {
    const { db, signer, address } = setup();
    meetGates(db, address);
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const { live } = executor(db, signer, address, tx, { txErr: { InstructionError: [0, 'Custom'] } });
    const result = await live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'onchain-err-1' });
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/ONCHAIN_ERROR/);
    const trades = db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE mode = 'live'`).get() as { n: number };
    expect(trades.n).toBe(0);
  });

  it('reports an unconfirmed transaction instead of pretending it filled', async () => {
    const { db, signer, address } = setup();
    meetGates(db, address);
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const { live } = executor(db, signer, address, tx, { status: 'failed' });
    const result = await live.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'unconfirmed-1' });
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/TX_FAILED/);
  });

  it('records a verified-but-unreconciled swap when the sell has no position', async () => {
    const { db, signer, address } = setup();
    meetGates(db, address);
    const tx = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const { live } = executor(db, signer, address, tx, { side: 'sell', inRaw: '40000000', outRaw: '5000000' });
    const result = await live.execute({
      side: 'sell',
      tokenMint: MINT,
      tokenAmount: 40,
      decimals: 6,
      idempotencyKey: 'sell-no-position',
    });
    expect(result.status).toBe('unconfirmed');
    expect(result.error).toMatch(/RECONCILE_FAILED/);
    const trades = db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE mode = 'live'`).get() as { n: number };
    expect(trades.n).toBe(0);
  });
});
