import { describe, expect, it } from 'vitest';
import { getBacktestRun, listBacktestRuns, runBacktest } from '../src/backtest/engine.js';
import { listStrategies, updateStrategy } from '../src/strategies/service.js';
import { smartMoneyFlow } from '../src/analytics/smart-money.js';
import { makeDb, quietLogger, settingsOf } from './helpers.js';
import type { Db } from '../src/db/client.js';

const MINT_BASE = 'Mint';

function seedMarket(db: Db, { tokens = 6, days = 8 } = {}): void {
  const start = Date.parse('2026-11-01T00:00:00.000Z');
  const rows: string[][] = [];
  const insert = db.prepare(
    `INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, chg_m5_pct, chg_h1_pct,
       vol_h1_usd, vol_m5_usd, vol_h24_usd, buys_h1, sells_h1)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let t = 0; t < tokens; t += 1) {
    const mint = `${MINT_BASE}${t}`;
    db.prepare(
      `INSERT OR IGNORE INTO tokens (mint, symbol, name, first_seen_at, last_seen_at, source) VALUES (?, ?, ?, ?, ?, 'test')`,
    ).run(mint, `T${t}`, `Token ${t}`, new Date(start).toISOString(), new Date(start).toISOString());
    // Each day is a sawtooth: +3% hourly for five steps, then -12% for three steps.
    let price = 0.001 * (1 + t * 0.1);
    for (let h = 0; h < days * 24; h += 1) {
      const step = h % 8;
      if (step > 0) price *= step <= 5 ? 1.03 : 0.96;
      const at = new Date(start + h * 3600_000).toISOString();
      insert.run(
        `pair-${t}`,
        mint,
        at,
        price,
        120_000 + t * 1000,
        step <= 5 ? 3 : -2,
        step <= 5 ? 6 : -3,
        30_000,
        10_000,
        400_000,
        120,
        60,
      );
      if (rows.length > 40_000) break;
    }
  }
}

describe('backtesting engine', () => {
  it('replays collected snapshots across chronological train/validation/test splits', () => {
    const db = makeDb();
    seedMarket(db);
    const report = runBacktest({ db, logger: quietLogger, strategyKey: 'momentum', tune: true });

    expect(report.strategyKey).toBe('momentum');
    expect(report.coverage.tokens).toBe(6);
    expect(report.coverage.spanDays).toBeGreaterThan(7);
    expect(report.train.name).toBe('train');
    expect(report.test.name).toBe('test');
    expect(report.coverage.perSplit.train + report.coverage.perSplit.validation + report.coverage.perSplit.test).toBe(
      report.coverage.snapshots,
    );
    expect(Date.parse(report.train.to)).toBeLessThanOrEqual(Date.parse(report.validation.from));
    expect(Date.parse(report.validation.to)).toBeLessThanOrEqual(Date.parse(report.test.from));

    // Metrics are real, not placeholders.
    expect(report.train.metrics.trades).toBeGreaterThan(0);
    expect(report.test.metrics.trades).toBeGreaterThan(0);
    expect(report.test.metrics.feesUsd).toBeGreaterThan(0);
    expect(report.test.metrics.trades).toBe(report.test.metrics.wins + report.test.metrics.losses);
    expect(report.tuning?.length).toBeGreaterThan(1);

    // It refuses to claim an edge from a short sample.
    expect(['insufficient_sample', 'no_edge', 'candidate']).toContain(report.verdict);
    if (report.test.metrics.trades < 30) expect(report.verdict).toBe('insufficient_sample');
    expect(report.disclaimer).toContain('excludes order-book depth');

    // Persisted and retrievable.
    const stored = getBacktestRun(db, report.id);
    expect(stored?.id).toBe(report.id);
    expect(stored?.test.metrics.trades).toBe(report.test.metrics.trades);
    expect(listBacktestRuns(db)).toHaveLength(1);
    const perf = db.prepare(`SELECT COUNT(*) AS n FROM strategy_performance WHERE strategy_key = 'momentum'`).get() as {
      n: number;
    };
    expect(perf.n).toBe(1);
  });

  it('labels a tiny dataset as insufficient instead of selling an edge', () => {
    const db = makeDb();
    seedMarket(db, { tokens: 2, days: 0.5 });
    const report = runBacktest({ db, logger: quietLogger, strategyKey: 'momentum', tune: false });
    expect(report.tuning).toBeNull();
    expect(report.coverage.spanDays).toBeLessThan(7);
    expect(report.verdict).toBe('insufficient_sample');
    expect(report.headline.toLowerCase()).toContain('insufficient');
    expect(report.coverage.warnings.join(' ')).toContain('7 days');
  });

  it('rejects unknown strategies and empty datasets with typed errors', () => {
    const db = makeDb();
    expect(() => runBacktest({ db, logger: quietLogger, strategyKey: 'nope' })).toThrowError(/Unknown strategy/);
    try {
      runBacktest({ db, logger: quietLogger, strategyKey: 'nope' });
    } catch (err) {
      expect((err as { statusCode?: number }).statusCode).toBe(404);
    }

    const empty = makeDb();
    try {
      runBacktest({ db: empty, logger: quietLogger, strategyKey: 'momentum' });
      throw new Error('expected failure');
    } catch (err) {
      expect((err as { statusCode?: number }).statusCode).toBe(409);
    }
  });
});

describe('versioned strategies', () => {
  it('bumps the version on a parameter change and records the version row', () => {
    const db = makeDb();
    const before = listStrategies(db).find((s) => s.key === 'momentum')!;
    const after = updateStrategy(
      db,
      quietLogger,
      'momentum',
      { params: { takeProfitPct: 9999, stopLossPct: 3 }, note: 'tighter stop' },
      'test-owner',
    );
    expect(after.version).toBe(before.version + 1);
    expect(after.resolvedParams.takeProfitPct).toBe(1000);
    expect(after.resolvedParams.stopLossPct).toBeGreaterThanOrEqual(1);
    expect(after.versions[0]?.version).toBe(after.version);
    expect(after.versions[0]?.note).toBe('tighter stop');

    const toggled = updateStrategy(db, quietLogger, 'momentum', { enabled: false }, 'test-owner');
    expect(toggled.enabled).toBe(false);
    expect(toggled.version).toBe(after.version);
  });

  it('rejects unknown strategies', () => {
    const db = makeDb();
    try {
      updateStrategy(db, quietLogger, 'ghost', { enabled: true }, 'test');
      throw new Error('expected failure');
    } catch (err) {
      expect((err as { statusCode?: number }).statusCode).toBe(404);
    }
  });
});

describe('smart money flow', () => {
  it('reports aggregate flow only and states the missing wallet dimension', () => {
    const db = makeDb();
    seedMarket(db, { tokens: 3, days: 1 });
    const payload = smartMoneyFlow(db, {
      windowHours: 24,
      limit: 10,
      now: new Date('2026-11-01T23:59:00.000Z'),
    });
    expect(payload.caveat).toContain('No wallet identities');
    expect(payload.rows.length).toBeGreaterThan(0);
    const first = payload.rows[0]!;
    expect(first).toHaveProperty('buyPressurePct');
    expect(first).toHaveProperty('volumeAcceleration');
    expect(first).not.toHaveProperty('wallet');
    expect(first).not.toHaveProperty('holderAddress');
    for (let i = 1; i < payload.rows.length; i += 1) {
      expect(payload.rows[i - 1]!.score).toBeGreaterThanOrEqual(payload.rows[i]!.score);
    }
  });

  it('returns an empty list when no snapshots were collected', () => {
    const db = makeDb();
    const payload = smartMoneyFlow(db);
    expect(payload.rows).toEqual([]);
    expect(settingsOf(db).trading_mode).toBe('paper');
  });
});
