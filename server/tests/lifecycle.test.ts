import { describe, expect, it } from 'vitest';
import {
  evaluateExit,
  evaluateMarkExit,
  managePositions,
  trailingStopPrice,
  type MarketMark,
} from '../src/positions/lifecycle.js';
import { executePaperBuy } from '../src/execution/paper.js';
import { equityState, loadPortfolio } from '../src/portfolio/accounting.js';
import type { PositionRow } from '../src/positions/types.js';
import { MINT, PAIR, assertLedgerInvariant, insertSnapshot, makeDb, settingsOf } from './helpers.js';

const ENTRY = 0.001;

function position(over: Partial<PositionRow> = {}): PositionRow {
  return {
    id: 1,
    token_mint: MINT,
    pair_address: PAIR,
    symbol: 'TEST',
    strategy_key: 'momentum',
    mode: 'paper',
    state: 'open',
    opened_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    closed_at: null,
    entry_price: ENTRY,
    entry_amount_usd: 75,
    token_amount: 75_000,
    qty_remaining: 75_000,
    cost_basis_usd: 75.21,
    take_profit_pct: 20,
    stop_loss_pct: 10,
    trailing_stop_pct: 8,
    high_water_price: ENTRY,
    stop_price: ENTRY * 0.9,
    last_price: ENTRY,
    last_checked_at: null,
    realized_pnl_usd: 0,
    fees_usd: 0.21,
    exit_reason: null,
    decision_id: 1,
    notes: null,
    entry_liquidity_usd: 100_000,
    last_liquidity_usd: 100_000,
    entry_fee_usd: 0.21,
    quote_source: null,
    ...over,
  };
}

const settings = settingsOf(makeDb());
const exitCfg = {
  take_profit_pct: 20,
  stop_loss_pct: 10,
  trailing_stop_pct: 8,
  max_position_age_minutes: 240,
  liquidity_drop_exit_pct: 40,
  momentum_reversal_pct: -8,
};

describe('exit rules', () => {
  it('does nothing while price sits inside the band', () => {
    expect(evaluateExit(position(), ENTRY * 1.03, exitCfg)).toBeNull();
  });

  it('fires the stop loss at exactly the stop price', () => {
    const d = evaluateExit(position(), ENTRY * 0.9, exitCfg);
    expect(d?.reason).toBe('stop_loss');
    expect(d?.pnlPct).toBeCloseTo(-10, 2);
  });

  it('fires take profit at the target and not a cent before', () => {
    expect(evaluateExit(position(), ENTRY * 1.199, exitCfg)).toBeNull();
    expect(evaluateExit(position(), ENTRY * 1.2, exitCfg)?.reason).toBe('take_profit');
  });

  it('trails the high-water mark once armed', () => {
    const pos = position({ high_water_price: ENTRY * 1.3 });
    // 8% below 0.0013 is 0.001196; 0.001183 is under the trail and above the hard stop
    expect(evaluateExit(pos, ENTRY * 1.3 * 0.91, exitCfg)?.reason).toBe('trailing_stop');
    // a fresh position at the same price has no trailing stop yet
    expect(evaluateExit(position(), ENTRY * 1.21, exitCfg)?.reason).toBe('take_profit');
    expect(trailingStopPrice(ENTRY, ENTRY * 1.3, 10, 8)).toBeCloseTo(ENTRY * 1.3 * 0.92, 12);
  });

  it('exits on a liquidity collapse against entry', () => {
    const pos = position({ last_liquidity_usd: 40_000 });
    expect(evaluateExit(pos, ENTRY * 1.02, exitCfg)?.reason).toBe('liquidity_exit');
    expect(evaluateExit(position({ last_liquidity_usd: 80_000 }), ENTRY * 1.02, exitCfg)).toBeNull();
  });

  it('exits a stale position on the time limit', () => {
    const pos = position({ opened_at: new Date(Date.now() - 300 * 60_000).toISOString() });
    expect(evaluateExit(pos, ENTRY * 1.01, exitCfg)?.reason).toBe('time_exit');
  });

  it('exits on momentum reversal once the position has had time to work', () => {
    const mark: MarketMark = {
      priceUsd: ENTRY * 0.98,
      liquidityUsd: 100_000,
      chgM5Pct: -4,
      chgH1Pct: -12,
      capturedAt: new Date().toISOString(),
    };
    const old = position({ opened_at: new Date(Date.now() - 20 * 60_000).toISOString() });
    expect(evaluateMarkExit(old, mark, exitCfg)?.reason).toBe('momentum_reversal');
    // same signal two minutes after entry is entry noise, not an exit
    expect(evaluateMarkExit(position({ opened_at: new Date(Date.now() - 2 * 60_000).toISOString() }), mark, exitCfg)).toBeNull();
    // mild drift is not a reversal
    expect(
      evaluateMarkExit(old, { ...mark, chgH1Pct: -3, chgM5Pct: -1 }, exitCfg),
    ).toBeNull();
  });

  it('never fires the stop after take-profit target on the same mark', () => {
    const d = evaluateExit(position(), ENTRY * 1.5, exitCfg);
    expect(d?.reason).toBe('take_profit');
  });
});

describe('position management', () => {
  async function openPosition(db: ReturnType<typeof makeDb>) {
    const res = await executePaperBuy(
      { db, settings: settingsOf(db) },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 11,
        desiredUsd: 75,
        expectedPrice: ENTRY,
        liquidityUsd: 100_000,
        skipQuote: true,
      },
    );
    expect(res.ok).toBe(true);
    return res.positionId as number;
  }

  it('closes a position on a stop-loss mark and updates the books', async () => {
    const db = makeDb();
    const positionId = await openPosition(db);
    insertSnapshot(db, { price: ENTRY * 0.5, liquidity: 100_000 });

    const result = await managePositions({ db, settings: settingsOf(db) });
    expect(result.checked).toBe(1);
    expect(result.exits).toHaveLength(1);
    expect(result.exits[0]?.reason).toBe('stop_loss');

    const pos = db.prepare(`SELECT * FROM positions WHERE id = ?`).get(positionId) as {
      state: string;
      realized_pnl_usd: number;
      exit_reason: string;
    };
    expect(pos.state).toBe('closed');
    expect(pos.exit_reason).toBe('stop_loss');
    expect(pos.realized_pnl_usd).toBeLessThan(0);

    const p = loadPortfolio(db);
    expect(p.realized_pnl_usd).toBeCloseTo(pos.realized_pnl_usd, 2);
    assertLedgerInvariant(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM equity_snapshots`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM paper_session_daily_performance`).get()).toEqual({ n: 1 });
  });

  it('closes on take profit when the mark runs above target', async () => {
    const db = makeDb();
    const positionId = await openPosition(db);
    insertSnapshot(db, { price: ENTRY * 1.4, liquidity: 100_000 });
    const result = await managePositions({ db, settings: settingsOf(db) });
    expect(result.exits[0]?.reason).toBe('take_profit');
    const pos = db.prepare(`SELECT realized_pnl_usd FROM positions WHERE id = ?`).get(positionId) as {
      realized_pnl_usd: number;
    };
    expect(pos.realized_pnl_usd).toBeGreaterThan(0);
    assertLedgerInvariant(db);
  });

  it('trails the stop up as the price makes new highs without exiting', async () => {
    const db = makeDb();
    await openPosition(db);
    insertSnapshot(db, { price: ENTRY * 1.15, liquidity: 100_000 });
    const result = await managePositions({ db, settings: settingsOf(db) });
    expect(result.exits).toHaveLength(0);
    const pos = db.prepare(`SELECT high_water_price, stop_price FROM positions`).get() as {
      high_water_price: number;
      stop_price: number;
    };
    expect(pos.high_water_price).toBeCloseTo(ENTRY * 1.15, 12);
    // 8% trail is below the +15% high but above the -10% hard stop? 1.15*0.92 = 1.058
    expect(pos.stop_price).toBeCloseTo(ENTRY * 1.15 * 0.92, 12);
  });

  it('still protects capital while paused', async () => {
    const db = makeDb();
    await openPosition(db);
    db.prepare(`UPDATE settings SET value = ? WHERE key = 'system_paused'`).run('true');
    insertSnapshot(db, { price: ENTRY * 0.4, liquidity: 100_000 });
    const result = await managePositions({ db, settings: settingsOf(db) });
    expect(result.exits).toHaveLength(1);
    expect(equityState(db).openPositions).toBe(0);
  });

  it('does not exit when no market data has arrived yet', async () => {
    const db = makeDb();
    await openPosition(db);
    const result = await managePositions({ db, settings: settingsOf(db) });
    expect(result.exits).toHaveLength(0);
    expect(equityState(db).openPositions).toBe(1);
  });
});
