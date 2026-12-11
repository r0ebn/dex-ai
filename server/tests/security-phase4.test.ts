import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { makeDb, quietLogger, settingsOf, authedApp } from './helpers.js';
import { openBreakers } from '../src/safety/breakers.js';

const app = () => authedApp({ db: makeDb(), market: {}, logger: quietLogger });

describe('Phase 4 security surface', () => {
  it('sets browser-hardening headers and hides the server signature', async () => {
    const res = await request(app()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain("object-src 'none'");
    expect(res.headers['content-security-policy']).not.toContain("script-src 'unsafe-inline'");
  });

  it('refuses emergency stop without the exact confirmation phrase', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    for (const body of [{}, { confirm: 'yes' }, { confirm: 'emergency stop' }, { confirm: 'EMERGENCY STOP', extra: 1 }]) {
      const res = await request(a).post('/api/safety/emergency-stop').send(body);
      expect(res.status).toBe(400);
    }
    expect(settingsOf(db).system_paused).toBe(false);
    expect(openBreakers(db)).toHaveLength(0);
  });

  it('engages the emergency stop, audits it, and blocks trading', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    const res = await request(a)
      .post('/api/safety/emergency-stop')
      .send({ confirm: 'EMERGENCY STOP', reason: 'drill' });
    expect(res.status).toBe(202);
    expect(res.body.paused).toBe(true);
    expect(settingsOf(db).system_paused).toBe(true);
    expect(openBreakers(db).map((b) => b.key)).toContain('emergency_stop');

    const audit = db
      .prepare(`SELECT message FROM system_logs WHERE scope = 'audit' AND message LIKE 'Emergency stop%'`)
      .all() as { message: string }[];
    expect(audit.length).toBeGreaterThan(0);

    const safety = await request(a).get('/api/safety');
    expect(safety.body.tradingBlock.blocked).toBe(true);
    expect(safety.body.telegram.configured).toBe(false);
  });

  it('requires confirmations for resume, breaker reset and reconcile', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    expect((await request(a).post('/api/safety/resume').send({})).status).toBe(400);
    expect((await request(a).post('/api/safety/resume').send({ confirm: 'RESUME' })).status).toBe(200);
    expect((await request(a).post('/api/safety/breakers/rpc/reset').send({})).status).toBe(400);
    expect((await request(a).post('/api/safety/breakers/not_a_breaker/reset').send({ confirm: 'RESET' })).status).toBe(404);
    expect((await request(a).post('/api/safety/reconcile').send({ confirm: 'NOPE' })).status).toBe(400);
    expect((await request(a).post('/api/safety/reconcile').send({ confirm: 'RECONCILE' })).status).toBe(200);
  });

  it('rejects SQL-looking strategy keys before any query runs', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    const res = await request(a).post('/api/backtest').send({ strategyKey: "' OR 1=1--" });
    expect(res.status).toBe(400);
    const unknown = await request(a).post('/api/backtest').send({ strategyKey: 'ghost' });
    expect(unknown.status).toBe(404);
    // The table is still intact and strategies are readable.
    expect((await request(a).get('/api/strategies')).status).toBe(200);
  });

  it('answers a backtest request without snapshots with a 409, not a crash', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    const res = await request(a).post('/api/backtest').send({ strategyKey: 'momentum' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_data');
  });

  it('rate-limits repeated expensive requests', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const res = await request(a).post('/api/backtest').send({ strategyKey: "' OR 1=1--" });
      statuses.push(res.status);
    }
    expect(statuses[0]).toBe(400);
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s === 500)).toHaveLength(0);
  });

  it('rejects oversized bodies', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    const res = await request(a)
      .patch('/api/settings')
      .set('content-type', 'application/json')
      .send({ padding: 'x'.repeat(200_000) });
    expect(res.status).toBe(413);
  });

  it('validates smart-money query parameters instead of passing them through', async () => {
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger });
    const res = await request(a).get('/api/smart-money?windowHours=99999&limit=1;DROP%20TABLE%20tokens');
    expect(res.status).toBe(200);
    expect(res.body.windowHours).toBe(168);
    expect(Array.isArray(res.body.rows)).toBe(true);
    expect(res.body.caveat).toContain('No wallet identities');
  });

  it('does not expose the wallet passphrase or bot token through safety endpoints', async () => {
    const token = '999:bot-token-value-not-for-output';
    process.env.TELEGRAM_BOT_TOKEN = token;
    const db = makeDb();
    const a = authedApp({ db, market: {}, logger: quietLogger, telegramConfigured: true, telegramAllowedUsers: 1 });
    const res = await request(a).get('/api/safety');
    expect(JSON.stringify(res.body)).not.toContain(token);
    expect(res.body.telegram.configured).toBe(true);
    delete process.env.TELEGRAM_BOT_TOKEN;
  });
});
