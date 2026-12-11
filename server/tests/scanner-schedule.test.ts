import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { executePaperBuy } from '../src/execution/paper.js';
import { activeSession, paperRunState } from '../src/trading/paper-session.js';
import { MINT, PAIR, authedApp, makeDb, quietLogger, settingsOf } from './helpers.js';

const market = {} as DexScreenerClient;

function app(db: ReturnType<typeof makeDb>, reschedule?: () => void) {
  return authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent', reschedule });
}

const stoppedDb = () => makeDb({ paper_trading_state: 'stopped' });

describe('paper trading control API', () => {
  it('reports stopped state and blocks execution before the first session', async () => {
    const db = stoppedDb();
    const server = app(db);
    const state = await request(server).get('/api/paper/state').expect(200);
    expect(state.body.status).toBe('stopped');
    expect(state.body.session).toBeNull();
    expect(state.body.sessions).toEqual([]);

    const buy = await executePaperBuy(
      { db, settings: settingsOf(db), quote: null },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 1,
        desiredUsd: 25,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
        skipQuote: true,
      },
    );
    expect(buy.ok).toBe(false);
    expect(buy.reason).toBe('PAPER_TRADING_STOPPED');
  });

  it('starts a $100 session, then stops it, and refuses a direct state patch', async () => {
    const db = stoppedDb();
    const server = app(db);

    const started = await request(server).post('/api/paper/start').send({ startingEquityUsd: 100 }).expect(201);
    expect(started.body.state.status).toBe('running');
    expect(started.body.state.ledger.startingCapitalUsd).toBe(100);
    expect(started.body.state.ledger.cashUsd).toBe(100);
    expect(paperRunState(db)).toBe('running');

    const again = await request(server).post('/api/paper/start').send({ startingEquityUsd: 100 }).expect(409);
    expect(again.body.error).toBe('already_running');

    const patched = await request(server).patch('/api/settings').send({ paper_trading_state: 'running' }).expect(400);
    expect(patched.body.messages.join(' ')).toContain('POST /paper/start');

    const stopped = await request(server).post('/api/paper/stop').send({}).expect(200);
    expect(stopped.body.state.status).toBe('stopped');
    expect(stopped.body.state.session).toBeNull();
    expect(activeSession(db)).toBeNull();
    expect((await request(server).get('/api/paper/sessions').expect(200)).body.items).toHaveLength(1);
  });

  it('rejects an unsupported interval and reschedules on a valid one without scanning', async () => {
    const db = stoppedDb();
    let reschedules = 0;
    const server = app(db, () => {
      reschedules += 1;
    });

    const bad = await request(server).patch('/api/scanner/schedule').send({ scan_interval_seconds: 180 }).expect(400);
    expect(bad.body.error).toBe('invalid_scan_interval');
    expect(bad.body.supported).toEqual([300, 600, 1800, 3600, 14_400]);

    const ok = await request(server).patch('/api/scanner/schedule').send({ scan_interval_seconds: 14_400 }).expect(200);
    expect(ok.body.scanIntervalSeconds).toBe(14_400);
    expect(reschedules).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM orders`).get()).toEqual({ n: 0 });

    const schedule = await request(server).get('/api/scanner/schedule').expect(200);
    expect(schedule.body.scanIntervalSeconds).toBe(14_400);
    expect(schedule.body.nextScanAt).toBeNull();

    const settingsPatch = await request(server).patch('/api/settings').send({ scan_interval_seconds: 3600 }).expect(200);
    expect(settingsPatch.body.ok).toBe(true);
    expect(reschedules).toBe(2);
  });

  it('serves the next scan time the scheduler published', async () => {
    const db = stoppedDb();
    const next = '2026-12-01T16:00:00.000Z';
    db.prepare(`INSERT INTO job_state (key, value_json, updated_at) VALUES ('scheduler', ?, ?)`).run(
      JSON.stringify({ nextScanAt: next }),
      new Date().toISOString(),
    );
    const res = await request(app(db)).get('/api/scanner/state').expect(200);
    expect(res.body.nextScanAt).toBe(next);
    // A fresh install scans every 5 minutes; hourly read as a dead engine.
    expect(res.body.scanIntervalSeconds).toBe(300);
  });
});
