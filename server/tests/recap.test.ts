import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDailyRecap, markRecapSent, recapDue } from '../src/notifications/recap.js';
import { calendarDay } from '../src/lib/timezone.js';
import { makeDb } from './helpers.js';

/**
 * Daily recap regression suite: with Asia/Makassar configured explicitly, the
 * recap must cover exactly that calendar day — a trade closed yesterday must
 * never leak in — name the best and worst trades with their exit reasons, and
 * be due at most once per day from 21:00 onwards, guarded by job_state so a
 * restart cannot send it twice.
 */
const previousTimeZone = process.env.DEX_AI_TIME_ZONE;
beforeAll(() => { process.env.DEX_AI_TIME_ZONE = 'Asia/Makassar'; });
afterAll(() => {
  if (previousTimeZone === undefined) delete process.env.DEX_AI_TIME_ZONE;
  else process.env.DEX_AI_TIME_ZONE = previousTimeZone;
});

const INSERT_POSITION = `INSERT INTO positions
  (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at, entry_price, entry_amount_usd,
   token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct,
   high_water_price, stop_price, last_price, last_checked_at, fees_usd, decision_id, entry_liquidity_usd,
   last_liquidity_usd, entry_fee_usd, quote_source, session_id,
   closed_at, exit_reason, realized_pnl_usd)
 VALUES (?, ?, ?, 'momentum', 'paper', ?, ?, ?, 10, ?, ?, 10, 20, 10, 8, ?, ?, ?, ?, ?, 1, 50000, 50000, 0.04, 'jupiter', ?, ?, ?, ?)`;

const SESSION_ID = 'ps_test_recap';

function seed() {
  const db = makeDb();
  // The shared test seed already carries a running session (status has a one-running
  // unique index); retire it so this suite's own session is the latest one.
  db.prepare(`UPDATE paper_sessions SET status = 'stopped' WHERE status = 'running'`).run();
  // The shared seed stamps its session with the current time; push it before the
  // fixture date so the fixture stays the latest session on any run date.
  db.prepare(`UPDATE paper_sessions SET started_at = '2026-12-01T00:00:00.000Z'`).run();
  db.prepare(
    `INSERT INTO paper_sessions (id, status, started_at, starting_equity_usd, strategy_config_json)
     VALUES (?, 'running', '2026-12-04T13:00:00.000Z', 100, '[]')`,
  ).run(SESSION_ID);
  db.prepare(
    `INSERT INTO paper_session_ledgers (session_id, starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at)
     VALUES (?, 100, 101.47, 0, 1.89, 0.14, 101.47, '2026-12-04T13:00:00.000Z')`,
  ).run(SESSION_ID);
  const session = { id: SESSION_ID };
  const insert = db.prepare(INSERT_POSITION);
  // Closed today (Asia/Makassar 4 Dec): a take-profit win and a stop-loss loss.
  insert.run(
    'mint-jord', 'pair-jord', 'JORD', 'closed', '2026-12-04T02:12:19.000Z', 0.00032083, 28395, 28395, 0.00032083,
    0.00028875, 0.00043275, '2026-12-04T02:23:55.000Z', 0.09, session.id,
    '2026-12-04T02:23:55.000Z', 'take_profit', 3.09,
  );
  insert.run(
    'mint-xyz', 'pair-xyz', 'XYZ', 'closed', '2026-12-04T04:00:00.000Z', 0.002, 5000, 5000, 0.002, 0.0018, 0.0018,
    '2026-12-04T05:00:00.000Z', 0.05, session.id,
    '2026-12-04T05:00:00.000Z', 'stop_loss', -1.2,
  );
  // Closed yesterday (Asia/Makassar 3 Dec): a big win that must NOT leak into today's recap.
  insert.run(
    'mint-old', 'pair-old', 'OLD', 'closed', '2026-12-03T02:00:00.000Z', 0.001, 10000, 10000, 0.001, 0.0009, 0.002,
    '2026-12-03T10:00:00.000Z', 0.05, session.id,
    '2026-12-03T10:00:00.000Z', 'take_profit', 99,
  );
  // Still open: entry 0.001, last 0.0011, 10,000 tokens remaining -> +$1.00 unrealized.
  insert.run(
    'mint-open', 'pair-open', 'OPEN', 'open', '2026-12-04T06:00:00.000Z', 0.001, 10000, 10000, 0.001, 0.0009,
    0.0011, '2026-12-04T13:00:00.000Z', 0.04, session.id,
    null, null, 0,
  );
  return { db, sessionId: session.id as string };
}

describe('daily recap', () => {
  it('computes the configured calendar day as UTC bounds', () => {
    const day = calendarDay(new Date('2026-12-04T13:30:00.000Z')); // 21:30 Asia/Makassar, 4 Dec
    expect(day.dayKey).toBe('2026-12-04');
    expect(day.startIso).toBe('2026-12-03T16:00:00.000Z');
    expect(day.endIso).toBe('2026-12-04T16:00:00.000Z');
    expect(day.hour).toBe(21);
  });

  it('summarizes exactly today: counts, best/worst with reasons, open book, session', () => {
    const { db, sessionId } = seed();
    const text = buildDailyRecap(db, new Date('2026-12-04T13:30:00.000Z'));
    expect(text).toContain('Daily recap — 2026-12-04 (Asia/Makassar)');
    expect(text).toContain('Closed 2 position(s): 1 win / 1 loss · realized +$1.89');
    expect(text).toContain('Best: JORD +$3.09 (take profit)');
    expect(text).toContain('Worst: XYZ -$1.20 (stop loss)');
    expect(text).toContain('Open now: 1 position(s) · unrealized +$1.00');
    expect(text).toContain(`Session ${sessionId}: running`);
    expect(text).toContain('cash $101.47 · session realized +$1.89');
    expect(text).not.toContain('OLD');
    expect(text).not.toContain('99');
  });

  it('is due only from 21:00 local time and only once per day', () => {
    const { db } = seed();
    expect(recapDue(db, new Date('2026-12-04T12:30:00.000Z'))).toBe(false); // 20:30 Asia/Makassar
    expect(recapDue(db, new Date('2026-12-04T13:30:00.000Z'))).toBe(true); // 21:30 Asia/Makassar
    markRecapSent(db, new Date('2026-12-04T13:30:00.000Z'));
    expect(recapDue(db, new Date('2026-12-04T14:30:00.000Z'))).toBe(false); // same day, already sent
    expect(recapDue(db, new Date('2026-12-05T13:30:00.000Z'))).toBe(true); // next day
  });
});
