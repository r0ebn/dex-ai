import { describe, expect, it } from 'vitest';
import { executePaperBuy, executePaperSell } from '../src/execution/paper.js';
import { rollupDaily, snapshotEquity } from '../src/portfolio/accounting.js';
import { managePositions } from '../src/positions/lifecycle.js';
import {
  PaperControlError,
  activeSession,
  listPaperSessions,
  paperRunState,
  paperStatePayload,
  startPaperSession,
  stopPaperTrading,
} from '../src/trading/paper-session.js';
import { MINT, PAIR, makeDb, settingsOf } from './helpers.js';

const stoppedDb = () => makeDb({ paper_trading_state: 'stopped' });

const buy = (db: ReturnType<typeof makeDb>, over: Record<string, unknown> = {}) =>
  executePaperBuy(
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
      ...over,
    },
  );

const sell = (db: ReturnType<typeof makeDb>, positionId: number, over: Record<string, unknown> = {}) =>
  executePaperSell(
    { db, settings: settingsOf(db), quote: null },
    {
      positionId,
      markPrice: 0.0012,
      reason: 'manual',
      idempotencyKey: `paper:sell:${positionId}`,
      skipQuote: true,
      ...over,
    },
  );

describe('paper run control', () => {
  it('starts a freshly migrated database stopped', () => {
    const db = stoppedDb();
    expect(paperRunState(db)).toBe('stopped');
    expect(activeSession(db)).toBeNull();
    expect(paperStatePayload(db).status).toBe('stopped');
    expect(listPaperSessions(db)).toEqual([]);
  });

  it('blocks new papers BUYs and SELLs while stopped and records the reason', async () => {
    const db = stoppedDb();
    const blocked = await buy(db);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('PAPER_TRADING_STOPPED');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    const [order] = db.prepare(`SELECT status, error, session_id FROM orders`).all() as {
      status: string;
      error: string;
      session_id: string | null;
    }[];
    expect(order.status).toBe('rejected');
    expect(order.error).toBe('PAPER_TRADING_STOPPED');
    expect(order.session_id).toBeNull();
  });

  it('refuses a second session while one is running', () => {
    const db = stoppedDb();
    const first = startPaperSession(db, { startingEquityUsd: 100 });
    expect(first.session.status).toBe('running');
    expect(() => startPaperSession(db, { startingEquityUsd: 100 })).toThrow(PaperControlError);
    expect(listPaperSessions(db)).toHaveLength(1);
  });

  it('resets the ledger to the session starting equity and tags new rows with the session', async () => {
    const db = stoppedDb();
    const { session } = startPaperSession(db, { startingEquityUsd: 100 });
    const ledger = paperStatePayload(db).ledger;
    expect(ledger.startingCapitalUsd).toBe(100);
    expect(ledger.cashUsd).toBe(100);
    expect(ledger.realizedPnlUsd).toBe(0);

    const filled = await buy(db);
    expect(filled.ok).toBe(true);
    const [pos] = db.prepare(`SELECT id, session_id FROM positions`).all() as { id: number; session_id: string }[];
    expect(pos.session_id).toBe(session.id);
    const [order] = db.prepare(`SELECT session_id FROM orders`).all() as { session_id: string }[];
    expect(order.session_id).toBe(session.id);
    const [trade] = db.prepare(`SELECT session_id FROM trades`).all() as { session_id: string }[];
    expect(trade.session_id).toBe(session.id);

    const sold = await sell(db, pos.id);
    expect(sold.ok).toBe(true);
  });

  it('stop is idempotent and writes exactly one audit row', () => {
    const db = stoppedDb();
    startPaperSession(db, { startingEquityUsd: 100 });
    const first = stopPaperTrading(db, { actor: 'test' });
    expect(first.alreadyStopped).toBe(false);
    const second = stopPaperTrading(db, { actor: 'test' });
    expect(second.alreadyStopped).toBe(true);
    const events = db.prepare(`SELECT action FROM paper_trading_events ORDER BY id`).all() as { action: string }[];
    expect(events.filter((e) => e.action === 'stopped')).toHaveLength(1);
    expect(paperRunState(db)).toBe('stopped');
  });

  it('carries open positions across sessions and settles their proceeds to the original ledger', async () => {
    const db = stoppedDb();
    const first = startPaperSession(db, { startingEquityUsd: 100 });
    await buy(db);
    const [pos] = db.prepare(`SELECT id, session_id FROM positions WHERE state = 'open'`).all() as
      { id: number; session_id: string }[];
    expect(pos.session_id).toBe(first.session.id);
    stopPaperTrading(db, {});
    const oldLedgerBefore = db.prepare(`SELECT cash_usd FROM paper_session_ledgers WHERE session_id = ?`)
      .get(first.session.id) as { cash_usd: number };
    const second = startPaperSession(db, { startingEquityUsd: 100 });
    expect(second.session.id).not.toBe(first.session.id);

    const carried = db.prepare(`SELECT state, session_id FROM positions WHERE id = ?`).get(pos.id) as
      { state: string; session_id: string };
    expect(carried).toEqual({ state: 'open', session_id: first.session.id });
    expect(paperStatePayload(db).ledger).toMatchObject({ startingCapitalUsd: 100, cashUsd: 100, openPositions: 0 });
    const secondBuy = await buy(db, { tokenMint: `${MINT}-session-2` });
    expect(secondBuy.ok).toBe(true);
    const newLedgerAfterBuy = db.prepare(`SELECT cash_usd FROM paper_session_ledgers WHERE session_id = ?`)
      .get(second.session.id) as { cash_usd: number };
    expect(newLedgerAfterBuy.cash_usd).toBeLessThan(100);

    const sold = await sell(db, pos.id);
    expect(sold.ok).toBe(true);
    const oldLedgerAfter = db.prepare(`SELECT cash_usd, realized_pnl_usd FROM paper_session_ledgers WHERE session_id = ?`)
      .get(first.session.id) as { cash_usd: number; realized_pnl_usd: number };
    const newLedgerAfter = db.prepare(`SELECT cash_usd FROM paper_session_ledgers WHERE session_id = ?`)
      .get(second.session.id) as { cash_usd: number };
    expect(oldLedgerAfter.cash_usd).toBeGreaterThan(oldLedgerBefore.cash_usd);
    expect(oldLedgerAfter.realized_pnl_usd).toBeCloseTo(sold.realizedPnlUsd ?? 0, 2);
    expect(newLedgerAfter.cash_usd).toBe(newLedgerAfterBuy.cash_usd);

    const sellRows = db.prepare(`SELECT o.session_id AS order_session, t.session_id AS trade_session
      FROM orders o JOIN trades t ON t.order_id = o.id WHERE o.position_id = ? AND o.side = 'sell'`)
      .all(pos.id) as { order_session: string; trade_session: string }[];
    expect(sellRows).toEqual([{ order_session: first.session.id, trade_session: first.session.id }]);
    const [previous] = listPaperSessions(db).filter((s) => s.id === first.session.id);
    expect(previous.open_positions).toBe(0);
    expect(previous.final_equity_usd).toBeGreaterThan(0);
  });

  it('freezes marks and automatic exits while stopped', async () => {
    const db = makeDb();
    await buy(db);
    const before = db.prepare(`SELECT id, last_price FROM positions WHERE state = 'open'`).get() as {
      id: number;
      last_price: number;
    };
    stopPaperTrading(db, {});
    const result = await managePositions({
      db,
      settings: { ...settingsOf(db), take_profit_pct: 0.01, stop_loss_pct: 0.01 },
      marks: new Map([
        [MINT, { priceUsd: 1, liquidityUsd: 100_000, chgM5Pct: 0, chgH1Pct: 0, capturedAt: new Date().toISOString() }],
      ]),
    });
    expect(result.exits).toHaveLength(0);
    expect(result.checked).toBe(0);
    const after = db.prepare(`SELECT last_price FROM positions WHERE id = ?`).get(before.id) as { last_price: number };
    expect(after.last_price).toBe(before.last_price);
  });

  it('does not create legacy global accounting rows when stopped and no portfolio row exists', () => {
    const db = stoppedDb();
    db.prepare(`DELETE FROM portfolio WHERE mode = 'paper'`).run();

    snapshotEquity(db, new Date());
    rollupDaily(db, new Date());

    expect(db.prepare(`SELECT COUNT(*) AS n FROM portfolio WHERE mode = 'paper'`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM equity_snapshots WHERE mode = 'paper'`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM daily_performance WHERE mode = 'paper'`).get()).toEqual({ n: 0 });
  });

  it('rejects a BUY if its captured session stops while the quote is in flight', async () => {
    const db = stoppedDb();
    const first = startPaperSession(db, { startingEquityUsd: 100 });
    const quote = {
      async quote() {
        stopPaperTrading(db, { actor: 'test' });
        return null;
      },
      lastError: () => null,
    };

    const result = await executePaperBuy(
      { db, settings: settingsOf(db), quote },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 1,
        desiredUsd: 25,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
        skipQuote: false,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('PAPER_TRADING_STOPPED');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT cash_usd FROM paper_session_ledgers WHERE session_id = ?`).get(first.session.id))
      .toEqual({ cash_usd: 100 });
  });

  it('records a session audit trail and exposes it in the state payload', () => {
    const db = stoppedDb();
    startPaperSession(db, { startingEquityUsd: 100, note: 'first run' });
    const payload = paperStatePayload(db);
    expect(payload.status).toBe('running');
    expect(payload.session?.id).toBe(listPaperSessions(db)[0].id);
    const actions = db.prepare(`SELECT action FROM paper_trading_events ORDER BY id`).all() as { action: string }[];
    expect(actions.map((a) => a.action)).toEqual(['session_started', 'started']);
  });
});
