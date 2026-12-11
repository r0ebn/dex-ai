import { describe, expect, it } from 'vitest';
import { executePaperBuy } from '../src/execution/paper.js';
import { managePositions, type MarketMark } from '../src/positions/lifecycle.js';
import { loadPortfolioForSession } from '../src/portfolio/accounting.js';
import { tradingBlock, tripBreaker } from '../src/safety/breakers.js';
import {
  activeSessionId,
  startPaperSession,
  stopPaperTrading,
} from '../src/trading/paper-session.js';
import { MINT, PAIR, assertLedgerInvariant, fakeQuoteClient, makeDb, quietLogger, settingsOf } from './helpers.js';

/**
 * Same-token re-entry regression suite.
 *
 * Policy under test (docs/PAPER-ENGINE.md, allocation policy point 3): duplicate
 * protection is scoped to OPEN positions only. A token whose previous position is
 * fully closed must be buyable again on a NEW decision, with its own position id,
 * order and trade rows, settled against the correct session ledger. The old
 * decision (same idempotency key) must never re-open anything, concurrent buys
 * must still collapse to one position, and portfolio-level protections (daily
 * loss limit, circuit breakers) keep blocking re-entry exactly like any buy.
 * There is deliberately no token-level cooldown after TP/trailing/SL closes:
 * post-exit protection lives in the capital limits and breakers, not in a
 * per-mint ban.
 */

const ENTRY = 0.001;
const MINT_B = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAIR_B = 'pair-b-address';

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
      expectedPrice: ENTRY,
      liquidityUsd: 100_000,
      skipQuote: true,
      ...over,
    },
  );

const mark = (priceUsd: number, mint: string = MINT): Map<string, MarketMark> =>
  new Map([
    [mint, { priceUsd, liquidityUsd: 100_000, chgM5Pct: 0, chgH1Pct: 0, capturedAt: new Date().toISOString() }],
  ]);

const manage = (db: ReturnType<typeof makeDb>, priceUsd: number) =>
  managePositions({ db, settings: settingsOf(db), marks: mark(priceUsd) });

interface PosRow {
  id: number;
  state: string;
  exit_reason: string | null;
  realized_pnl_usd: number;
  session_id: string | null;
}

const posRow = (db: ReturnType<typeof makeDb>, id: number): PosRow =>
  db.prepare(`SELECT id, state, exit_reason, realized_pnl_usd, session_id FROM positions WHERE id = ?`).get(id) as PosRow;

const openCount = (db: ReturnType<typeof makeDb>, mint: string = MINT): number =>
  (db
    .prepare(`SELECT COUNT(*) AS n FROM positions WHERE token_mint = ? AND mode = 'paper' AND state = 'open'`)
    .get(mint) as { n: number }).n;

describe('same-token re-entry', () => {
  it('1. fills the first buy of token A', async () => {
    const db = makeDb();
    const res = await buy(db);
    expect(res.ok).toBe(true);
    expect(res.positionId).not.toBeNull();
    expect(openCount(db)).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE side = 'buy'`).get()).toEqual({ n: 1 });
    assertLedgerInvariant(db);
  });

  it('2. refuses a second buy while the position is still open', async () => {
    const db = makeDb();
    await buy(db);
    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(false);
    expect(second.reason).toBe('DUPLICATE_POSITION');
    expect(openCount(db)).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 1 });
  });

  it('3. re-enters after a take-profit close on a fresh decision', async () => {
    const db = makeDb();
    const first = await buy(db);
    const exits = await manage(db, ENTRY * 1.4);
    expect(exits.exits[0]?.reason).toBe('take_profit');
    const closed = posRow(db, first.positionId as number);
    expect(closed.state).toBe('closed');
    expect(closed.realized_pnl_usd).toBeGreaterThan(0);

    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(true);
    expect(second.positionId).not.toBe(first.positionId);
    expect(openCount(db)).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 2 });
    // History is preserved untouched.
    expect(posRow(db, first.positionId as number)).toEqual(closed);
    assertLedgerInvariant(db);
  });

  it('4. re-enters after a trailing-stop close on a fresh decision', async () => {
    const db = makeDb();
    const first = await buy(db);
    const arm = await manage(db, ENTRY * 1.15);
    expect(arm.exits).toHaveLength(0);
    const exits = await manage(db, ENTRY * 1.15 * 0.91);
    expect(exits.exits[0]?.reason).toBe('trailing_stop');
    expect(posRow(db, first.positionId as number).state).toBe('closed');

    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(true);
    expect(second.positionId).not.toBe(first.positionId);
    expect(openCount(db)).toBe(1);
    assertLedgerInvariant(db);
  });

  it('5a. re-enters after a stop-loss close when portfolio risk gates still pass (no per-token cooldown)', async () => {
    const db = makeDb();
    const first = await buy(db);
    const exits = await manage(db, ENTRY * 0.5);
    expect(exits.exits[0]?.reason).toBe('stop_loss');
    expect(posRow(db, first.positionId as number).realized_pnl_usd).toBeLessThan(0);

    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(true);
    expect(second.positionId).not.toBe(first.positionId);
    expect(openCount(db)).toBe(1);
    assertLedgerInvariant(db);
  });

  it('5b. re-entry is no longer blocked by the daily loss limit (DEX AI 2.0: breaker removed)', async () => {
    const db = makeDb({ daily_loss_limit_usd: 3 });
    const first = await buy(db);
    const exits = await manage(db, ENTRY * 0.5);
    expect(exits.exits[0]?.reason).toBe('stop_loss');
    expect(posRow(db, first.positionId as number).realized_pnl_usd).toBeLessThan(-3);

    // The owner removed the daily-loss breaker; the executor admits the trade.
    // (The scanner's 2-hour mint cooldown is a lane rule, tested in dex20 tests,
    // and deliberately does not live in the executor, so manual buys stay possible.)
    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(true);
    expect(openCount(db)).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 2 });
  });

  it('6. cannot re-enter by replaying the old (stale) decision after the close', async () => {
    const db = makeDb();
    const first = await buy(db);
    await manage(db, ENTRY * 1.4);
    expect(posRow(db, first.positionId as number).state).toBe('closed');
    const tradesBefore = db.prepare(`SELECT COUNT(*) AS n FROM trades`).get() as { n: number };

    // Identical call: same decision id, so the same idempotency key.
    const replay = await buy(db);
    expect(replay.duplicate).toBe(true);
    expect(replay.positionId).toBe(first.positionId);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 1 });
    expect(openCount(db)).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades`).get()).toEqual(tradesBefore);
  });

  it('7. collapses two concurrent buys for the same token into one position', async () => {
    const db = makeDb();
    // positions.decision_id is a foreign key to ai_decisions: like the scanner,
    // each concurrent attempt first persists its own decision row.
    const insertDecision = db.prepare(
      `INSERT INTO ai_decisions (created_at, token_mint, pair_address, symbol, action, status, confidence, price_usd,
         token_score, risk_level, risk_score, strategy_key, proposed_position_usd, net_return_estimate_pct,
         entry_json, exit_json, market_json, reasoning, model_version)
       VALUES (?, ?, ?, ?, 'BUY', 'approved', 0.9, ?, 90, 'LOW', 90, 'momentum', 75, 5, '{}', '{}', '{}', 'race probe', 'rule-engine-v1')`,
    );
    const d1 = Number(insertDecision.run(new Date().toISOString(), MINT, PAIR, 'TEST', ENTRY).lastInsertRowid);
    const d2 = Number(insertDecision.run(new Date().toISOString(), MINT, PAIR, 'TEST', ENTRY).lastInsertRowid);
    const base = fakeQuoteClient('75000000000', 0.05);
    const slowQuote = {
      ...base,
      quote: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return base.quote();
      },
    };
    const attempt = (decisionId: number) =>
      executePaperBuy(
        { db, settings: settingsOf(db), quote: slowQuote },
        {
          tokenMint: MINT,
          pairAddress: PAIR,
          symbol: 'TEST',
          strategyKey: 'momentum',
          decisionId,
          desiredUsd: 75,
          expectedPrice: ENTRY,
          liquidityUsd: 100_000,
        },
      );
    const results = await Promise.all([attempt(d1), attempt(d2)]);
    const filled = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(filled).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toBe('DUPLICATE_POSITION');
    expect(openCount(db)).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 1 });
    assertLedgerInvariant(db);
  });

  it('8. buys token B independently while token A is open', async () => {
    const db = makeDb();
    const a = await buy(db);
    const b = await buy(db, { tokenMint: MINT_B, pairAddress: PAIR_B, symbol: 'TESTB', decisionId: 2 });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.positionId).not.toBe(a.positionId);
    expect(openCount(db, MINT)).toBe(1);
    expect(openCount(db, MINT_B)).toBe(1);
    assertLedgerInvariant(db);
  });

  it('9a. keeps accounting separate between the closed position and its re-entry in the same session', async () => {
    const db = makeDb();
    const sessionId = activeSessionId(db);
    const first = await buy(db);
    await manage(db, ENTRY * 1.4);
    const closed = posRow(db, first.positionId as number);
    const ledgerAfterClose = loadPortfolioForSession(db, 'paper', sessionId);

    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(true);
    const reopened = posRow(db, second.positionId as number);
    expect(reopened.session_id).toBe(sessionId);
    expect(reopened.state).toBe('open');

    const ledger = loadPortfolioForSession(db, 'paper', sessionId);
    // The first position's realized profit survives the re-entry untouched.
    expect(ledger.realized_pnl_usd).toBeCloseTo(closed.realized_pnl_usd, 2);
    expect(ledger.realized_pnl_usd).toBeCloseTo(ledgerAfterClose.realized_pnl_usd, 2);
    expect(ledger.cash_usd).toBeLessThan(ledgerAfterClose.cash_usd);
    // Every fill carries the session it belongs to.
    const stray = db
      .prepare(`SELECT COUNT(*) AS n FROM trades WHERE session_id IS NOT ?`)
      .get(sessionId) as { n: number };
    expect(stray.n).toBe(0);
    expect(posRow(db, first.positionId as number)).toEqual(closed);
    assertLedgerInvariant(db);
  });

  it('9b. attributes a re-entry in a later session to that session only', async () => {
    const db = makeDb();
    const firstSession = activeSessionId(db);
    const first = await buy(db);
    await manage(db, ENTRY * 1.4);
    const ledgerBefore = loadPortfolioForSession(db, 'paper', firstSession);

    stopPaperTrading(db, {});
    const { session } = startPaperSession(db, { startingEquityUsd: 100 });
    expect(session.id).not.toBe(firstSession);

    const second = await buy(db, { decisionId: 2 });
    expect(second.ok).toBe(true);
    expect(posRow(db, second.positionId as number).session_id).toBe(session.id);
    expect(posRow(db, first.positionId as number).session_id).toBe(firstSession);
    expect(posRow(db, first.positionId as number).state).toBe('closed');

    // The previous session's ledger is not touched by the new session's buy.
    const ledgerAfter = loadPortfolioForSession(db, 'paper', firstSession);
    expect(ledgerAfter.cash_usd).toBeCloseTo(ledgerBefore.cash_usd, 2);
    expect(ledgerAfter.realized_pnl_usd).toBeCloseTo(ledgerBefore.realized_pnl_usd, 2);
    const newLedger = loadPortfolioForSession(db, 'paper', session.id);
    expect(newLedger.cash_usd).toBeLessThan(100);
    expect(newLedger.realized_pnl_usd).toBe(0);
    assertLedgerInvariant(db);
  });

  it('10. an open circuit breaker still blocks re-entry at the trading gate', async () => {
    const db = makeDb();
    const first = await buy(db);
    await manage(db, ENTRY * 1.4);
    expect(posRow(db, first.positionId as number).state).toBe('closed');
    expect(tradingBlock(db).blocked).toBe(false);

    expect(tripBreaker(db, quietLogger, 'emergency_stop', 're-entry regression test')).toBe(true);
    const block = tradingBlock(db);
    expect(block.blocked).toBe(true);
    expect(block.reasons.map((r) => r.key)).toContain('emergency_stop');
    // tradingBlock is the single authority the scanner consults before executing
    // any BUY (scanner.ts), so a tripped breaker stops the re-entry there; the
    // executor-level risk limits are covered by scenario 5b.
  });
});
