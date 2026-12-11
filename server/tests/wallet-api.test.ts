import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFileDb, quietLogger, authedApp } from './helpers.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { createSigner } from '../src/wallet/signer.js';
import type { Db } from '../src/db/client.js';
import { decodeBase58 } from '../src/wallet/base58.js';
import { PASSPHRASE, JUPITER, buildTransaction } from './wallet-helpers.js';
import { fakeSwapClient, fakeTransport, testPriceSource } from './live-helpers.js';

const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const WSOL = 'So11111111111111111111111111111111111111112';
const market = {} as DexScreenerClient;

let db: Db;
let cleanup: () => void;

function makeApp(options: { wallet?: boolean; tx?: boolean } = {}) {
  const env = process.env.WALLET_PASSPHRASE;
  const signer = createSigner({ db, passphrase: () => process.env.WALLET_PASSPHRASE, lookupLoader: async () => ({}) });
  const address = (db.prepare('SELECT address FROM wallets WHERE is_active = 1').get() as { address: string } | undefined)?.address;
  const transaction = buildTransaction({ feePayer: address ?? '11111111111111111111111111111111', instructions: [{ programId: JUPITER }] });
  const jupiter = fakeSwapClient(transaction, { swap: options.tx !== false });
  const transport = fakeTransport({
    wallet: address ?? '11111111111111111111111111111111',
    inputMint: WSOL,
    outputMint: MINT,
    inRaw: '10000000',
    outRaw: '1000000000',
  });
  const app = authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent', signer, jupiter, transport, prices: testPriceSource() });
  return { app, transport, signer, env };
}

beforeEach(() => {
  const made = makeFileDb();
  db = made.db;
  cleanup = made.cleanup;
  delete process.env.WALLET_PASSPHRASE;
});

afterEach(() => {
  cleanup();
  delete process.env.WALLET_PASSPHRASE;
  vi.unstubAllEnvs();
});

function keyFields(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => keyFields(item, `${path}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  if (typeof value === 'string') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
    const hit = /^(seed|private_?key|encrypted_?seed|mnemonic)$/i.test(key) ? [`${path}.${key}`] : [];
    return [...hit, ...keyFields(child, `${path}.${key}`)];
  });
}

describe('wallet HTTP API', () => {
  it('reports no wallet, unset passphrase and key custody on a fresh database', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/wallet').expect(200);
    expect(res.body.wallet).toBeNull();
    expect(res.body.passphraseConfigured).toBe(false);
    expect(res.body.custody.exposedToApi).toBe(false);
    expect(res.body.custody.exposedToAi).toBe(false);
    expect(keyFields(JSON.parse(JSON.stringify(res.body)))).toEqual([]);
    expect(JSON.stringify(res.body)).not.toMatch(/[A-Za-z0-9+/]{64,}={0,2}/);
  });

  it('refuses to create a wallet without any wallet passphrase and stores nothing', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/api/wallet').send({ label: 'nope' }).expect(400);
    expect(res.body.error).toBe('passphrase_missing');
    expect(db.prepare('SELECT COUNT(*) AS n FROM wallets').get()).toEqual({ n: 0 });
  });

  it('creates exactly one encrypted wallet and never returns key material', async () => {
    process.env.WALLET_PASSPHRASE = PASSPHRASE;
    const { app } = makeApp();
    const created = await request(app).post('/api/wallet').send({ label: 'main' }).expect(201);
    expect(created.body.wallet.label).toBe('main');
    expect(decodeBase58(created.body.wallet.address)).toHaveLength(32);
    expect(keyFields(JSON.parse(JSON.stringify(created.body)))).toEqual([]);

    const row = db.prepare('SELECT encrypted_seed, address FROM wallets').get() as { encrypted_seed: string; address: string };
    expect(row.address).toBe(created.body.wallet.address);
    expect(row.encrypted_seed.length).toBeGreaterThan(40);
    expect(JSON.stringify(created.body)).not.toContain(row.encrypted_seed);

    const again = await request(app).post('/api/wallet').send({}).expect(409);
    expect(again.body.error).toBe('wallet_exists');
    expect(db.prepare('SELECT COUNT(*) AS n FROM wallets').get()).toEqual({ n: 1 });
  });

  it('unlocks, locks and verifies the wallet by signing a challenge', async () => {
    process.env.WALLET_PASSPHRASE = PASSPHRASE;
    const { app } = makeApp();
    await request(app).post('/api/wallet').send({}).expect(201);

    const unlocked = await request(app).post('/api/wallet/unlock').expect(200);
    expect(unlocked.body.unlocked).toBe(true);
    expect(unlocked.body.signer.address).toBeTruthy();

    const challenge = await request(app).post('/api/wallet/challenge').expect(200);
    expect(challenge.body.challenge).toMatch(/^dexai-wallet-verify:/);

    const verified = await request(app).post('/api/wallet/verify').expect(200);
    expect(verified.body.verified).toBe(true);
    expect(verified.body.wallet.verifiedAt).toBeTruthy();

    const locked = await request(app).post('/api/wallet/lock').expect(200);
    expect(locked.body.unlocked).toBe(false);
  });

  it('returns 404 for wallet-only routes before a wallet exists', async () => {
    const { app } = makeApp();
    await request(app).post('/api/wallet/challenge').expect(404);
    await request(app).post('/api/wallet/verify').expect(404);
    await request(app).post('/api/wallet/unlock').expect(404);
    await request(app).get('/api/wallet/balance').expect(404);
  });
});

describe('live gates and authorization over HTTP', () => {
  it('reports every gate open-but-unmet on a fresh database', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/live/gates').expect(200);
    expect(res.body.allMet).toBe(false);
    expect(res.body.missing.sort()).toEqual(['owner', 'paper', 'security', 'wallet']);
    expect(res.body.phrase).toBe('I AUTHORIZE LIVE TRADING');
    expect(res.body.liveTradingEnabled).toBe(false);
  });

  it('rejects a wrong phrase and refuses authorization before the wallet is verified', async () => {
    process.env.WALLET_PASSPHRASE = PASSPHRASE;
    const { app } = makeApp();
    await request(app).post('/api/wallet').send({}).expect(201);

    const wrong = await request(app).post('/api/live/authorize').send({ phrase: 'let me trade' }).expect(400);
    expect(wrong.body.error).toBe('phrase_mismatch');

    const unverified = await request(app).post('/api/live/authorize').send({ phrase: 'i authorize live trading' }).expect(409);
    expect(unverified.body.error).toBe('wallet_not_verified');
    expect(resLiveAuthorizationCount(db)).toBe(0);
  });
});

function resLiveAuthorizationCount(database: Db): number {
  const table = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_authorizations'`).get();
  if (!table) return 0;
  return (database.prepare('SELECT COUNT(*) AS n FROM live_authorizations').get() as { n: number }).n;
}

describe('rehearsal HTTP endpoint', () => {
  it('validates the request body at the boundary', async () => {
    const { app } = makeApp();
    const badAmount = await request(app).post('/api/execution/rehearse').send({ tokenMint: MINT, amountUsd: -5 }).expect(400);
    expect(badAmount.body.error).toBe('bad_request');
    expect(badAmount.body.issues.join(' ')).toMatch(/amountUsd/);

    const badMint = await request(app).post('/api/execution/rehearse').send({ tokenMint: 'short' }).expect(400);
    expect(badMint.body.error).toBe('bad_request');
  });

  it('refuses to rehearse without a wallet, then signs and reconciles one with a wallet', async () => {
    process.env.WALLET_PASSPHRASE = PASSPHRASE;
    const noWallet = makeApp();
    const refused = await request(noWallet.app).post('/api/execution/rehearse').send({ tokenMint: MINT, amountUsd: 5 }).expect(409);
    expect(refused.body.error).toBe('no_wallet');

    await request(noWallet.app).post('/api/wallet').send({}).expect(201);
    const { app, transport } = makeApp();
    const res = await request(app)
      .post('/api/execution/rehearse')
      .send({ tokenMint: MINT, symbol: 'TEST', amountUsd: 5, decimals: 6 })
      .expect(200);

    expect(res.body.status).toBe('rehearsed');
    expect(res.body.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    expect(res.body.onchainVerified).toBe(false);
    expect(res.body.note).toMatch(/not broadcast/);
    expect(transport.sent).toHaveLength(0);

    const order = db.prepare('SELECT mode, status, rehearsal, onchain_verified, signature FROM orders WHERE id = ?').get(res.body.orderId) as Record<string, unknown>;
    expect(order).toMatchObject({ mode: 'rehearsal', status: 'rehearsed', rehearsal: 1, onchain_verified: 0 });
    expect(order.signature).toBe(res.body.signature);

    const position = db.prepare(`SELECT state, entry_price FROM positions WHERE mode = 'rehearsal'`).get() as Record<string, unknown>;
    expect(position.state).toBe('open');

    const orders = await request(app).get('/api/live/orders').expect(200);
    expect(orders.body.orders).toHaveLength(1);
    expect(orders.body.orders[0]).toMatchObject({ mode: 'rehearsal', rehearsal: true, onchainVerified: false });
  });

  it('returns 422 when the aggregator has no route', async () => {
    process.env.WALLET_PASSPHRASE = PASSPHRASE;
    const { app } = makeApp();
    await request(app).post('/api/wallet').send({}).expect(201);
    const noRoute = authedApp({
      db,
      market,
      logger: quietLogger,
      staticDir: '/nonexistent',
      signer: createSigner({ db, passphrase: () => process.env.WALLET_PASSPHRASE, lookupLoader: async () => ({}) }),
      jupiter: fakeSwapClient('', { quote: false }),
      transport: fakeTransport({ wallet: '11111111111111111111111111111111', inputMint: WSOL, outputMint: MINT, inRaw: '1', outRaw: '1' }),
    });
    const res = await request(noRoute).post('/api/execution/rehearse').send({ tokenMint: MINT, amountUsd: 5 }).expect(422);
    expect(res.body.status).toBe('rejected');
    expect(res.body.error).toMatch(/NO_ROUTE/);
  });
});
