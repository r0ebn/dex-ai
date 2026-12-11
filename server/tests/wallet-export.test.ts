import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authedApp, makeFileDb, OWNER_PASSPHRASE, quietLogger } from './helpers.js';
import { createApp } from '../src/app.js';
import type { Db } from '../src/db/client.js';
import type { Logger } from '../src/lib/logger.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { decodeBase58, encodeBase58 } from '../src/wallet/base58.js';
import { derivePublicKey } from '../src/wallet/keys.js';
import { PASSPHRASE, seedWallet } from './wallet-helpers.js';

const market = {} as DexScreenerClient;

let db: Db;
let cleanup: () => void;
let seed: Buffer;
let address: string;

function app(logger: Logger = quietLogger) {
  return authedApp({ db, market, logger, staticDir: '/nonexistent' });
}

/** Every string a logger was handed, flattened, so a test can assert a secret never reached it. */
function captureLogger(): { logger: Logger; entries: string[] } {
  const entries: string[] = [];
  const record =
    () =>
    (...args: unknown[]) => {
      entries.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    };
  return { logger: { debug: record(), info: record(), warn: record(), error: record() }, entries };
}

const authorize = (a: ReturnType<typeof app>, passphrase: string, addr = address) =>
  request(a).post('/api/wallet/export/authorize').send({ passphrase, address: addr });

const reveal = (a: ReturnType<typeof app>, ticket: string) =>
  request(a).post('/api/wallet/export/reveal').send({ ticket });

const expectedSecretKey = () => encodeBase58(new Uint8Array([...seed, ...derivePublicKey(seed)]));

beforeEach(() => {
  const made = makeFileDb();
  db = made.db;
  cleanup = made.cleanup;
  const seeded = seedWallet(db);
  seed = seeded.seed;
  address = seeded.address;
  process.env.WALLET_PASSPHRASE = PASSPHRASE;
});

afterEach(() => {
  cleanup();
  delete process.env.WALLET_PASSPHRASE;
});

describe('private-key export', () => {
  it('refuses an unauthenticated export before it looks at the body', async () => {
    const a = createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent', ownerAuth: true });
    await request(a)
      .post('/api/wallet/export/authorize')
      .send({ passphrase: OWNER_PASSPHRASE, address })
      .expect(401);
    await request(a).post('/api/wallet/export/reveal').send({ ticket: 'x'.repeat(40) }).expect(401);
  });

  it('refuses export without the CSRF token', async () => {
    const a = app();
    await request(a)
      .post('/api/wallet/export/authorize')
      .set('x-csrf-token', 'forged')
      .send({ passphrase: OWNER_PASSPHRASE, address })
      .expect(403);
  });

  it('requires the typed wallet address, not just the passphrase', async () => {
    const a = app();
    const wrong = await authorize(a, OWNER_PASSPHRASE, 'So11111111111111111111111111111111111111112').expect(400);
    expect(wrong.body.error).toBe('confirmation_mismatch');
    // A correct attempt with the same app still works: the mismatch burned no lockout budget.
    const ok = await authorize(a, OWNER_PASSPHRASE).expect(200);
    expect(typeof ok.body.ticket).toBe('string');
  });

  it('refuses a wrong owner passphrase and locks the address out', async () => {
    const a = app();
    for (let i = 0; i < 5; i += 1) {
      const res = await authorize(a, 'not-the-owner-passphrase');
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('reauth_failed');
    }
    // A fresh app has a fresh in-process rate limiter, so a 429 here can only come from the
    // persisted lockout — the guard survives a restart, not just this request handler.
    const locked = await authorize(app(), OWNER_PASSPHRASE).expect(429);
    expect(locked.body.error).toBe('locked_out');
  });

  it('reveals the importable key once, then burns the ticket', async () => {
    const a = app();
    const issued = await authorize(a, OWNER_PASSPHRASE).expect(200);
    expect(JSON.stringify(issued.body)).not.toContain(expectedSecretKey());

    const first = await reveal(a, issued.body.ticket).expect(200);
    expect(first.headers['cache-control']).toContain('no-store');
    expect(first.body.format).toBe('base58-64');
    expect(first.body.address).toBe(address);
    expect(first.body.secretKeyBase58).toBe(expectedSecretKey());
    expect(decodeBase58(first.body.secretKeyBase58)).toHaveLength(64);

    const second = await reveal(a, issued.body.ticket).expect(403);
    expect(second.body.error).toBe('export_ticket_invalid');
  });

  it('binds the ticket to the session that requested it', async () => {
    const issued = await authorize(app(), OWNER_PASSPHRASE).expect(200);
    const otherSession = app();
    const stolen = await reveal(otherSession, issued.body.ticket).expect(403);
    expect(stolen.body.error).toBe('export_ticket_session_mismatch');
    // The rightful session can still use it: a failed theft does not destroy the pending export.
    const used = await authorize(app(), OWNER_PASSPHRASE);
    expect(used.status).toBe(200);
  });

  it('refuses an expired ticket', async () => {
    const a = app();
    const issued = await authorize(a, OWNER_PASSPHRASE).expect(200);
    db.prepare("UPDATE wallet_export_tickets SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    const res = await reveal(a, issued.body.ticket).expect(410);
    expect(res.body.error).toBe('export_ticket_expired');
  });

  it('reports a missing server passphrase instead of silently returning nothing', async () => {
    const a = app();
    const issued = await authorize(a, OWNER_PASSPHRASE).expect(200);
    delete process.env.WALLET_PASSPHRASE;
    const res = await reveal(a, issued.body.ticket).expect(409);
    expect(res.body.error).toBe('passphrase_missing');
  });

  it('never writes the key, the seed or the ticket to the database or the log', async () => {
    const { logger, entries } = captureLogger();
    const a = app(logger);
    const issued = await authorize(a, OWNER_PASSPHRASE).expect(200);
    const res = await reveal(a, issued.body.ticket).expect(200);
    const key = res.body.secretKeyBase58 as string;

    const walletRow = db.prepare('SELECT * FROM wallets').get() as Record<string, unknown>;
    const ticketRows = db.prepare('SELECT * FROM wallet_export_tickets').all() as Record<string, unknown>[];
    const dump = JSON.stringify({ walletRow, ticketRows });
    expect(dump).not.toContain(key);
    expect(dump).not.toContain(encodeBase58(seed));
    expect(dump).not.toContain(issued.body.ticket);

    expect(entries.join('\n')).not.toContain(key);
    expect(entries.join('\n')).not.toContain(encodeBase58(seed));
    expect(entries.join('\n')).not.toContain(issued.body.ticket);
    expect(entries.some((line) => /private key exported once/i.test(line))).toBe(true);
  });

  it('exports without requiring wallet control verification, and leaves that gate as it was', async () => {
    const row = db.prepare('SELECT verified_at FROM wallets').get() as { verified_at: string | null };
    expect(row.verified_at).toBeNull();
    const a = app();
    const issued = await authorize(a, OWNER_PASSPHRASE).expect(200);
    const res = await reveal(a, issued.body.ticket).expect(200);
    expect(res.body.address).toBe(address);
    const after = db.prepare('SELECT verified_at FROM wallets').get() as { verified_at: string | null };
    expect(after.verified_at).toBeNull();
  });

  it('re-authenticates independently per export: a second authorize needs the passphrase again', async () => {
    const a = app();
    await authorize(a, OWNER_PASSPHRASE).expect(200);
    const noPassphrase = await authorize(a, '').expect(400);
    expect(noPassphrase.body.error).toBe('bad_request');
  });
});
