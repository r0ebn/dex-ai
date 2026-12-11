import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { OWNER_COOKIE, OWNER_CSRF_HEADER, setOwnerPassphrase } from '../src/auth/owner.js';
import { SETUP_TOKEN_HEADER } from '../src/api/auth.js';
import { makeDb, quietLogger, OWNER_PASSPHRASE, armSetupToken, setupOwner } from './helpers.js';

const market = {};

function appWith(db: ReturnType<typeof makeDb>, opts: { now?: () => Date } = {}) {
  return createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent', ownerAuth: true, ...opts });
}

/** Every route the audit found open. None of them may answer without a session. */
const SENSITIVE: Array<[string, 'get' | 'post' | 'patch' | 'delete']> = [
  ['/api/logs', 'get'],
  ['/api/settings', 'get'],
  ['/api/wallet', 'get'],
  ['/api/positions', 'get'],
  ['/api/portfolio', 'get'],
  ['/api/trades', 'get'],
  ['/api/scan', 'post'],
  ['/api/live/state', 'get'],
  ['/api/live/start', 'post'],
  ['/api/mode', 'post'],
  ['/api/safety', 'get'],
  ['/api/safety/emergency-stop', 'post'],
  ['/api/telegram/status', 'get'],
  ['/api/strategies', 'get'],
  ['/api/backtests', 'get'],
  ['/api/media', 'get'],
  ['/api/does-not-exist', 'get'],
];

async function signIn(app: ReturnType<typeof appWith>): Promise<{ cookie: string; csrf: string }> {
  const res = await request(app).post('/api/auth/login').send({ passphrase: OWNER_PASSPHRASE }).expect(200);
  const raw = res.headers['set-cookie'] as unknown as string[];
  const cookie = raw.find((line) => line.startsWith(`${OWNER_COOKIE}=`))!.split(';')[0]!;
  return { cookie, csrf: res.body.csrfToken as string };
}

describe('owner authentication', () => {
  it('keeps only /api/health public', async () => {
    const db = makeDb();
    const app = appWith(db);
    await request(app).get('/api/health').expect(200);
    const res = await request(app).get('/api/auth/session').expect(200);
    expect(res.body).toMatchObject({ configured: false, authenticated: false });
  });

  it('401s every sensitive route without a session', async () => {
    const db = makeDb();
    const app = appWith(db);
    for (const [path, method] of SENSITIVE) {
      const res = await request(app)[method](path).send({});
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(401);
      expect(res.body.error).toBe('unauthorized');
      expect(JSON.stringify(res.body)).not.toMatch(/stack|sqlite|wallet/i);
    }
  });

  it('rejects a forged session cookie', async () => {
    const db = makeDb();
    const app = appWith(db);
    const res = await request(app).get('/api/logs').set('Cookie', `${OWNER_COOKIE}=${'a'.repeat(43)}`);
    expect(res.status).toBe(401);
  });

  it('runs first-run setup, then refuses to run it again', async () => {
    const db = makeDb();
    const app = appWith(db);
    const token = armSetupToken(db);
    const short = await request(app)
      .post('/api/auth/setup')
      .set(SETUP_TOKEN_HEADER, token)
      .send({ passphrase: 'short' })
      .expect(400);
    expect(short.body.error).toBe('weak_passphrase');

    const ok = await setupOwner(app, db);
    expect(ok.body.authenticated).toBe(true);
    expect(typeof ok.body.csrfToken).toBe('string');
    expect(JSON.stringify(ok.body)).not.toContain(OWNER_PASSPHRASE);

    const again = await request(app).post('/api/auth/setup').send({ passphrase: 'another-long-passphrase' }).expect(409);
    expect(again.body.error).toBe('already_configured');
  });

  it('stores only a salted scrypt hash, never the passphrase', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    const row = db.prepare('SELECT * FROM owner_credentials').get() as Record<string, string>;
    expect(row.passphrase_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(row)).not.toContain(OWNER_PASSPHRASE);
    const session = db.prepare('SELECT * FROM owner_sessions').get() as Record<string, string>;
    expect(JSON.stringify(session)).not.toContain(OWNER_PASSPHRASE);
  });

  it('signs the owner in and answers protected routes with a session cookie', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);

    await request(app).post('/api/auth/login').send({ passphrase: 'wrong-passphrase' }).expect(401);

    const res = await request(app).post('/api/auth/login').send({ passphrase: OWNER_PASSPHRASE }).expect(200);
    const setCookie = (res.headers['set-cookie'] as unknown as string[]).join('\n');
    expect(setCookie).toMatch(new RegExp(`${OWNER_COOKIE}=`));
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);

    const { cookie, csrf } = await signIn(app);
    await request(app).get('/api/logs').set('Cookie', cookie).expect(200);
    await request(app).get('/api/settings').set('Cookie', cookie).expect(200);
    await request(app).get('/api/positions').set('Cookie', cookie).expect(200);
    const session = await request(app).get('/api/auth/session').set('Cookie', cookie).expect(200);
    expect(session.body).toMatchObject({ configured: true, authenticated: true, csrfToken: csrf });
  });

  it('marks the cookie Secure when the request arrived over TLS', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    const res = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .send({ passphrase: OWNER_PASSPHRASE })
      .expect(200);
    expect((res.headers['set-cookie'] as unknown as string[]).join('\n')).toMatch(/; Secure/);
  });

  it('refuses writes without the CSRF token and accepts them with it', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    const { cookie, csrf } = await signIn(app);

    const missing = await request(app).post('/api/scan').set('Cookie', cookie).send({});
    expect(missing.status).toBe(403);
    expect(missing.body.error).toBe('csrf_failed');

    const wrong = await request(app)
      .post('/api/scan')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, 'not-the-token')
      .send({});
    expect(wrong.status).toBe(403);

    const crossSite = await request(app)
      .post('/api/scan')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .set('Sec-Fetch-Site', 'cross-site')
      .send({});
    expect(crossSite.status).toBe(403);

    const wrongOrigin = await request(app)
      .post('/api/scan')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .set('Origin', 'https://evil.example')
      .send({});
    expect(wrongOrigin.status).toBe(403);

    // With both the session and the CSRF token the gate passes; the scan itself is not the subject.
    const allowed = await request(app)
      .post('/api/scan')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .set('Host', '127.0.0.1')
      .set('Origin', 'http://127.0.0.1')
      .send({});
    expect(allowed.status).not.toBe(403);
    expect(allowed.status).not.toBe(401);

    // Behind the preview proxy the public host arrives as X-Forwarded-Host, not as Host.
    const proxied = await request(app)
      .post('/api/scan')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .set('Host', '127.0.0.1:3001')
      .set('X-Forwarded-Host', 'preview-check.vercel.run')
      .set('Origin', 'https://preview-check.vercel.run')
      .send({});
    expect(proxied.status).not.toBe(403);
    expect(proxied.status).not.toBe(401);
  });

  it('rejects a session after logout', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    const { cookie, csrf } = await signIn(app);
    await request(app).get('/api/logs').set('Cookie', cookie).expect(200);

    await request(app).post('/api/auth/logout').set('Cookie', cookie).set(OWNER_CSRF_HEADER, csrf).expect(204);
    await request(app).get('/api/logs').set('Cookie', cookie).expect(401);
    const session = await request(app).get('/api/auth/session').set('Cookie', cookie).expect(200);
    expect(session.body.authenticated).toBe(false);
  });

  it('expires sessions at the absolute deadline', async () => {
    let clock = new Date('2026-01-01T00:00:00.000Z');
    const db = makeDb();
    const app = appWith(db, { now: () => clock });
    await setupOwner(app, db);
    const { cookie } = await signIn(app);
    await request(app).get('/api/logs').set('Cookie', cookie).expect(200);

    clock = new Date('2026-01-01T01:30:00.000Z'); // 90 min: past the 60 min idle window
    await request(app).get('/api/logs').set('Cookie', cookie).expect(401);

    const { cookie: fresh } = await signIn(app);
    clock = new Date('2026-01-01T12:00:01.000Z'); // past the 12 h absolute deadline
    await request(app).get('/api/logs').set('Cookie', fresh).expect(401);
    const remaining = db
      .prepare('SELECT COUNT(*) AS n FROM owner_sessions WHERE expires_at > ?')
      .get(clock.toISOString()) as { n: number };
    expect(remaining.n).toBe(0);
  });

  it('locks sign-in after five failures and keeps refusing while locked', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    for (let i = 0; i < 5; i += 1) {
      await request(app).post('/api/auth/login').send({ passphrase: `wrong-${i}-passphrase` }).expect(401);
    }
    const locked = await request(app).post('/api/auth/login').send({ passphrase: OWNER_PASSPHRASE }).expect(429);
    expect(locked.body.error).toBe('locked_out');
    expect(locked.headers['retry-after']).toBeDefined();
    // The lockout survives a restart: it is persisted, not in memory.
    const restarted = appWith(db);
    await request(restarted).post('/api/auth/login').send({ passphrase: OWNER_PASSPHRASE }).expect(429);
  });

  it('does not let a session survive a passphrase change', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    const { cookie } = await signIn(app);
    await request(app).get('/api/logs').set('Cookie', cookie).expect(200);
    setOwnerPassphrase(db, 'a-brand-new-owner-passphrase');
    await request(app).get('/api/logs').set('Cookie', cookie).expect(401);
  });

  it('rotates the owner passphrase, revoking every other session', async () => {
    const db = makeDb();
    const app = appWith(db);
    await setupOwner(app, db);
    const { cookie, csrf } = await signIn(app);
    const second = await signIn(app);

    // The gate is not applied to /auth/*, so the route must enforce the session and CSRF itself.
    await request(app)
      .post('/api/auth/passphrase')
      .send({ currentPassphrase: OWNER_PASSPHRASE, newPassphrase: 'rotated-owner-passphrase-2027' })
      .expect(401);
    await request(app)
      .post('/api/auth/passphrase')
      .set('Cookie', cookie)
      .send({ currentPassphrase: OWNER_PASSPHRASE, newPassphrase: 'rotated-owner-passphrase-2027' })
      .expect(403);
    await request(app)
      .post('/api/auth/passphrase')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .send({ currentPassphrase: 'wrong-current-passphrase', newPassphrase: 'rotated-owner-passphrase-2027' })
      .expect(401);
    await request(app)
      .post('/api/auth/passphrase')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .send({ currentPassphrase: OWNER_PASSPHRASE, newPassphrase: 'tiny' })
      .expect(400);

    const rotated = await request(app)
      .post('/api/auth/passphrase')
      .set('Cookie', cookie)
      .set(OWNER_CSRF_HEADER, csrf)
      .send({ currentPassphrase: OWNER_PASSPHRASE, newPassphrase: 'rotated-owner-passphrase-2027' })
      .expect(200);
    expect(typeof rotated.body.csrfToken).toBe('string');
    expect(JSON.stringify(rotated.body)).not.toContain('rotated-owner-passphrase-2027');

    // Both old sessions are gone, the old passphrase no longer works, the new one does.
    await request(app).get('/api/logs').set('Cookie', cookie).expect(401);
    await request(app).get('/api/logs').set('Cookie', second.cookie).expect(401);
    await request(app).post('/api/auth/login').send({ passphrase: OWNER_PASSPHRASE }).expect(401);
    await request(app).post('/api/auth/login').send({ passphrase: 'rotated-owner-passphrase-2027' }).expect(200);
  });

  it('never returns the passphrase or its hash in any auth response', async () => {
    const db = makeDb();
    const app = appWith(db);
    const setup = await setupOwner(app, db);
    const row = db.prepare('SELECT passphrase_hash FROM owner_credentials').get() as { passphrase_hash: string };
    const login = await request(app).post('/api/auth/login').send({ passphrase: OWNER_PASSPHRASE }).expect(200);
    for (const body of [setup.body, login.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(OWNER_PASSPHRASE);
      expect(text).not.toContain(row.passphrase_hash);
      expect(Object.keys(body as object).sort()).toEqual(['authenticated', 'configured', 'csrfToken', 'expiresAt']);
    }
  });
});
