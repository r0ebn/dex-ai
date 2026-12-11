import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { makeDb, authedApp } from './helpers.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { createSigner, SignerError, JUPITER_PROGRAM_ID } from '../src/wallet/signer.js';
import { createLiveExecutor } from '../src/execution/live.js';
import { getSettings } from '../src/db/seed.js';
import { decodeBase58, encodeBase58 } from '../src/wallet/base58.js';
import { LIVE_SETTINGS, fakeSwapClient, fakeTransport, meetGates, testPriceSource, testSolPrice } from './live-helpers.js';
import {
  JUPITER,
  PASSPHRASE,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  buildTransaction,
  lookupTableData,
  seedWallet,
} from './wallet-helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const market = {} as DexScreenerClient;
const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const WSOL = 'So11111111111111111111111111111111111111112';

function captureLogger() {
  const lines: string[] = [];
  const push = (level: string) => (scope: string, message: string, meta?: unknown) => {
    lines.push(`${level} ${scope} ${message} ${meta === undefined ? '' : JSON.stringify(meta)}`);
  };
  return { lines, logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') } };
}

function harness() {
  process.env.WALLET_PASSPHRASE = PASSPHRASE;
  const db = makeDb();
  const { seed, address } = seedWallet(db);
  const txBase64 = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
  const jupiter = fakeSwapClient(txBase64);
  const transport = fakeTransport({ wallet: address, inputMint: WSOL, outputMint: MINT, inRaw: '10000000', outRaw: '1000000000' });
  const { lines, logger } = captureLogger();
  const signer = createSigner({ db, passphrase: () => PASSPHRASE });
  const app = authedApp({ db, market, logger: logger as never, staticDir: '/nonexistent', signer, transport, jupiter, prices: testPriceSource() });
  return { db, seed, address, jupiter, transport, logger, lines, signer, app, txBase64 };
}

const originalPassphrase = process.env.WALLET_PASSPHRASE;
afterEach(() => {
  process.env.WALLET_PASSPHRASE = originalPassphrase;
});

function armed(signer: ReturnType<typeof createSigner>): string {
  if (!signer.status().unlocked) signer.unlock();
  return signer.arm('order-security').token;
}

describe('no key material leaves the process', () => {
  it('wallet API responses carry the address and custody facts, never the key', async () => {
    const h = harness();
    const res = await request(h.app).get('/api/wallet').expect(200);
    const body = JSON.stringify(res.body);
    expect(res.body.wallet.address).toBe(h.address);
    expect(body).not.toContain(h.seed.toString('hex'));
    expect(body).not.toContain(encodeBase58(h.seed));
    expect(body).not.toContain('encrypted_seed');
    expect(body).not.toContain('encryptedSeed');
    expect(res.body.wallet.keyExposure).toBe('none');
    expect(res.body.custody.exposedToApi).toBe(false);
    expect(res.body.custody.exposedToAi).toBe(false);
  });

  it('creating, unlocking and ordering never writes key material to the log', async () => {
    const db = makeDb();
    const { lines, logger } = captureLogger();
    const app = authedApp({ db, market, logger: logger as never, staticDir: '/nonexistent' });
    process.env.WALLET_PASSPHRASE = PASSPHRASE;

    const created = await request(app).post('/api/wallet').send({ label: 'fresh' }).expect(201);
    const address = created.body.wallet.address as string;
    await request(app).post('/api/wallet/unlock').send({}).expect(200);

    const wallet = db.prepare('SELECT encrypted_seed FROM wallets WHERE address = ?').get(address) as { encrypted_seed: string };
    expect(wallet.encrypted_seed).toBeTruthy();
    const joined = lines.join('\n');
    expect(joined).not.toContain('encrypted_seed');
    expect(joined).not.toContain(PASSPHRASE);
    expect(joined).not.toContain(wallet.encrypted_seed.slice(20, 60));
  });

  it('order and attempt records hold no key material', async () => {
    const h = harness();
    armed(h.signer);
    const executor = createLiveExecutor({ db: h.db, settings: LIVE_SETTINGS, signer: h.signer, jupiter: h.jupiter, transport: h.transport, solPrice: testSolPrice, devFeeEnv: {} });
    const result = await executor.execute({
      side: 'buy',
      tokenMint: MINT,
      amountUsd: 10,
      idempotencyKey: 'secret-scan-1',
      rehearsal: true,
    });
    expect(result.status).toBe('rehearsed');
    const rows = h.db.prepare('SELECT raw_json, error, signature FROM orders').all() as Record<string, unknown>[];
    const blob = JSON.stringify(rows);
    expect(blob).not.toContain(h.seed.toString('hex'));
    expect(blob).not.toContain(encodeBase58(h.seed));
    expect(blob).not.toContain(PASSPHRASE);
    expect(h.lines.join('\n')).not.toContain(PASSPHRASE);
  });
});

describe('the signer is the last line of defence', () => {
  it('refuses a System Program instruction that is not the SOL wrap (no transfer path)', async () => {
    const h = harness();
    const tx = buildTransaction({ feePayer: h.address, instructions: [{ programId: SYSTEM_PROGRAM }, { programId: JUPITER }] });
    await expect(h.signer.signSwap(tx, armed(h.signer))).rejects.toMatchObject({ code: 'GUARD_FAILED' });
  });

  it('refuses an instruction to a program outside the allow list', async () => {
    const h = harness();
    const tx = buildTransaction({ feePayer: h.address, instructions: [{ programId: 'Vote111111111111111111111111111111111111111' }, { programId: JUPITER }] });
    await expect(h.signer.signSwap(tx, armed(h.signer))).rejects.toThrowError(/blocked program/);
    const unknown = buildTransaction({ feePayer: h.address, instructions: [{ programId: encodeBase58(new Uint8Array(32).fill(3)) }] });
    await expect(h.signer.signSwap(unknown, armed(h.signer))).rejects.toThrowError(/non-allowlisted/);
  });

  it('refuses a transaction paid for by another wallet', async () => {
    const h = harness();
    const other = seedWallet(makeDb());
    const tx = buildTransaction({ feePayer: other.address, instructions: [{ programId: JUPITER }] });
    await expect(h.signer.signSwap(tx, armed(h.signer))).rejects.toThrowError(/Fee payer/);
  });

  it('refuses a transaction that arrives pre-signed', async () => {
    const h = harness();
    const tx = buildTransaction({ feePayer: h.address, instructions: [{ programId: JUPITER }], preSigned: true });
    await expect(h.signer.signSwap(tx, armed(h.signer))).rejects.toThrowError(/pre-signed/);
  });

  it('needs an arming token, and a token works only once', async () => {
    const h = harness();
    h.signer.unlock();
    const tx = buildTransaction({ feePayer: h.address, instructions: [{ programId: JUPITER }] });
    await expect(h.signer.signSwap(tx, 'not-a-token')).rejects.toMatchObject({ code: 'NOT_ARMED' });
    const token = armed(h.signer);
    await expect(h.signer.signSwap(tx, token)).resolves.toBeTruthy();
    await expect(h.signer.signSwap(tx, token)).rejects.toMatchObject({ code: 'NOT_ARMED' });
  });

  it('refuses while locked', async () => {
    const h = harness();
    const tx = buildTransaction({ feePayer: h.address, instructions: [{ programId: JUPITER }] });
    const token = armed(h.signer);
    h.signer.lock();
    await expect(h.signer.signSwap(tx, token)).rejects.toMatchObject({ code: 'LOCKED' });
  });

  it('refuses address lookups it cannot resolve', async () => {
    const db = makeDb();
    const { address } = seedWallet(db);
    const signer = createSigner({ db, passphrase: () => PASSPHRASE });
    signer.unlock();
    const table = encodeBase58(new Uint8Array(32).fill(9));
    const tx = buildTransaction({
      feePayer: address,
      instructions: [{ programId: JUPITER }],
      lookups: [{ tableKey: table, writable: [JUPITER], readonly: [] }],
    });
    const arm = signer.arm('order-lookup');
    await expect(signer.signSwap(tx, arm.token)).rejects.toMatchObject({ code: 'LOOKUP_UNAVAILABLE' });
  });

  it('resolves a v0 lookup table and signs a Jupiter swap whose program comes from it', async () => {
    const db = makeDb();
    const { address } = seedWallet(db);
    const table = encodeBase58(new Uint8Array(32).fill(4));
    const signer = createSigner({
      db,
      passphrase: () => PASSPHRASE,
      lookupLoader: async () => ({ [table]: lookupTableData([JUPITER_PROGRAM_ID]) }),
    });
    signer.unlock();
    const tx = buildTransaction({
      feePayer: address,
      instructions: [{ programId: JUPITER }],
      lookups: [{ tableKey: table, writable: [JUPITER], readonly: [] }],
    });
    const signed = await signer.signSwap(tx, signer.arm('order-v0').token);
    expect(signed.feePayer).toBe(address);
    expect(signed.programIds).toContain(JUPITER_PROGRAM_ID);
    expect(decodeBase58(signed.signature).length).toBe(64);
  });
});

describe('the AI layer has no path to the wallet or the signer', () => {
  it('ai-brain never imports wallet, signer or executor modules', () => {
    const dir = path.join(here, '..', 'src', 'ai-brain');
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const forbidden of ['/wallet/', 'execution/live', 'execution/jupiter-swap', 'signer']) {
        expect(source, `${file} must not reference ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it('the executor refuses to send a swap the signer will not sign', async () => {
    const h = harness();
    const transferTx = buildTransaction({
      feePayer: h.address,
      instructions: [{ programId: SYSTEM_PROGRAM }, { programId: JUPITER }],
    });
    const jupiter = fakeSwapClient(transferTx);
    armed(h.signer);
    const executor = createLiveExecutor({
      db: h.db,
      settings: LIVE_SETTINGS,
      signer: h.signer,
      jupiter,
      transport: h.transport,
      solPrice: testSolPrice,
      devFeeEnv: {},
    });
    const result = await executor.execute({
      side: 'buy',
      tokenMint: MINT,
      amountUsd: 10,
      idempotencyKey: 'transfer-attempt-1',
      rehearsal: true,
    });
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/SIGN_REFUSED/);
    expect(h.transport.sent).toHaveLength(0);
    const trades = h.db.prepare('SELECT COUNT(*) AS n FROM trades').get() as { n: number };
    expect(trades.n).toBe(0);
  });
});

describe('live mode cannot be switched on from the settings route without every gate', () => {
  it('rejects the patch and names what is missing', async () => {
    const h = harness();
    const res = await request(h.app).patch('/api/settings').send({ live_trading_enabled: true }).expect(400);
    expect(JSON.stringify(res.body)).toMatch(/live mode is locked/);
    const settings = h.db.prepare(`SELECT value FROM settings WHERE key = 'live_trading_enabled'`).get() as { value: string };
    expect(String(settings.value)).not.toBe('true');
  });

  it('accepts the switch only once all four gates are met', async () => {
    const h = harness();
    meetGates(h.db, h.address);
    const gates = await request(h.app).get('/api/live/gates').expect(200);
    expect(gates.body.allMet).toBe(true);
    await request(h.app).patch('/api/settings').send({ live_trading_enabled: true }).expect(200);
    const live = getSettings(h.db);
    expect(live.live_trading_enabled).toBe(true);
    expect(live.trading_mode).toBe('live');
  });
});

describe('duplicate execution is blocked', () => {
  it('one order key produces exactly one broadcast and one trade', async () => {
    const h = harness();
    meetGates(h.db, h.address);
    armed(h.signer);
    const executor = createLiveExecutor({ db: h.db, settings: LIVE_SETTINGS, signer: h.signer, jupiter: h.jupiter, transport: h.transport, solPrice: testSolPrice, devFeeEnv: {} });
    const first = await executor.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'dup-1' });
    const second = await executor.execute({ side: 'buy', tokenMint: MINT, amountUsd: 10, idempotencyKey: 'dup-1' });
    expect(first.status).toBe('filled');
    expect(second.status).toBe('duplicate');
    expect(h.transport.sent).toHaveLength(1);
    const trades = h.db.prepare('SELECT COUNT(*) AS n FROM trades WHERE mode = ?').get('live') as { n: number };
    expect(trades.n).toBe(1);
  });
});

describe('signer errors are typed, not thrown as secrets', () => {
  it('carries a code and never echoes key bytes', async () => {
    const h = harness();
    try {
      await h.signer.signSwap(buildTransaction({ feePayer: h.address, instructions: [{ programId: TOKEN_PROGRAM }] }), armed(h.signer));
      throw new Error('expected a refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(SignerError);
      expect((err as SignerError).code).toBe('GUARD_FAILED');
      expect(String(err)).not.toContain(h.seed.toString('hex'));
    }
  });
});
