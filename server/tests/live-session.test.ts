/**
 * The simple product + real live loop, offline: sign-in off by default, the
 * big switch, a live session with a fake executor (buy, budget, idempotency,
 * uncertain orders, exits, reconciliation, graceful stop), paper untouched,
 * and DexScreener links from stored data only. No network, no real money.
 */
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { makeDb, quietLogger } from './helpers.js';
import { PASSPHRASE, seedWallet } from './wallet-helpers.js';
import { testPriceSource } from './live-helpers.js';
import { createApp } from '../src/app.js';
import { createSigner } from '../src/wallet/signer.js';
import { createLiveEngine } from '../src/execution/live-engine.js';
import type { LiveResult, LiveSwapRequest } from '../src/execution/live.js';
import { activeLiveSession, liveStatePayload, startLiveSession, stopLiveSession } from '../src/trading/live-session.js';
import { dexscreenerUrl } from '../src/api/sahabat.js';
import { ownerAuthEnabled } from '../src/config/env.js';
import { setOwnerPassphrase } from '../src/auth/owner.js';
import type { Db } from '../src/db/client.js';

const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const PAIR = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj';
const market = {} as never;

function fakeTransport(balance = 2_000_000_000, tokens: { mint: string; rawAmount: string; decimals: number }[] = []) {
  return {
    async sendTransaction() { throw new Error('never in tests'); },
    async getSignatureStatuses() { return [null]; },
    async getTransaction() { return null; },
    async getBalance() { return balance; },
    async getMultipleAccountsBase64() { return []; },
    async getAccountInfo() { return null; },
    async getTokenBalances() { return tokens; },
    lastError: () => null,
  };
}

/** A fake swap executor with the real one's bookkeeping shape and idempotency. */
function fakeExecutor(db: Db, opts: { unconfirmed?: boolean } = {}) {
  const calls: LiveSwapRequest[] = [];
  return {
    calls,
    async execute(req: LiveSwapRequest): Promise<LiveResult> {
      calls.push(req);
      const at = new Date().toISOString();
      const existing = db.prepare('SELECT id FROM orders WHERE idempotency_key = ?').get(req.idempotencyKey) as { id: number } | undefined;
      const base = { mode: 'live' as const, tradeId: null, positionId: null, signature: null, error: null, quote: null, programIds: [], slot: null, onchainVerified: true };
      if (existing) return { ...base, status: 'duplicate', orderId: existing.id, error: 'DUPLICATE' };
      const info = db.prepare(
        `INSERT INTO orders (idempotency_key, created_at, updated_at, position_id, token_mint, pair_address, side, mode, status, amount_usd, session_id, request_json, signature, onchain_verified)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, 1)`,
      ).run(req.idempotencyKey, at, at, req.positionId ?? null, req.tokenMint, req.pairAddress ?? null, req.side,
        opts.unconfirmed ? 'unconfirmed' : 'confirmed', req.amountUsd ?? null, req.sessionId ?? null, JSON.stringify(req), 'fakesig');
      const orderId = Number(info.lastInsertRowid);
      if (opts.unconfirmed) return { ...base, status: 'unconfirmed', orderId, signature: 'fakesig', error: 'CONFIRM_TIMEOUT' };
      if (req.side === 'buy') {
        const pos = db.prepare(
          `INSERT INTO positions (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at, entry_price,
             entry_amount_usd, token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct,
             high_water_price, session_id, lane, entry_sol_lamports, token_decimals, decision_id)
           VALUES (?, ?, ?, ?, 'live', 'open', ?, ?, ?, 1000, 1000, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(req.tokenMint, req.pairAddress ?? '', req.symbol, req.strategyKey, at, req.expectedPrice ?? 0.02, req.amountUsd,
          req.amountUsd, req.takeProfitPct, req.stopLossPct, req.trailingStopPct, req.expectedPrice ?? 0.02, req.sessionId,
          req.lane ?? null, String(BigInt(Math.floor(((req.amountUsd ?? 0) / 200) * 1e9))), req.decimals ?? 6, req.decisionId ?? null);
        const positionId = Number(pos.lastInsertRowid);
        db.prepare(`INSERT INTO trades (order_id, position_id, token_mint, symbol, side, mode, executed_at, price, amount_usd, token_amount, fees_usd, strategy_key, signature, session_id)
          VALUES (?, ?, ?, ?, 'buy', 'live', ?, ?, ?, 1000, 0.001, ?, 'fakesig', ?)`).run(orderId, positionId, req.tokenMint, req.symbol, at, req.expectedPrice ?? 0.02, req.amountUsd, req.strategyKey, req.sessionId);
        return { ...base, status: 'filled', orderId, positionId, signature: 'fakesig' };
      }
      db.prepare(`UPDATE positions SET state = 'closed', closed_at = ?, qty_remaining = 0, realized_pnl_usd = 4, exit_reason = ? WHERE id = ?`)
        .run(at, req.exitReason ?? 'live-sell', req.positionId);
      db.prepare(`INSERT INTO trades (order_id, position_id, token_mint, symbol, side, mode, executed_at, price, amount_usd, token_amount, fees_usd, net_pnl_usd, strategy_key, signature, session_id)
        VALUES (?, ?, ?, ?, 'sell', 'live', ?, ?, 24, ?, 0.001, 4, ?, 'fakesig', ?)`).run(orderId, req.positionId, req.tokenMint, req.symbol, at, req.expectedPrice ?? 0.024, req.tokenAmount, req.strategyKey, req.sessionId);
      return { ...base, status: 'filled', orderId, positionId: req.positionId ?? null, signature: 'fakesig' };
    },
    async resolveUncertain(orderId: number) {
      db.prepare(`UPDATE orders SET status = 'failed', error = 'EXPIRED_UNSEEN' WHERE id = ?`).run(orderId);
      return { orderId, outcome: 'failed' as const, detail: 'never landed' };
    },
  };
}

function setup(opts: { unconfirmed?: boolean; tokens?: { mint: string; rawAmount: string; decimals: number }[] } = {}) {
  const db = makeDb({ paper_trading_state: 'stopped' });
  const { address } = seedWallet(db);
  const signer = createSigner({ db, passphrase: () => PASSPHRASE });
  signer.unlock();
  const executor = fakeExecutor(db, opts);
  const engine = createLiveEngine({
    db, logger: quietLogger, signer, jupiter: {} as never,
    transport: fakeTransport(2_000_000_000, opts.tokens ?? [{ mint: MINT, rawAmount: '1000000000', decimals: 6 }]),
    prices: testPriceSource() as never, executor, decimalsFor: async () => 6,
  });
  const session = startLiveSession(db, {
    budgetSol: 0.5, strategyKeys: ['momentum'],
    strategySettings: { momentum: { takeProfitPct: 20, stopLossPct: 10, trailingPct: 10, maxPositions: 5, sizeSol: 0.1, sizeUsd: 20 } },
    walletAddress: address, balanceLamports: 2_000_000_000n, solPriceUsd: 200,
  });
  return { db, address, signer, executor, engine, session };
}

const candidate = (decisionId = 1, mint = MINT) => ({
  tokenMint: mint, pairAddress: PAIR, symbol: 'BONK', strategyKey: 'momentum', decisionId,
  desiredUsd: 20, expectedPrice: 0.02, liquidityUsd: 500_000, lane: 'istimewa', signals: { story: 'test' },
});

describe('sign-in off by default, optional by env', () => {
  it('the env rule is explicit opt-in only', () => {
    expect(ownerAuthEnabled({})).toBe(false);
    expect(ownerAuthEnabled({ OWNER_AUTH_ENABLED: 'true' })).toBe(true);
    expect(ownerAuthEnabled({ OWNER_AUTH_ENABLED: 'maybe' })).toBe(false);
  });

  it('the dashboard API answers with no session, but cross-site writes are still refused', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const app = createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
    const session = await request(app).get('/api/auth/session').expect(200);
    expect(session.body).toMatchObject({ authenticated: true, authEnabled: false });
    await request(app).get('/api/mode').expect(200);
    await request(app).get('/api/live/state').expect(200);
    await request(app).post('/api/mode').set('Origin', 'https://evil.example').send({ mode: 'live' }).expect(403);
    await request(app).post('/api/mode').set('Sec-Fetch-Site', 'cross-site').send({ mode: 'live' }).expect(403);
    // Key export never opens without owner sign-in.
    seedWallet(db);
    await request(app).post('/api/wallet/export/authorize').send({ passphrase: 'x'.repeat(14), address: 'whatever' }).expect(400);
  });

  it('an old database with a stored passphrase still opens with no password (11 Dec lockout)', async () => {
    // The owner's real install: a passphrase from before sign-in became
    // opt-in, OWNER_AUTH_ENABLED absent. The server said authEnabled:false
    // all along; the frontend demanded a CSRF token that never exists and
    // showed "Welcome back" on every reload. This pins the server half —
    // configured:true must never re-lock anything — and the client half is
    // gatePhaseFor in client/tests/owner-gate.test.tsx.
    const db = makeDb({ paper_trading_state: 'stopped' });
    setOwnerPassphrase(db, 'an-old-forgotten-owner-password');
    const app = createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
    const session = await request(app).get('/api/auth/session').expect(200);
    expect(session.body).toEqual({
      configured: true, authenticated: true, authEnabled: false,
      csrfToken: null, expiresAt: null, setupLocked: true,
    });
    await request(app).get('/api/mode').expect(200);
    await request(app).get('/api/status').expect(200);
    await request(app).get('/api/live/state').expect(200);
  });

  it('a wallet created with sign-in off is encrypted at rest and never returned plain', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const app = createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
    const res = await request(app).post('/api/wallet').send({ walletPassphrase: 'a-long-wallet-password' }).expect(201);
    expect(JSON.stringify(res.body)).not.toMatch(/private|seed|secret/i);
    const row = db.prepare('SELECT encrypted_seed FROM wallets').get() as { encrypted_seed: string };
    expect(row.encrypted_seed).toMatch(/scrypt|aes|gcm/i);
    expect(row.encrypted_seed).not.toContain('a-long-wallet-password');
  });
});

describe('the big switch and starting live over HTTP', () => {
  it('locks while a session runs, demands the wallet password, then starts and reconciles', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const { address } = seedWallet(db);
    const signer = createSigner({ db, passphrase: () => undefined });
    const executor = fakeExecutor(db);
    const transport = fakeTransport();
    const engine = createLiveEngine({ db, logger: quietLogger, signer, jupiter: {} as never, transport, prices: testPriceSource() as never, executor, decimalsFor: async () => 6 });
    const app = createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent', signer, transport: transport as never, prices: testPriceSource() as never, liveEngine: engine });

    await request(app).post('/api/mode').send({ mode: 'live' }).expect(200);
    const ticket = { budgetSol: 0.5, strategyKeys: ['momentum'], strategySettings: { momentum: { sizeSol: 0.1, sizeUsd: 20 } }, confirmed: true };
    await request(app).post('/api/live/start').send({ ...ticket, walletPassphrase: 'wrong-password-entirely' }).expect(403);
    expect(activeLiveSession(db)).toBeNull();
    const started = await request(app).post('/api/live/start').send({ ...ticket, walletPassphrase: PASSPHRASE }).expect(201);
    expect(started.body.state.status).toBe('running');
    expect(started.body.state.session.walletAddress).toBe(address);
    expect(started.body.reconcile.balanceSol).toBe(2);
    // The switch locks while real money runs; paper cannot start either.
    await request(app).post('/api/mode').send({ mode: 'paper' }).expect(409);
    await request(app).post('/api/paper/start').send({ strategyKeys: ['momentum'] }).expect(409);
    const stopped = await request(app).post('/api/live/stop').expect(200);
    expect(stopped.body.state.status).toBe('stopped');
    expect(signer.status().unlocked).toBe(false);
    await request(app).post('/api/mode').send({ mode: 'paper' }).expect(200);
  });

  it('refuses a budget the wallet cannot cover with the gas reserve aside', () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const { address } = seedWallet(db);
    expect(() => startLiveSession(db, { budgetSol: 1.98, strategyKeys: ['momentum'], walletAddress: address, balanceLamports: 2_000_000_000n, solPriceUsd: 200 }))
      .toThrow(/gas reserve/);
  });
});

describe('the autonomous live loop, offline', () => {
  it('buys in SOL size, never twice for one decision, and respects the budget', async () => {
    const { db, engine, executor, session } = setup();
    const first = await engine.buy(candidate(1));
    expect(first.ok).toBe(true);
    expect(executor.calls[0]?.amountUsd).toBeCloseTo(20); // 0.1 SOL at $200
    expect(executor.calls[0]).toMatchObject({ takeProfitPct: 20, stopLossPct: 10, trailingStopPct: 10, sessionId: session.id });
    const again = await engine.buy(candidate(1));
    expect(again.ok).toBe(false); // already holding; the decision key would duplicate anyway
    expect((db.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = 'live'`).get() as { n: number }).n).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = 'paper'`).get() as { n: number }).n).toBe(0);
  });

  it('an uncertain order blocks retries until reconciliation settles it', async () => {
    const { engine, executor } = setup({ unconfirmed: true });
    const first = await engine.buy(candidate(2));
    expect(first.status).toBe('unconfirmed');
    const retry = await engine.buy(candidate(3));
    expect(retry.ok).toBe(false);
    expect(retry.reason).toMatch(/uncertain/);
    expect(executor.calls).toHaveLength(1); // never a blind second send
    const report = await engine.reconcile('test');
    expect(report.stillUncertain).toEqual([]);
  });

  it('exits on the owner brakes, books the live journal apart from paper, stops gracefully', async () => {
    const { db, engine } = setup();
    await engine.buy(candidate(1));
    const marks = new Map([[MINT, { priceUsd: 0.0245, liquidityUsd: 500_000, chgM5Pct: 2, chgH1Pct: 9, capturedAt: new Date().toISOString() }]]);
    const result = await engine.manageExits(marks as never);
    expect(result.exits).toHaveLength(1);
    expect(result.exits[0]).toMatchObject({ reason: 'take_profit', status: 'filled' });
    const state = liveStatePayload(db);
    expect(state.openPositions).toHaveLength(0);
    expect(state.closedPositions[0]?.exitReason).toBe('take_profit');
    expect(state.trades.map((t) => t.side).sort()).toEqual(['buy', 'sell']);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE mode = 'paper'`).get() as { n: number }).n).toBe(0);
    // Graceful stop leaves open positions alone.
    await engine.buy(candidate(4));
    const stopped = stopLiveSession(db, { reason: 'owner_stop' });
    expect(stopped.openPositions).toBe(1);
    expect((db.prepare(`SELECT state FROM positions WHERE mode = 'live' ORDER BY id DESC`).get() as { state: string }).state).toBe('open');
    const after = await engine.manageExits(marks as never);
    expect(after.checked).toBe(0); // no session, no signing
  });

  it('reconciliation flags a position the chain no longer shows', async () => {
    const { engine } = setup({ tokens: [] });
    await engine.buy(candidate(1));
    const report = await engine.reconcile('test');
    expect((report.warnings as string[]).join(' ')).toMatch(/chain 0/);
  });
});

describe('DexScreener links from stored data only', () => {
  it('prefers the stored pair URL, then the pair, then the token; invents nothing', () => {
    expect(dexscreenerUrl({ mint: MINT, pairAddress: PAIR, storedUrl: `https://dexscreener.com/solana/${PAIR}` })).toBe(`https://dexscreener.com/solana/${PAIR}`);
    expect(dexscreenerUrl({ mint: MINT, pairAddress: PAIR, storedUrl: 'https://evil.example/x' })).toBe(`https://dexscreener.com/solana/${PAIR}`);
    expect(dexscreenerUrl({ mint: MINT, pairAddress: '' })).toBe(`https://dexscreener.com/solana/${MINT}`);
    expect(dexscreenerUrl({ mint: 'not-an-address', pairAddress: 'nope' })).toBeNull();
  });
});
