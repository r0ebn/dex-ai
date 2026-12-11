import { describe, expect, it } from 'vitest';
import {
  evaluateBreakers,
  freshness,
  listBreakers,
  openBreakers,
  resetBreaker,
  tradingBlock,
  tripBreaker,
} from '../src/safety/breakers.js';
import { emergencyStop, resumeTrading } from '../src/safety/emergency.js';
import { readReconcileResult, reconcileOnBoot } from '../src/safety/reconcile.js';
import { executePaperBuy } from '../src/execution/paper.js';
import { MINT, PAIR, insertSnapshot, makeDb, quietLogger, settingsOf } from './helpers.js';

const buy = (db: ReturnType<typeof makeDb>, over: Record<string, unknown> = {}) =>
  executePaperBuy(
    { db, settings: settingsOf(db), quote: null },
    {
      tokenMint: MINT,
      pairAddress: PAIR,
      symbol: 'TEST',
      strategyKey: 'momentum',
      decisionId: 1,
      desiredUsd: 75,
      expectedPrice: 0.001,
      liquidityUsd: 100_000,
      skipQuote: true,
      ...over,
    },
  );

describe('circuit breakers', () => {
  it('trips once, blocks trading, and only clears on an owner reset', () => {
    const db = makeDb();
    expect(tradingBlock(db).blocked).toBe(false);
    expect(tripBreaker(db, quietLogger, 'rpc', 'RPC unreachable')).toBe(true);
    expect(tripBreaker(db, quietLogger, 'rpc', 'RPC unreachable again')).toBe(false);
    expect(tradingBlock(db)).toEqual({
      blocked: true,
      reasons: [{ key: 'rpc', reason: 'RPC unreachable' }],
    });
    const events = db
      .prepare(`SELECT code FROM risk_events WHERE code = 'BREAKER_RPC'`)
      .all() as { code: string }[];
    expect(events).toHaveLength(1);
    expect(resetBreaker(db, quietLogger, 'rpc', 'test-owner')).toBe(true);
    expect(tradingBlock(db).blocked).toBe(false);
    expect(listBreakers(db).find((b) => b.key === 'rpc')?.resetAt).toBeTruthy();
  });

  it('treats missing market data as stale and clears the breaker after a fresh scan', () => {
    const db = makeDb();
    const settings = settingsOf(db);
    expect(freshness(db, settings).stale).toBe(true);

    const first = evaluateBreakers({ db, logger: quietLogger });
    expect(first.tripped.map((t) => t.key)).toContain('market_data');
    expect(openBreakers(db).map((b) => b.key)).toContain('market_data');
    expect(tradingBlock(db).blocked).toBe(true);

    insertSnapshot(db, { price: 0.001 });
    const second = evaluateBreakers({ db, logger: quietLogger });
    expect(second.autoClosed).toContain('market_data');
    expect(openBreakers(db).map((b) => b.key)).not.toContain('market_data');
  });

  it('marks data stale once the newest observation ages past three intervals', () => {
    // Pin the interval: three 600 s intervals = 30 min, so a one-hour-old snapshot is stale.
    const db = makeDb({ scan_interval_seconds: 600 });
    const settings = settingsOf(db);
    insertSnapshot(db, { price: 0.001, at: new Date(Date.now() - 3_600_000).toISOString() });
    const fresh = freshness(db, settings);
    expect(fresh.stale).toBe(true);
    expect(fresh.ageSeconds).toBeGreaterThan(3000);
  });

  it('never trips daily_loss any more, however large the loss (DEX AI 2.0)', () => {
    const db = makeDb({ daily_loss_limit_usd: 10 });
    insertSnapshot(db, { price: 0.001 });
    db.prepare(
      `INSERT INTO trades (token_mint, symbol, side, mode, executed_at, price, amount_usd, token_amount, fees_usd, net_pnl_usd, strategy_key)
       VALUES (?, 'TEST', 'sell', 'paper', ?, 0.0009, 75, 83333, 0.1, -50, 'momentum')`,
    ).run(MINT, new Date().toISOString());
    const result = evaluateBreakers({ db, logger: quietLogger });
    // Trading breakers were removed by the owner; only technical guards trip.
    expect(result.tripped.map((t) => t.key)).not.toContain('daily_loss');
    expect(tradingBlock(db).blocked).toBe(false);
  });

  it('never trips drawdown any more, and an old open drawdown row cannot veto (DEX AI 2.0)', () => {
    const db = makeDb({ max_drawdown_pct: 25 });
    insertSnapshot(db, { price: 0.001 });
    db.prepare(`UPDATE portfolio SET cash_usd = 500, high_water_usd = 1000 WHERE mode = 'paper'`).run();
    const result = evaluateBreakers({ db, logger: quietLogger });
    expect(result.tripped.map((t) => t.key)).not.toContain('drawdown');
    // A leftover open row from a pre-2.0 database is listed but never blocks.
    tripBreaker(db, quietLogger, 'drawdown', 'leftover from before 2.0');
    expect(openBreakers(db).map((b) => b.key)).toContain('drawdown');
    expect(tradingBlock(db).blocked).toBe(false);
  });
});

describe('emergency stop', () => {
  it('pauses scanning, trips the emergency breaker and can liquidate paper positions', async () => {
    const db = makeDb();
    const opened = await buy(db);
    expect(opened.ok).toBe(true);
    insertSnapshot(db, { price: 0.0012 });

    const result = await emergencyStop({ db, logger: quietLogger }, { actor: 'test', liquidate: true });
    expect(result.paused).toBe(true);
    expect(result.tripped).toContain('emergency_stop');
    expect(result.liquidated[0]?.ok).toBe(true);
    expect(settingsOf(db).system_paused).toBe(true);
    expect(tradingBlock(db).blocked).toBe(true);

    const position = db.prepare('SELECT state, exit_reason FROM positions WHERE id = ?').get(opened.positionId) as {
      state: string;
      exit_reason: string | null;
    };
    expect(position.state).toBe('closed');
    expect(position.exit_reason).toBe('emergency_stop');
    const sells = db
      .prepare(`SELECT COUNT(*) AS n FROM trades WHERE side = 'sell' AND mode = 'paper'`)
      .get() as { n: number };
    expect(sells.n).toBe(1);
  });

  it('resumes scanning and clears only the emergency breaker', async () => {
    const db = makeDb();
    await emergencyStop({ db, logger: quietLogger }, { actor: 'test' });
    tripBreaker(db, quietLogger, 'drawdown', 'still in drawdown');
    const resumed = resumeTrading({ db, logger: quietLogger }, 'test');
    expect(settingsOf(db).system_paused).toBe(false);
    expect(resumed.resetEmergencyBreaker).toBe(true);
    expect(resumed.stillBlocked.map((b) => b.key)).toEqual(['drawdown']);
    expect(openBreakers(db).map((b) => b.key)).toEqual(['drawdown']);
  });
});

describe('restart reconciliation', () => {
  const insertOrder = (
    db: ReturnType<typeof makeDb>,
    status: string,
    mode: string,
    at: string,
    key: string,
  ) => {
    db.prepare(
      `INSERT INTO orders (idempotency_key, created_at, updated_at, token_mint, side, mode, status)
       VALUES (?, ?, ?, ?, 'buy', ?, ?)`,
    ).run(key, at, at, MINT, mode, status);
  };

  it('fails abandoned paper orders and flags unknown live orders', () => {
    const db = makeDb();
    const old = new Date(Date.now() - 3_600_000).toISOString();
    insertOrder(db, 'pending', 'paper', old, 'k-paper-1');
    insertOrder(db, 'sent', 'live', old, 'k-live-1');

    const result = reconcileOnBoot({ db, logger: quietLogger });
    expect(result.abandonedOrders).toHaveLength(2);
    expect(result.warnings.join(' ')).toContain('unknown');

    const paper = db.prepare(`SELECT status, error FROM orders WHERE idempotency_key = 'k-paper-1'`).get() as {
      status: string;
      error: string;
    };
    expect(paper.status).toBe('failed');
    expect(paper.error).toContain('RECONCILED_ON_RESTART');

    const live = db.prepare(`SELECT status FROM orders WHERE idempotency_key = 'k-live-1'`).get() as { status: string };
    expect(live.status).toBe('unknown');
    expect(openBreakers(db).map((b) => b.key)).toContain('duplicate_execution');
    expect(readReconcileResult(db)?.warnings.length).toBeGreaterThan(0);
  });

  it('closes zero-quantity open positions and detects duplicate open positions', () => {
    const db = makeDb();
    const at = new Date().toISOString();
    const insertPosition = (mint: string, qty: number, pair: string) => {
      db.prepare(
        `INSERT INTO positions (token_mint, pair_address, symbol, mode, state, opened_at, entry_price, entry_amount_usd,
           token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct)
         VALUES (?, ?, 'DUP', 'paper', 'open', ?, 0.001, 10, 10000, ?, 10, 20, 10, 8)`,
      ).run(mint, pair, at, qty);
    };
    insertPosition(MINT, 0, PAIR);
    insertPosition(MINT, 10000, PAIR);
    insertPosition(MINT, 5000, 'pair-3');

    const result = reconcileOnBoot({ db, logger: quietLogger });
    expect(result.closedPositions).toHaveLength(1);
    expect(result.duplicatePositionMints).toContain(MINT);
    expect(openBreakers(db).map((b) => b.key)).toContain('duplicate_execution');
  });

  it('leaves recent in-flight orders alone', () => {
    const db = makeDb();
    insertOrder(db, 'pending', 'paper', new Date().toISOString(), 'k-recent');
    const result = reconcileOnBoot({ db, logger: quietLogger });
    expect(result.abandonedOrders).toHaveLength(0);
    const row = db.prepare(`SELECT status FROM orders WHERE idempotency_key = 'k-recent'`).get() as { status: string };
    expect(row.status).toBe('pending');
  });
});
