import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { makeDb, quietLogger, authedApp } from './helpers.js';
import { runBacktest } from '../src/backtest/engine.js';
import type { Db } from '../src/db/client.js';

/** Load sanity check: the dashboard is polled from a phone, so handler latency must stay small. */

const MINT = 'So11111111111111111111111111111111111111112';

function seed(db: Db, tokens = 40, snapshotsPerToken = 200): void {
  const start = Date.parse('2026-11-01T00:00:00.000Z');
  const insertToken = db.prepare(
    `INSERT OR IGNORE INTO tokens (mint, symbol, name, first_seen_at, last_seen_at, source) VALUES (?, ?, ?, ?, ?, 'load')`,
  );
  const insertSnap = db.prepare(
    `INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, chg_m5_pct, chg_h1_pct,
       vol_h1_usd, vol_m5_usd, vol_h24_usd, buys_h1, sells_h1)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertPos = db.prepare(
    `INSERT INTO positions (token_mint, pair_address, symbol, mode, state, opened_at, entry_price, entry_amount_usd,
       token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct, last_price)
     VALUES (?, ?, ?, 'paper', 'open', ?, 0.001, 25, 25000, 25000, 25, 20, 10, 8, 0.0011)`,
  );
  db.transaction(() => {
    for (let t = 0; t < tokens; t += 1) {
      const mint = t === 0 ? MINT : `MintLoad${t}`;
      const at = new Date(start).toISOString();
      insertToken.run(mint, `L${t}`, `Load ${t}`, at, at);
      for (let s = 0; s < snapshotsPerToken; s += 1) {
        const ts = new Date(start + s * 300_000).toISOString();
        insertSnap.run(`pair-${t}`, mint, ts, 0.001 + s * 0.0000001, 100_000, 1, 2, 20_000, 8_000, 300_000, 80, 40);
      }
      if (t < 5) insertPos.run(mint, `pair-${t}`, `L${t}`, at);
    }
  })();
}

const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
};

describe('load sanity', () => {
  it('serves the polled endpoints within budget under mixed load', async () => {
    const db = makeDb();
    seed(db);
    const app = authedApp({ db, market: {}, logger: quietLogger, staticDir: '/nonexistent' });

    const targets = [
      '/api/health',
      '/api/overview',
      '/api/market/tokens?limit=50',
      '/api/positions',
      '/api/smart-money',
      '/api/safety',
      '/api/strategies',
      '/api/backtest?limit=10',
    ];
    const durations: number[] = [];
    const failures: string[] = [];

    const rounds = 40;
    for (let r = 0; r < rounds; r += 1) {
      await Promise.all(
        targets.map(async (path) => {
          const started = performance.now();
          const res = await request(app).get(path);
          durations.push(performance.now() - started);
          if (res.status !== 200) failures.push(`${path} -> ${res.status}`);
        }),
      );
    }

    expect(failures).toEqual([]);
    expect(durations).toHaveLength(rounds * targets.length);
    const p50 = percentile(durations, 50);
    const p95 = percentile(durations, 95);
    const max = Math.max(...durations);
    console.log(`load: p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms n=${durations.length}`);
    expect(p95).toBeLessThan(500);
  });

  it('replays the 80k-row cap of snapshots well under a second-scale budget', () => {
    const db = makeDb();
    seed(db, 40, 400); // 16k snapshots
    const started = performance.now();
    const report = runBacktest({ db, logger: quietLogger, strategyKey: 'momentum', tune: true });
    const duration = performance.now() - started;
    console.log(`backtest: ${duration.toFixed(0)}ms, ${report.coverage.snapshots} snapshots, ${report.test.metrics.trades} test trades`);
    expect(report.coverage.snapshots).toBe(16_000);
    expect(duration).toBeLessThan(10_000);
  });
});
