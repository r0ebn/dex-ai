import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SETUP_TOKEN_HEADER } from '../src/api/auth.js';
import { hasOwnerPassphrase, setOwnerPassphrase } from '../src/auth/owner.js';
import {
  MIN_SETUP_TOKEN_LENGTH,
  SETUP_TOKEN_FILENAME,
  SETUP_TOKEN_TTL_MS,
  bootstrapSetupToken,
  setupTokenPath,
  setupLocked,
  verifySetupToken,
} from '../src/auth/setup-token.js';
import { armSetupToken, makeDb, newSetupToken, OWNER_PASSPHRASE, quietLogger } from './helpers.js';

const appWith = (db: ReturnType<typeof makeDb>, dbPath?: string) => createApp({ db, logger: quietLogger, dbPath, ownerAuth: true });
const tokenFrom = (): string => randomBytes(24).toString('hex');
const render = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

describe('first-run setup is gated by a one-time setup token', () => {
  it('refuses setup with no token, so an anonymous visitor cannot claim ownership', async () => {
    const db = makeDb();
    const app = appWith(db);
    armSetupToken(db);

    const res = await request(app).post('/api/auth/setup').send({ passphrase: OWNER_PASSPHRASE }).expect(401);
    expect(res.body.error).toBe('setup_token_required');
    expect(hasOwnerPassphrase(db)).toBe(false);
    const sessions = db.prepare('SELECT COUNT(*) AS n FROM owner_sessions').get() as { n: number };
    expect(sessions.n).toBe(0);
  });

  it('refuses a wrong token without burning the real one', async () => {
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db);

    const wrong = await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, tokenFrom())
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(403);
    expect(wrong.body.error).toBe('setup_token_invalid');
    expect(hasOwnerPassphrase(db)).toBe(false);

    const ok = await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, token)
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(201);
    expect(ok.body.authenticated).toBe(true);
  });

  it('accepts the token in the body as well as the header', async () => {
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db);
    await request(app).post('/api/auth/setup').send({ passphrase: OWNER_PASSPHRASE, setupToken: token }).expect(201);
  });

  it('burns the token on success: a replay is already_configured', async () => {
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db);
    await request(app).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase: OWNER_PASSPHRASE }).expect(201);

    const row = db.prepare('SELECT COUNT(*) AS n FROM owner_setup_token').get() as { n: number };
    expect(row.n).toBe(0);
    const replay = await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, token)
      .send({ passphrase: 'another-long-passphrase' })
      .expect(409);
    expect(replay.body.error).toBe('already_configured');
  });

  it('keeps setup closed when no token was ever armed', async () => {
    const db = makeDb();
    const app = appWith(db);
    expect(setupLocked(db)).toBe(true);

    const session = await request(app).get('/api/auth/session').expect(200);
    expect(session.body).toMatchObject({ configured: false, authenticated: false, setupLocked: true });
    expect(JSON.stringify(session.body)).not.toContain('token');

    await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, tokenFrom())
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(403);
    expect(hasOwnerPassphrase(db)).toBe(false);
  });

  it('expires the token', async () => {
    const issued = new Date('2026-03-01T00:00:00.000Z');
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db, newSetupToken(), undefined, issued);
    const after = new Date(issued.getTime() + SETUP_TOKEN_TTL_MS + 1000);

    expect(verifySetupToken(db, token, issued)).toBe(true);
    expect(verifySetupToken(db, token, after)).toBe(false);
    expect(setupLocked(db, after)).toBe(true);

    const app2 = createApp({ db, logger: quietLogger, now: () => after, ownerAuth: true });
    await request(app2).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase: OWNER_PASSPHRASE }).expect(403);
    void app;
  });

  it('locks setup when OWNER_SETUP_TOKEN is too short instead of arming a different token', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();
    const errors: string[] = [];
    const logger = { ...quietLogger, error: (...a: unknown[]) => errors.push(a.map(render).join(' ')) };

    bootstrapSetupToken({ db, logger, dbPath, envToken: 'weak-secret-1234567890' });

    expect(setupLocked(db)).toBe(true);
    const row = db.prepare('SELECT COUNT(*) AS n FROM owner_setup_token').get() as { n: number };
    expect(row.n).toBe(0);
    expect(fs.existsSync(setupTokenPath(dbPath) as string)).toBe(false);
    expect(errors.join('\n')).toContain('OWNER_SETUP_TOKEN');
    expect(errors.join('\n')).not.toContain('weak-secret-1234567890');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts an OWNER_SETUP_TOKEN at the minimum length and requires exactly that token', async () => {
    const envToken = randomBytes(40).toString('base64url').slice(0, MIN_SETUP_TOKEN_LENGTH);
    const db = makeDb();
    bootstrapSetupToken({ db, logger: quietLogger, envToken });
    expect(setupLocked(db)).toBe(false);
    expect(verifySetupToken(db, envToken)).toBe(true);
    expect(verifySetupToken(db, `${envToken}x`)).toBe(false);

    const app = appWith(db);
    await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, envToken)
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(201);
    expect(hasOwnerPassphrase(db)).toBe(true);
    expect(setupLocked(db)).toBe(true);
  });

  it('writes the generated token to a 0600 file next to the database and deletes it after setup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();
    const app = appWith(db, dbPath);

    bootstrapSetupToken({ db, logger: quietLogger, dbPath });
    const file = setupTokenPath(dbPath) as string;
    expect(path.dirname(file)).toBe(dir);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const token = fs.readFileSync(file, 'utf8').trim();
    expect(token.length).toBeGreaterThanOrEqual(24);

    // The plaintext is never stored, only its hash.
    const stored = db.prepare('SELECT token_hash, source FROM owner_setup_token WHERE id = 1').get() as {
      token_hash: string;
      source: string;
    };
    expect(stored.source).toBe('file');
    expect(stored.token_hash).not.toContain(token);

    await request(app).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase: OWNER_PASSPHRASE }).expect(201);
    expect(fs.existsSync(file)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('never logs the token', () => {
    const lines: string[] = [];
    const logger = {
      debug: (...args: unknown[]) => lines.push(args.map(render).join(' ')),
      info: (...args: unknown[]) => lines.push(args.map(render).join(' ')),
      warn: (...args: unknown[]) => lines.push(args.map(render).join(' ')),
      error: (...args: unknown[]) => lines.push(args.map(render).join(' ')),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();
    bootstrapSetupToken({ db, logger, dbPath });
    const token = fs.readFileSync(setupTokenPath(dbPath) as string, 'utf8').trim();
    const joined = lines.join('\n');
    expect(token.length).toBeGreaterThan(10);
    expect(joined).not.toContain(token);
    expect(joined).toContain(SETUP_TOKEN_FILENAME);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('replaces an armed file token with the operator OWNER_SETUP_TOKEN and deletes the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();

    bootstrapSetupToken({ db, logger: quietLogger, dbPath });
    const file = setupTokenPath(dbPath) as string;
    const generated = fs.readFileSync(file, 'utf8').trim();

    const envToken = randomBytes(40).toString('base64url');
    bootstrapSetupToken({ db, logger: quietLogger, dbPath, envToken });

    const stored = db.prepare('SELECT source FROM owner_setup_token WHERE id = 1').get() as { source: string };
    expect(stored.source).toBe('env');
    expect(fs.existsSync(file)).toBe(false);
    expect(verifySetupToken(db, envToken)).toBe(true);
    // The token that was previously reachable from the host file stops working immediately.
    expect(verifySetupToken(db, generated)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('arms a fresh file token when OWNER_SETUP_TOKEN is withdrawn, instead of keeping the old one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();
    const envToken = randomBytes(40).toString('base64url');

    bootstrapSetupToken({ db, logger: quietLogger, dbPath, envToken });
    bootstrapSetupToken({ db, logger: quietLogger, dbPath });

    expect(verifySetupToken(db, envToken)).toBe(false);
    expect(setupLocked(db)).toBe(false);
    const file = setupTokenPath(dbPath) as string;
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(verifySetupToken(db, fs.readFileSync(file, 'utf8').trim())).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('draws the length boundary at MIN_SETUP_TOKEN_LENGTH', () => {
    const db = makeDb();
    const atLimit = 'a'.repeat(MIN_SETUP_TOKEN_LENGTH);
    bootstrapSetupToken({ db, logger: quietLogger, envToken: atLimit });
    expect(verifySetupToken(db, atLimit)).toBe(true);

    const db2 = makeDb();
    bootstrapSetupToken({ db: db2, logger: quietLogger, envToken: 'a'.repeat(MIN_SETUP_TOKEN_LENGTH - 1) });
    expect(setupLocked(db2)).toBe(true);
  });

  it('refuses to arm any token from a too-short OWNER_SETUP_TOKEN', () => {
    const db = makeDb();
    bootstrapSetupToken({ db, logger: quietLogger, envToken: 'short' });
    expect(setupLocked(db)).toBe(true);
    const row = db.prepare('SELECT COUNT(*) AS n FROM owner_setup_token').get() as { n: number };
    expect(row.n).toBe(0);
  });

  it('locks setup when OWNER_SETUP_TOKEN is only whitespace instead of arming a generated token', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();
    const errors: string[] = [];
    const logger = { ...quietLogger, error: (_scope: string, msg: string) => errors.push(msg) };

    bootstrapSetupToken({ db, logger, dbPath, envToken: '   \n\t ' });

    expect(setupLocked(db)).toBe(true);
    const row = db.prepare('SELECT COUNT(*) AS n FROM owner_setup_token').get() as { n: number };
    expect(row.n).toBe(0);
    expect(fs.existsSync(setupTokenPath(dbPath) as string)).toBe(false);
    expect(errors.join('\n')).toContain('only whitespace');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('treats an empty OWNER_SETUP_TOKEN as unset and arms the generated file token', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-setup-'));
    const dbPath = path.join(dir, 'trader.db');
    const db = makeDb();

    bootstrapSetupToken({ db, logger: quietLogger, dbPath, envToken: '' });

    const file = setupTokenPath(dbPath) as string;
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(verifySetupToken(db, fs.readFileSync(file, 'utf8').trim())).toBe(true);
    expect(setupLocked(db)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed when a generated token has no delivery path', async () => {
    const db = makeDb();
    const app = appWith(db);
    // No dbPath and no env token: the generated token could never reach the operator.
    bootstrapSetupToken({ db, logger: quietLogger });
    const row = db.prepare('SELECT COUNT(*) AS n FROM owner_setup_token').get() as { n: number };
    expect(row.n).toBe(0);
    expect(setupLocked(db)).toBe(true);

    const session = await request(app).get('/api/auth/session').expect(200);
    expect(session.body).toMatchObject({ configured: false, setupLocked: true });
    await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, newSetupToken())
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(403);
    expect(hasOwnerPassphrase(db)).toBe(false);
  });

  it('answers 401 without a token, 403 with a wrong one and 409 once configured', async () => {
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db);

    const missing = await request(app).post('/api/auth/setup').send({ passphrase: OWNER_PASSPHRASE }).expect(401);
    expect(missing.body.error).toBe('setup_token_required');
    const wrong = await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, newSetupToken())
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(403);
    expect(wrong.body.error).toBe('setup_token_invalid');
    await request(app).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase: OWNER_PASSPHRASE }).expect(201);
    const again = await request(app).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase: OWNER_PASSPHRASE }).expect(409);
    expect(again.body.error).toBe('already_configured');
  });

  it('treats the token as expired at the exact expiry instant, not one millisecond later', () => {
    const issued = new Date('2026-03-01T00:00:00.000Z');
    const db = makeDb();
    const token = armSetupToken(db, newSetupToken(), undefined, issued);
    const atExpiry = new Date(issued.getTime() + SETUP_TOKEN_TTL_MS);

    expect(verifySetupToken(db, token, new Date(atExpiry.getTime() - 1))).toBe(true);
    expect(verifySetupToken(db, token, atExpiry)).toBe(false);
    expect(setupLocked(db, atExpiry)).toBe(true);
  });

  it('trims whitespace around an operator token but never around the presented value', () => {
    const db = makeDb();
    const envToken = randomBytes(40).toString('base64url');
    bootstrapSetupToken({ db, logger: quietLogger, envToken: `  ${envToken}\n` });

    expect(verifySetupToken(db, envToken)).toBe(true);
    expect(verifySetupToken(db, ` ${envToken} `)).toBe(false);
    expect(setupLocked(db)).toBe(false);
  });

  it('refuses a corrupted stored hash or a repeated header instead of throwing', async () => {
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db);

    const repeated = await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, [token, token])
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(403);
    expect(repeated.body.error).toBe('setup_token_invalid');

    db.prepare("UPDATE owner_setup_token SET token_hash = 'not-a-hex-digest' WHERE id = 1").run();
    expect(() => verifySetupToken(db, token)).not.toThrow();
    expect(verifySetupToken(db, token)).toBe(false);
    await request(app).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase: OWNER_PASSPHRASE }).expect(403);
    expect(hasOwnerPassphrase(db)).toBe(false);
  });

  it('closes setup for good once an owner passphrase exists', () => {
    const db = makeDb();
    const token = armSetupToken(db);
    expect(verifySetupToken(db, token)).toBe(true);
    setOwnerPassphrase(db, OWNER_PASSPHRASE);
    bootstrapSetupToken({ db, logger: quietLogger, envToken: newSetupToken() });
    const row = db.prepare('SELECT COUNT(*) AS n FROM owner_setup_token').get() as { n: number };
    expect(row.n).toBe(0);
    expect(setupLocked(db)).toBe(true);
  });
});
