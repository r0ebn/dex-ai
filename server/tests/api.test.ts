import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { executePaperBuy, executePaperSell } from '../src/execution/paper.js';
import { finiteNumbers, medianOfFinite } from '../src/lib/stats.js';
import { MINT, PAIR, assertLedgerInvariant, authedApp, makeDb, quietLogger, settingsOf } from './helpers.js';
import { haltPaperOnBoot, startPaperSession, stopPaperTrading } from '../src/trading/paper-session.js';
import { createApp } from '../src/app.js';
import { errorHandler } from '../src/api/routes.js';
import { requestId } from '../src/lib/request-id.js';

const market = {} as DexScreenerClient;

async function setup() {
  const db = makeDb();
  const app = authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
  const buy = await executePaperBuy(
    { db, settings: settingsOf(db) },
    {
      tokenMint: MINT,
      pairAddress: PAIR,
      symbol: 'TEST',
      strategyKey: 'momentum',
      decisionId: 21,
      desiredUsd: 75,
      expectedPrice: 0.001,
      liquidityUsd: 100_000,
      skipQuote: true,
    },
  );
  return { db, app, positionId: buy.positionId as number };
}

describe('paper portfolio API', () => {
  it('reports portfolio, limits and equity', async () => {
    const { app } = await setup();
    const res = await request(app).get('/api/portfolio').expect(200);
    expect(res.body.mode).toBe('paper');
    expect(res.body.state.equityUsd).toBeCloseTo(99.96, 2);
    expect(res.body.state.openPositions).toBe(1);
    expect(res.body.limits.reserveCapitalUsd).toBe(25);
    expect(res.body.limits.maxOpenPositions).toBe(4);
    expect(res.body.trading.stopLossPct).toBe(10);
    expect(res.body.disclaimer).toContain('Paper portfolio');
  });

  it('lists open positions with unrealized P&L and exit levels', async () => {
    const { app } = await setup();
    const res = await request(app).get('/api/positions?state=open').expect(200);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item.symbol).toBe('TEST');
    expect(item.takeProfitPrice).toBeCloseTo(item.entryPrice * 1.2, 10);
    expect(item.stopPrice).toBeCloseTo(0.001 * 0.9, 12);
    expect(item.unrealizedPnlPct).toBeCloseTo(-0.5305, 3);
    expect(typeof item.ageMinutes).toBe('number');
  });

  it('closes a position once and rejects the repeat', async () => {
    const { app, db, positionId } = await setup();
    const close = await request(app).post(`/api/positions/${positionId}/close`).expect(200);
    expect(close.body.ok).toBe(true);
    expect(close.body.result.realizedPnlUsd).toBeLessThan(0);

    await request(app).post(`/api/positions/${positionId}/close`).expect(409);
    const trades = await request(app).get('/api/trades').expect(200);
    expect(trades.body.items.filter((t: { side: string }) => t.side === 'sell')).toHaveLength(1);
    assertLedgerInvariant(db);
  });

  it('rejects a bad position id and an unknown one', async () => {
    const { app } = await setup();
    await request(app).post('/api/positions/abc/close').expect(400);
    await request(app).post('/api/positions/9999/close').expect(404);
  });

  it('serves trade history with fees, slippage and realized P&L', async () => {
    const { app, positionId } = await setup();
    await request(app).post(`/api/positions/${positionId}/close`).expect(200);
    const res = await request(app).get('/api/trades?limit=10').expect(200);
    expect(res.body.items).toHaveLength(2);
    const sell = res.body.items.find((t: { side: string }) => t.side === 'sell');
    expect(sell.netPnlUsd).toBeLessThan(0);
    expect(sell.feesUsd).toBeGreaterThan(0);
    expect(sell.slippageBps).toBeGreaterThan(0);
    expect(sell.priceImpactPct).toBeGreaterThan(0);
  });

  it('filters trade history by side and mint without an ambiguous-column error', async () => {
    // trades and orders both carry `side` and `token_mint`; the join is left, so the filter
    // columns must be qualified. Before the fix SQLite returned 500 "ambiguous column name: side".
    const { app, positionId } = await setup();
    await request(app).post(`/api/positions/${positionId}/close`).expect(200);

    const buys = await request(app).get('/api/trades?side=buy').expect(200);
    expect(buys.body.items).toHaveLength(1);
    expect(buys.body.items.every((t: { side: string }) => t.side === 'buy')).toBe(true);

    const sells = await request(app).get('/api/trades?side=sell').expect(200);
    expect(sells.body.items).toHaveLength(1);
    expect(sells.body.items.every((t: { side: string }) => t.side === 'sell')).toBe(true);

    const byMint = await request(app).get(`/api/trades?mint=${MINT}`).expect(200);
    expect(byMint.body.items).toHaveLength(2);
  });

  it('serves the performance report and equity curve', async () => {
    const { app } = await setup();
    const res = await request(app).get('/api/performance').expect(200);
    expect(res.body.state.startingCapitalUsd).toBe(100);
    expect(res.body.summary.trades).toBe(0);
    expect(Array.isArray(res.body.days)).toBe(true);
    expect(Array.isArray(res.body.curve)).toBe(true);
  });

  it('keeps open positions out of the closed-trade metrics and reports execution quality', async () => {
    const { app, positionId } = await setup();
    const open = await request(app).get('/api/performance').expect(200);
    expect(open.body.open.positions).toBe(1);
    expect(open.body.open.unrealizedPnlUsd).toBeLessThan(0);
    expect(open.body.summary.trades).toBe(0);
    expect(open.body.summary.expectancyUsd).toBeNull();
    expect(open.body.activity.fills).toEqual({ buy: 1, sell: 0 });
    expect(open.body.activity.entrySlippageBps).toBeGreaterThan(0);
    expect(open.body.activity.exitSlippageBps).toBeNull();

    await request(app).post(`/api/positions/${positionId}/close`).expect(200);
    const closed = await request(app).get('/api/performance').expect(200);
    expect(closed.body.summary.trades).toBe(1);
    expect(closed.body.summary.expectancyUsd).toBeCloseTo(closed.body.summary.netPnlUsd, 6);
    expect(closed.body.activity.fills).toEqual({ buy: 1, sell: 1 });
    expect(closed.body.activity.exitSlippageBps).toBeGreaterThan(0);
    expect(closed.body.open.positions).toBe(0);
    expect(closed.body.open.unrealizedPnlUsd).toBe(0);
  });

  it('counts blocked orders separately from fills', async () => {
    const { db } = await setup();
    await executePaperBuy(
      { db, settings: settingsOf(db) },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'DUST',
        strategyKey: 'momentum',
        desiredUsd: 0.5,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
        skipQuote: true,
      },
    );
    const app = authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
    const res = await request(app).get('/api/performance').expect(200);
    expect(res.body.activity.orders.filled).toBe(1);
    expect(res.body.activity.orders.blocked).toBe(1);
    expect(res.body.activity.fills).toEqual({ buy: 1, sell: 0 });
  });
});

describe('overview portfolio session scope', () => {
  it('shows the newest completed session ledger when stopped, not the legacy global portfolio row', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const app = authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });

    // First session trades (buy + sell fills) and stops.
    startPaperSession(db, { startingEquityUsd: 100 });
    const buyRes = await executePaperBuy(
      { db, settings: settingsOf(db) },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 21,
        desiredUsd: 25,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
        skipQuote: true,
      },
    );
    expect(buyRes.ok).toBe(true);
    const sellRes = await executePaperSell(
      { db, settings: settingsOf(db) },
      {
        positionId: buyRes.positionId as number,
        markPrice: 0.0012,
        reason: 'manual',
        idempotencyKey: `paper:sell:${buyRes.positionId}`,
        skipQuote: true,
      },
    );
    expect(sellRes.ok).toBe(true);
    stopPaperTrading(db, { actor: 'test' });

    // Second session: a fresh $100 ledger with no trades. This is the display session.
    startPaperSession(db, { startingEquityUsd: 100 });
    stopPaperTrading(db, { actor: 'test' });

    // The legacy global row diverges from every session ledger (mirrors production,
    // where it held $91.20 cash / -$1.26 realized while the newest ledger held $100 / $0).
    db.prepare(
      `UPDATE portfolio SET cash_usd = 91.2, realized_pnl_usd = -1.26, fees_paid_usd = 0.12 WHERE mode = 'paper'`,
    ).run();

    const res = await request(app).get('/api/overview').expect(200);
    expect(res.body.portfolio).toMatchObject({
      startingCapitalUsd: 100,
      cashUsd: 100,
      equityUsd: 100,
      realizedPnlUsd: 0,
      feesPaidUsd: 0,
      openPositions: 0,
      reservedUsd: 25,
      availableUsd: 75,
    });
    // Trades are counted for the display session only (the first session recorded 2 fills).
    expect(res.body.counts.trades).toBe(0);

    // And the Overview now agrees with the session-scoped /portfolio endpoint.
    const pf = await request(app).get('/api/portfolio').expect(200);
    expect(res.body.portfolio.equityUsd).toBe(pf.body.state.equityUsd);
    expect(res.body.portfolio.cashUsd).toBe(pf.body.state.cashUsd);
    expect(res.body.portfolio.realizedPnlUsd).toBe(pf.body.state.realizedPnlUsd);
  });

  it('shows the active session ledger while running, not the legacy global portfolio row', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const app = authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
    startPaperSession(db, { startingEquityUsd: 100 });
    const buyRes = await executePaperBuy(
      { db, settings: settingsOf(db) },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 21,
        desiredUsd: 25,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
        skipQuote: true,
      },
    );
    expect(buyRes.ok).toBe(true);
    // The helpers' compatibility trigger mirrors portfolio writes into the active
    // ledger; drop it so this test can diverge the legacy row the way production did.
    db.prepare(`DROP TRIGGER IF EXISTS test_sync_portfolio_to_active_session`).run();
    db.prepare(
      `UPDATE portfolio SET cash_usd = 91.2, realized_pnl_usd = -1.26 WHERE mode = 'paper'`,
    ).run();

    const res = await request(app).get('/api/overview').expect(200);
    const pf = await request(app).get('/api/portfolio').expect(200);
    expect(res.body.portfolio.equityUsd).toBe(pf.body.state.equityUsd);
    expect(res.body.portfolio.cashUsd).toBe(pf.body.state.cashUsd);
    expect(res.body.portfolio.openPositions).toBe(1);
    expect(res.body.portfolio.equityUsd).not.toBe(91.2);
    expect(res.body.counts.trades).toBe(1);
  });
});

describe('median 1h change aggregate', () => {
  function insertSnapshot(db: Db, mint: string, at: string, chg: number | string | null): void {
    db.prepare(
      `INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, chg_h1_pct, vol_h24_usd)
       VALUES (?, ?, ?, 1, 1000, ?, 500)`,
    ).run(`pair-${mint}`, mint, at, chg);
  }

  function appFor(db: Db) {
    return authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
  }

  it('keeps one extreme winner from setting the headline', async () => {
    const db = makeDb();
    const at = new Date().toISOString();
    insertSnapshot(db, 'outlier1', at, 1);
    insertSnapshot(db, 'outlier2', at, 2);
    insertSnapshot(db, 'outlier3', at, 3);
    insertSnapshot(db, 'outlier4', at, 10_000);
    const res = await request(appFor(db)).get('/api/overview').expect(200);
    expect(res.body.market.medianChange1h).toBeCloseTo(2.5, 10);
    expect(res.body.market.medianChange1h).not.toBeCloseTo(2501.5, 1); // the mean it replaced
    expect(res.body.market).not.toHaveProperty('avgChange1h');
  });

  it('handles negative values without clamping them to zero', async () => {
    const db = makeDb();
    const at = new Date().toISOString();
    insertSnapshot(db, 'neg1', at, -10);
    insertSnapshot(db, 'neg2', at, -2);
    insertSnapshot(db, 'neg3', at, 4);
    insertSnapshot(db, 'neg4', at, null);
    const res = await request(appFor(db)).get('/api/overview').expect(200);
    expect(res.body.market.medianChange1h).toBeCloseTo(-2, 10);
  });

  it('excludes missing and invalid values instead of treating them as zero', async () => {
    const db = makeDb();
    const at = new Date().toISOString();
    insertSnapshot(db, 'bad1', at, null);
    insertSnapshot(db, 'bad2', at, 'nan');
    insertSnapshot(db, 'bad3', at, 'Infinity');
    insertSnapshot(db, 'bad4', at, Number.NEGATIVE_INFINITY);
    insertSnapshot(db, 'good1', at, 5);
    insertSnapshot(db, 'good2', at, 7);
    const res = await request(appFor(db)).get('/api/overview').expect(200);
    // If invalid values were coerced to 0 the median of six values would be 0.
    expect(res.body.market.medianChange1h).toBeCloseTo(6, 10);
    expect(res.body.market.sampled).toBe(6);
  });

  it('reports null when no sampled value is valid', async () => {
    const db = makeDb();
    const at = new Date().toISOString();
    insertSnapshot(db, 'none1', at, null);
    insertSnapshot(db, 'none2', at, 'n/a');
    const res = await request(appFor(db)).get('/api/overview').expect(200);
    expect(res.body.market.medianChange1h).toBeNull();
  });

  it('uses only the latest snapshot per token', async () => {
    const db = makeDb();
    const older = new Date(Date.now() - 60_000).toISOString();
    const at = new Date().toISOString();
    insertSnapshot(db, 'latest1', older, -50);
    insertSnapshot(db, 'latest1', at, 3);
    insertSnapshot(db, 'latest2', at, 5);
    const res = await request(appFor(db)).get('/api/overview').expect(200);
    expect(res.body.market.sampled).toBe(2);
    expect(res.body.market.medianChange1h).toBeCloseTo(4, 10);
  });
});

describe('medianOfFinite', () => {
  it('averages the two middle values of an even count', () => {
    expect(medianOfFinite([4, 1, 3, 2])).toBe(2.5);
    expect(medianOfFinite([-1e308, 1e308])).toBe(0);
  });

  it('returns the middle value of an odd count', () => {
    expect(medianOfFinite([9, 1, 5])).toBe(5);
  });

  it('returns null when nothing valid remains', () => {
    expect(medianOfFinite([])).toBeNull();
    expect(medianOfFinite([null, undefined, Number.NaN, Infinity, 'abc', ''])).toBeNull();
    expect(finiteNumbers([null, '2.5', ' ', Number.NaN, -3])).toEqual([2.5, -3]);
  });
});

describe('paper strategy selection API', () => {
  const stoppedApp = () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    return { db, app: authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' }) };
  };

  it('lists strategies with their paper compatibility', async () => {
    const { app } = stoppedApp();
    const res = await request(app).get('/api/paper/strategies').expect(200);
    const keys = res.body.items.map((i: { key: string }) => i.key);
    // DEX AI 2.0: P6 joined the catalog as a selectable hunter (opt-in, see defaults).
    expect(keys).toEqual(['momentum', 'new_token', 'p6', 'smart_money']);
    expect(res.body.items.find((i: { key: string }) => i.key === 'p6').selectable).toBe(true);
    const smart = res.body.items.find((i: { key: string }) => i.key === 'smart_money');
    expect(smart.selectable).toBe(false);
    expect(smart.paperCompatibility).toBe('requires_implementation');
    expect(res.body.defaults).toEqual(['momentum', 'new_token']);
    expect(res.body.simulatedOnly).toBe(true);
    expect(res.body.liveTradingEnabled).toBe(false);
    expect(res.body.allocationPreview.policy).toBe('equal-share');
  });

  it('refuses a start with zero strategies and leaves the desk stopped', async () => {
    const { app } = stoppedApp();
    const res = await request(app).post('/api/paper/start').send({ strategyKeys: [] }).expect(400);
    expect(res.body.error).toBe('no_strategies_selected');
    const state = await request(app).get('/api/paper/state').expect(200);
    expect(state.body.status).toBe('stopped');
    expect(state.body.sessions).toEqual([]);
  });

  it('refuses a strategy that has no paper signal path', async () => {
    const { app } = stoppedApp();
    const res = await request(app).post('/api/paper/start').send({ strategyKeys: ['smart_money'] }).expect(400);
    expect(res.body.error).toBe('strategy_not_paper_compatible');
  });

  it('starts a session with the selected strategies and exposes them, then refuses a change', async () => {
    const { app } = stoppedApp();
    const start = await request(app).post('/api/paper/start').send({ strategyKeys: ['momentum'] }).expect(201);
    expect(start.body.state.status).toBe('running');
    expect(start.body.state.strategies.config).toEqual([{ key: 'momentum', name: 'Momentum Trading', version: 1 }]);
    expect(start.body.state.strategies.selectionRecorded).toBe(true);
    expect(start.body.state.strategies.attribution).toHaveLength(1);

    const again = await request(app).post('/api/paper/start').send({ strategyKeys: ['new_token'] }).expect(409);
    expect(again.body.error).toBe('already_running');

    const state = await request(app).get('/api/paper/state').expect(200);
    expect(state.body.strategies.config.map((s: { key: string }) => s.key)).toEqual(['momentum']);

    await request(app).post('/api/paper/stop').expect(200);
    const sessions = await request(app).get('/api/paper/sessions').expect(200);
    expect(sessions.body.items[0].strategies).toEqual([{ key: 'momentum', name: 'Momentum Trading', version: 1 }]);
    expect(sessions.body.items[0].status).toBe('stopped');
    expect(sessions.body.items[0].stoppedAt).not.toBeNull();
  });
});

describe('incident hardening: probes, request ids, restart safety', () => {
  const boot = () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    return { db, app: authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' }) };
  };

  it('keeps liveness free of database work and reports it on readiness', async () => {
    const { db, app } = boot();
    const health = await request(app).get('/api/health').expect(200);
    expect(health.body).toMatchObject({ ok: true });
    expect(health.body.checks).toBeUndefined();

    const ready = await request(app).get('/api/ready').expect(200);
    expect(ready.body).toMatchObject({ ready: true, checks: { database: 'ok' } });

    // Readiness must answer 503 and name the dependency, not 500: a monitor reads it.
    db.close();
    const degraded = await request(app).get('/api/ready');
    expect(degraded.status).toBe(503);
    expect(degraded.body).toMatchObject({ ready: false, checks: { database: 'error' } });
    await request(app).get('/api/health').expect(200);
  });

  it('serves readiness without a session and every other route still needs one', async () => {
    const { db } = boot();
    const open = createApp({ db, market, logger: quietLogger, staticDir: '/nonexistent', ownerAuth: true });
    await request(open).get('/api/ready').expect(200);
    const unauth = await request(open).get('/api/trades');
    expect(unauth.status).toBe(401);
  });

  it('echoes a request id on every response and reuses a caller-supplied one', async () => {
    const { app } = boot();
    const generated = await request(app).get('/api/health').expect(200);
    expect(generated.headers['x-request-id']).toMatch(/^[A-Za-z0-9-]{8,}$/);

    const supplied = await request(app).get('/api/health').set('x-request-id', 'trace-abc-123').expect(200);
    expect(supplied.headers['x-request-id']).toBe('trace-abc-123');

    // A hostile value never lands in a header.
    const rejected = await request(app).get('/api/health').set('x-request-id', 'bad value with spaces').expect(200);
    expect(rejected.headers['x-request-id']).not.toBe('bad value with spaces');
  });

  it('never resumes a running paper session across a restart', async () => {
    const { db, app } = boot();
    await request(app).post('/api/paper/start').send({ strategyKeys: ['momentum'] }).expect(201);
    const sessionId = (await request(app).get('/api/paper/state')).body.session.id;
    expect(sessionId).toBeTruthy();

    const result = haltPaperOnBoot(db);
    expect(result).toEqual({ halted: true, session: sessionId });

    const state = await request(app).get('/api/paper/state').expect(200);
    expect(state.body.status).toBe('stopped');
    expect(state.body.session).toBeNull();
    // The session stays in history with its reason recorded; nothing is deleted.
    const sessions = await request(app).get('/api/paper/sessions').expect(200);
    const kept = sessions.body.items.find((s: { id: string }) => s.id === sessionId);
    expect(kept.status).toBe('stopped');
    expect(kept.stoppedAt).toBeTruthy();

    // A second boot is a no-op: no second finalisation, no changed timestamps.
    expect(haltPaperOnBoot(db)).toEqual({ halted: false, session: null });
  });
});

describe('incident hardening: failure shapes', () => {
  const throwingApp = (err: unknown) => {
    const app = express();
    app.use(requestId(quietLogger));
    app.get('/x', () => {
      throw err;
    });
    app.use(errorHandler(quietLogger));
    return app;
  };

  it('returns a request id in the 500 body that matches the response header', async () => {
    const app = throwingApp(new Error('boom'));
    const res = await request(app).get('/x').set('x-request-id', 'trace-500-shape');
    expect(res.status).toBe(500);
    expect(res.headers['x-request-id']).toBe('trace-500-shape');
    // Success is never faked, and the internal message never leaks.
    expect(res.body).toEqual({
      error: 'internal_error',
      message: 'Unexpected server error',
      requestId: 'trace-500-shape',
    });
    expect(JSON.stringify(res.body)).not.toContain('boom');
  });

  it('maps a locked database to a retryable 503 rather than a 500', async () => {
    const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const res = await request(throwingApp(busy)).get('/x');
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('database_busy');
  });

  it('keeps a request id on 4xx so a refused write can be traced too', async () => {
    const rejected = Object.assign(new Error('bad body'), { status: 400, code: 'bad_request' });
    const res = await request(throwingApp(rejected)).get('/x');
    expect(res.status).toBe(400);
    expect(res.body.requestId).toBeTruthy();
  });
});

describe('overview top candidates freshness', () => {
  const HOUR = 60 * 60 * 1000;
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  function seedToken(db: Db, mint: string, symbol: string, at: string): void {
    db.prepare(
      "INSERT OR REPLACE INTO tokens (mint, symbol, name, chain_id, first_seen_at, last_seen_at, source) VALUES (?, ?, ?, 'solana', ?, ?, 'test')",
    ).run(mint, symbol, symbol, at, at);
  }
  function seedScore(db: Db, mint: string, at: string, score: number, risk: string): void {
    db.prepare(
      `INSERT INTO token_scores (token_mint, pair_address, scored_at, total_score, band, coverage, risk_level, components_json, reasons_json)
       VALUES (?, ?, ?, ?, 'B', 0.9, ?, '{}', '[]')`,
    ).run(mint, `pair-${mint}`, at, score, risk);
  }
  function seedSnapshot(db: Db, mint: string, at: string, chg: number): void {
    db.prepare(
      `INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, chg_h1_pct, vol_h24_usd)
       VALUES (?, ?, ?, 1, 1000, ?, 500)`,
    ).run(`pair-${mint}`, mint, at, chg);
  }
  function seedPair(db: Db, mint: string, pair: string, at: string, price: number, liq: number): void {
    db.prepare(
      `INSERT OR REPLACE INTO token_pairs (pair_address, token_mint, dex_id, quote_mint, quote_symbol, price_usd, liquidity_usd, updated_at)
       VALUES (?, ?, 'raydium', 'USDC', 'USDC', ?, ?, ?)`,
    ).run(pair, mint, price, liq, at);
  }
  function appFor(db: Db) {
    return authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
  }

  it('drops a stale all-time leader whose score is older than the freshness window', async () => {
    const db = makeDb();
    seedToken(db, 'stale-mint', 'STALE', iso(3 * HOUR));
    seedScore(db, 'stale-mint', iso(3 * HOUR), 99, 'HIGH');
    seedSnapshot(db, 'stale-mint', iso(3 * HOUR), 1_062_569);
    seedToken(db, 'fresh-mint', 'FRESH', iso(0));
    seedScore(db, 'fresh-mint', iso(0), 65, 'MEDIUM');
    seedSnapshot(db, 'fresh-mint', iso(0), 5);

    const res = await request(appFor(db)).get('/api/overview').expect(200);
    const symbols = (res.body.best as { symbol: string }[]).map((b) => b.symbol);
    expect(symbols).toContain('FRESH');
    expect(symbols).not.toContain('STALE');
  });

  it('shows the newest snapshot change for a token, not an older one', async () => {
    const db = makeDb();
    seedToken(db, 'fresh-mint', 'FRESH', iso(0));
    seedScore(db, 'fresh-mint', iso(0), 65, 'MEDIUM');
    seedSnapshot(db, 'fresh-mint', iso(50 * 60 * 1000), 999);
    seedSnapshot(db, 'fresh-mint', iso(0), 5);

    const res = await request(appFor(db)).get('/api/overview').expect(200);
    const row = (res.body.best as { symbol: string; chgH1: number }[]).find((b) => b.symbol === 'FRESH');
    expect(row?.chgH1).toBe(5);
  });

  it('prices a token from its richest pair when several pairs exist', async () => {
    const db = makeDb();
    seedToken(db, 'fresh-mint', 'FRESH', iso(0));
    seedScore(db, 'fresh-mint', iso(0), 65, 'MEDIUM');
    seedPair(db, 'fresh-mint', 'pair-poor', iso(0), 1, 10);
    seedPair(db, 'fresh-mint', 'pair-rich', iso(0), 2, 99_999);

    const res = await request(appFor(db)).get('/api/overview').expect(200);
    const row = (res.body.best as { symbol: string; priceUsd: number; liquidityUsd: number }[]).find(
      (b) => b.symbol === 'FRESH',
    );
    expect(row?.priceUsd).toBe(2);
    expect(row?.liquidityUsd).toBe(99_999);
  });

  it('prices a token from its freshest pair, not a stale richer one', async () => {
    const db = makeDb();
    seedToken(db, 'fresh-mint', 'FRESH', iso(0));
    seedScore(db, 'fresh-mint', iso(0), 65, 'MEDIUM');
    // Stale pair with enormous fake liquidity (worthless quote token, days old).
    seedPair(db, 'fresh-mint', 'pair-stale-rich', iso(6 * 24 * HOUR), 493.8, 10_515_082);
    // The pair the scanner actually sees now.
    seedPair(db, 'fresh-mint', 'pair-fresh', iso(0), 0.05443, 926_904);

    const res = await request(appFor(db)).get('/api/overview').expect(200);
    const row = (res.body.best as { symbol: string; priceUsd: number; liquidityUsd: number }[]).find(
      (b) => b.symbol === 'FRESH',
    );
    expect(row?.priceUsd).toBe(0.05443);
    expect(row?.liquidityUsd).toBe(926_904);
  });

  it('still excludes CRITICAL risk tokens even when fresh', async () => {
    const db = makeDb();
    seedToken(db, 'crit-mint', 'CRIT', iso(0));
    seedScore(db, 'crit-mint', iso(0), 95, 'CRITICAL');

    const res = await request(appFor(db)).get('/api/overview').expect(200);
    const symbols = (res.body.best as { symbol: string }[]).map((b) => b.symbol);
    expect(symbols).not.toContain('CRIT');
  });
});

describe('tracked tokens freshness', () => {
  const HOUR = 60 * 60 * 1000;
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  function seedToken(db: Db, mint: string, symbol: string, lastSeenAt: string): void {
    db.prepare(
      "INSERT OR REPLACE INTO tokens (mint, symbol, name, chain_id, first_seen_at, last_seen_at, source) VALUES (?, ?, ?, 'solana', ?, ?, 'test')",
    ).run(mint, symbol, symbol, lastSeenAt, lastSeenAt);
  }
  function seedScore(db: Db, mint: string, at: string, score: number): void {
    db.prepare(
      `INSERT INTO token_scores (token_mint, pair_address, scored_at, total_score, band, coverage, risk_level, components_json, reasons_json)
       VALUES (?, ?, ?, ?, 'B', 0.9, 'HIGH', '{}', '[]')`,
    ).run(mint, `pair-${mint}`, at, score);
  }
  function appFor(db: Db) {
    return authedApp({ db, market, logger: quietLogger, staticDir: '/nonexistent' });
  }
  function seedStonkLike(db: Db): void {
    seedToken(db, 'ghost-mint', 'GHOST', iso(4 * 24 * HOUR));
    seedScore(db, 'ghost-mint', iso(4 * 24 * HOUR), 99);
    seedToken(db, 'fresh-mint', 'FRESH', iso(0));
    seedScore(db, 'fresh-mint', iso(0), 65);
  }

  it('drops tokens the scanner has not seen for over 24h from the default list', async () => {
    const db = makeDb();
    seedStonkLike(db);
    const res = await request(appFor(db)).get('/api/market/tokens').expect(200);
    const symbols = (res.body.items as { symbol: string }[]).map((t) => t.symbol);
    expect(symbols).toContain('FRESH');
    expect(symbols).not.toContain('GHOST');
    expect(res.body.total).toBe(1);
  });

  it('still finds a stale token through an explicit search', async () => {
    const db = makeDb();
    seedStonkLike(db);
    const res = await request(appFor(db)).get('/api/market/tokens?search=GHOST').expect(200);
    const symbols = (res.body.items as { symbol: string }[]).map((t) => t.symbol);
    expect(symbols).toContain('GHOST');
  });

  it('returns stale tokens when stale=1 is requested', async () => {
    const db = makeDb();
    seedStonkLike(db);
    const res = await request(appFor(db)).get('/api/market/tokens?stale=1').expect(200);
    const symbols = (res.body.items as { symbol: string }[]).map((t) => t.symbol);
    expect(symbols).toContain('GHOST');
    expect(symbols).toContain('FRESH');
  });
});
