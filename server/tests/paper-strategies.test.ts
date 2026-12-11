import { describe, expect, it } from 'vitest';
import { executePaperBuy, executePaperSell } from '../src/execution/paper.js';
import {
  listPaperSessions,
  paperSessionSummary,
  paperStatePayload,
  startPaperSession,
  stopPaperTrading,
} from '../src/trading/paper-session.js';
import { PaperStrategySelectionError, paperStrategyOptions } from '../src/strategies/paper-compat.js';
import { activeStrategyKeys, strategyAllocation, strategyAttribution } from '../src/trading/session-strategies.js';
import { MINT, PAIR, makeDb, settingsOf } from './helpers.js';

const freshDb = () => makeDb({ paper_trading_state: 'stopped' });

const MINT2 = 'So22222222222222222222222222222222222222222';
const PAIR2 = 'pair-test-2';

const buy = (
  db: ReturnType<typeof makeDb>,
  over: Record<string, unknown> = {},
) =>
  executePaperBuy(
    { db, settings: settingsOf(db), quote: null },
    {
      tokenMint: MINT,
      pairAddress: PAIR,
      symbol: 'TEST',
      strategyKey: 'momentum',
      decisionId: 1,
      desiredUsd: 10,
      expectedPrice: 0.001,
      liquidityUsd: 100_000,
      skipQuote: true,
      ...over,
    },
  );

const sell = (db: ReturnType<typeof makeDb>, positionId: number, markPrice = 0.0012) =>
  executePaperSell(
    { db, settings: settingsOf(db), quote: null },
    {
      positionId,
      markPrice,
      reason: 'manual',
      idempotencyKey: `paper:sell:${positionId}`,
      skipQuote: true,
    },
  );

const configOf = (db: ReturnType<typeof makeDb>) =>
  db.prepare(`SELECT strategy_config_json FROM paper_sessions ORDER BY started_at DESC LIMIT 1`).get() as {
    strategy_config_json: string | null;
  };

describe('paper strategy catalog', () => {
  it('marks only strategies with a live signal path as paper-ready', () => {
    const db = freshDb();
    const options = paperStrategyOptions(db);
    const byKey = new Map(options.map((o) => [o.key, o]));
    expect(byKey.get('momentum')?.selectable).toBe(true);
    expect(byKey.get('momentum')?.version).toBe(1);
    expect(byKey.get('new_token')?.selectable).toBe(true);
    expect(byKey.get('smart_money')?.selectable).toBe(false);
    expect(byKey.get('smart_money')?.paperCompatibility).toBe('requires_implementation');
    // Every card carries the audit fields the selection UI renders.
    for (const option of options) {
      expect(option.summary.length).toBeGreaterThan(10);
      expect(option.logic.length).toBeGreaterThan(10);
      expect(option.requiredData.length).toBeGreaterThan(0);
      expect(option.riskProfile.length).toBeGreaterThan(10);
      expect(option.compatibilityNote.length).toBeGreaterThan(10);
    }
  });
});

describe('strategy selection guard', () => {
  it('refuses a session with zero selected strategies and writes nothing', () => {
    const db = freshDb();
    expect(() => startPaperSession(db, { startingEquityUsd: 100, strategyKeys: [] })).toThrow(PaperStrategySelectionError);
    expect(listPaperSessions(db)).toHaveLength(0);
    expect(paperStatePayload(db).status).toBe('stopped');
  });

  it('refuses a paper-incompatible strategy and an unknown key', () => {
    const db = freshDb();
    try {
      startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['smart_money'] });
      expect.unreachable('smart_money must not be selectable');
    } catch (err) {
      expect(err).toBeInstanceOf(PaperStrategySelectionError);
      expect((err as PaperStrategySelectionError).code).toBe('strategy_not_paper_compatible');
      expect((err as Error).message).toMatch(/needs tracked wallets|traded wallets|tracked wallets/);
    }
    expect(() => startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['nope'] })).toThrow(PaperStrategySelectionError);
    expect(listPaperSessions(db)).toHaveLength(0);
  });

  it('records the selected strategies and versions as an immutable snapshot', () => {
    const db = freshDb();
    const { session } = startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum'] });
    const config = paperStatePayload(db).strategies;
    expect(config.selectionRecorded).toBe(true);
    expect(config.config).toEqual([{ key: 'momentum', name: 'Momentum Trading', version: 1 }]);
    expect(activeStrategyKeys(db)).toEqual(new Set(['momentum']));
    expect(config.allocation?.policy).toBe('equal-share');
    expect(config.allocation?.deployableUsd).toBe(75);
    expect(config.allocation?.perStrategyUsd).toBe(75);
    expect(paperSessionSummary(listPaperSessions(db).find((s) => s.id === session.id)!).strategies).toEqual(config.config);
    // The snapshot is written once; later settings changes never rewrite it.
    expect(JSON.parse(configOf(db).strategy_config_json!)).toEqual([{ key: 'momentum', name: 'Momentum Trading', version: 1 }]);
  });

  it('executes the selected strategy and refuses an unselected one with no fill', async () => {
    const db = freshDb();
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum'] });

    const blocked = await buy(db, { strategyKey: 'new_token' });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('STRATEGY_NOT_SELECTED');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades`).get()).toEqual({ n: 0 });
    const [order] = db.prepare(`SELECT status, error, session_id, strategy_key FROM orders ORDER BY id DESC LIMIT 1`).all() as {
      status: string;
      error: string;
      session_id: string;
      strategy_key: string;
    }[];
    expect(order.status).toBe('blocked');
    expect(order.error).toBe('STRATEGY_NOT_SELECTED');
    expect(order.strategy_key).toBe('new_token');
    expect(order.session_id).not.toBeNull();

    const filled = await buy(db, { strategyKey: 'momentum' });
    expect(filled.ok).toBe(true);
    const pos = db.prepare(`SELECT strategy_key, session_id FROM positions`).get() as {
      strategy_key: string;
      session_id: string;
    };
    expect(pos.strategy_key).toBe('momentum');
    const order2 = db.prepare(`SELECT strategy_key FROM orders WHERE status = 'filled'`).get() as { strategy_key: string };
    expect(order2.strategy_key).toBe('momentum');
    const trade = db.prepare(`SELECT strategy_key, session_id FROM trades`).get() as { strategy_key: string; session_id: string };
    expect(trade.strategy_key).toBe('momentum');
    expect(trade.session_id).toBe(pos.session_id);
  });

  it('keeps the previous behaviour for a legacy session that recorded no selection', async () => {
    const db = freshDb();
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum'] });
    // Simulates a session created before migration 011.
    db.prepare(`UPDATE paper_sessions SET strategy_config_json = NULL`).run();
    expect(activeStrategyKeys(db)).toBeNull();
    const filled = await buy(db, { strategyKey: 'new_token' });
    expect(filled.ok).toBe(true);
    expect(paperStatePayload(db).strategies.selectionRecorded).toBe(false);
  });
});

describe('multi-strategy coordination', () => {
  it('allows one open position per token across strategies (no duplicate exposure)', async () => {
    const db = freshDb();
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum', 'new_token'] });

    const first = await buy(db, { strategyKey: 'momentum' });
    expect(first.ok).toBe(true);
    const duplicate = await buy(db, { strategyKey: 'new_token' });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.reason).toBe('DUPLICATE_POSITION');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions WHERE state = 'open'`).get()).toEqual({ n: 1 });

    const other = await buy(db, { strategyKey: 'new_token', tokenMint: MINT2, pairAddress: PAIR2 });
    expect(other.ok).toBe(true);
    const keys = db.prepare(`SELECT strategy_key FROM positions WHERE state = 'open' ORDER BY strategy_key`).all() as {
      strategy_key: string;
    }[];
    expect(keys.map((k) => k.strategy_key)).toEqual(['momentum', 'new_token']);
  });

  it('enforces each strategy equal-share budget out of the shared capital', async () => {
    // $100 book, $80 reserve: $20 deployable, $10 per strategy. The reserve stops a third
    // position before cash runs out, which is why the budget has to be tested with headroom.
    const db = makeDb({ total_capital_usd: 100, reserve_capital_usd: 80, max_position_usd: 75, paper_trading_state: 'stopped' });
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum', 'new_token'] });
    const allocation = paperStatePayload(db).strategies.allocation!;
    expect(allocation.deployableUsd).toBe(20);
    expect(allocation.perStrategyUsd).toBe(10);

    const filled = await buy(db, { strategyKey: 'momentum', desiredUsd: 25 });
    expect(filled.ok).toBe(true);
    expect(filled.sizeUsd).toBe(10);
    const order = db.prepare(`SELECT amount_usd FROM orders WHERE status = 'filled'`).get() as { amount_usd: number };
    expect(order.amount_usd).toBe(10);

    // The same strategy has spent its share: no second position even though cash is left.
    const overspent = await buy(db, { strategyKey: 'momentum', tokenMint: MINT2, pairAddress: PAIR2, desiredUsd: 10 });
    expect(overspent.ok).toBe(false);
    expect(overspent.reason).toBe('STRATEGY_BUDGET');
    const blocked = db.prepare(`SELECT error FROM orders WHERE status = 'blocked' ORDER BY id DESC LIMIT 1`).get() as {
      error: string;
    };
    expect(blocked.error).toBe('STRATEGY_BUDGET');
  });

  it('attributes realized and unrealized PnL to the strategy that opened the trade', async () => {
    const db = freshDb();
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum', 'new_token'] });
    expect((await buy(db, { strategyKey: 'momentum' })).ok).toBe(true);
    expect((await buy(db, { strategyKey: 'new_token', tokenMint: MINT2, pairAddress: PAIR2 })).ok).toBe(true);

    const momentumPos = db.prepare(`SELECT id FROM positions WHERE strategy_key = 'momentum'`).get() as { id: number };
    const sold = await sell(db, momentumPos.id);
    expect(sold.ok).toBe(true);

    const payload = paperStatePayload(db);
    const rows = payload.strategies.attribution;
    const momentum = rows.find((r) => r.key === 'momentum')!;
    const discovery = rows.find((r) => r.key === 'new_token')!;
    expect(momentum.sellFills).toBe(1);
    expect(momentum.buyFills).toBe(1);
    expect(momentum.realizedPnlUsd).toBe(sold.realizedPnlUsd ?? momentum.realizedPnlUsd);
    expect(momentum.realizedPnlUsd).toBeGreaterThan(0);
    expect(discovery.realizedPnlUsd).toBe(0);
    expect(discovery.openPositions).toBe(1);
    // Unrealized is mark minus cost; a position that has not moved only carries its entry fee.
    expect(discovery.unrealizedPnlUsd).toBeLessThan(0);
    expect(discovery.unrealizedPnlUsd).toBeGreaterThan(-1);
  });
});

describe('session history', () => {
  it('preserves each session’s original strategy configuration', async () => {
    const db = freshDb();
    const first = startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum'] });
    expect((await buy(db, { strategyKey: 'momentum' })).ok).toBe(true);
    stopPaperTrading(db, {});

    const second = startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['new_token'] });
    // Keep this test focused on the new session's strategy snapshot; the prior session's
    // still-open mint remains protected by the global duplicate-exposure guard.
    expect((await buy(db, { strategyKey: 'new_token', tokenMint: MINT2, pairAddress: PAIR2, decisionId: 2 })).ok).toBe(true);

    const sessions = listPaperSessions(db).map(paperSessionSummary);
    const oldOne = sessions.find((s) => s.id === first.session.id)!;
    const newOne = sessions.find((s) => s.id === second.session.id)!;
    expect(oldOne.strategies).toEqual([{ key: 'momentum', name: 'Momentum Trading', version: 1 }]);
    expect(newOne.strategies).toEqual([{ key: 'new_token', name: 'New Token Discovery', version: 1 }]);
    expect(oldOne.stoppedAt).not.toBeNull();
    expect(oldOne.scanIntervalSeconds).toBe(newOne.scanIntervalSeconds);

    // Old fills stay attached to the old session and are not re-attributed.
    const oldTrades = db.prepare(`SELECT strategy_key FROM trades WHERE session_id = ?`).all(first.session.id) as {
      strategy_key: string;
    }[];
    expect(oldTrades.map((t) => t.strategy_key)).toEqual(['momentum']);
    const newTrades = db.prepare(`SELECT strategy_key FROM trades WHERE session_id = ?`).all(second.session.id) as {
      strategy_key: string;
    }[];
    expect(newTrades.map((t) => t.strategy_key)).toEqual(['new_token']);
  });

  it('refuses a configuration change while a session runs and accepts it after a stop', () => {
    const db = freshDb();
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum'] });
    expect(() => startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['new_token'] })).toThrow(/already running/);
    expect(activeStrategyKeys(db)).toEqual(new Set(['momentum']));
    stopPaperTrading(db, {});
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['new_token'] });
    expect(activeStrategyKeys(db)).toEqual(new Set(['new_token']));
  });

  it('never places two opens for the same token from concurrent calls', async () => {
    const db = freshDb();
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum', 'new_token'] });
    const [a, b] = await Promise.all([
      buy(db, { strategyKey: 'momentum' }),
      buy(db, { strategyKey: 'new_token' }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions WHERE state = 'open'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades`).get()).toEqual({ n: 1 });
  });
});

describe('allocation math', () => {
  it('splits deployable capital equally and floors at cents', () => {
    const allocation = strategyAllocation(
      [
        { key: 'momentum', name: 'Momentum Trading', version: 1 },
        { key: 'new_token', name: 'New Token Discovery', version: 1 },
        { key: 'x', name: 'X', version: 1 },
      ],
      { total_capital_usd: 100, reserve_capital_usd: 25 },
    );
    expect(allocation.deployableUsd).toBe(75);
    expect(allocation.perStrategyUsd).toBe(25);
    expect(allocation.budgets.map((b) => b.budgetUsd)).toEqual([25, 25, 25]);
  });

  it('reports zeros for a strategy with no rows instead of estimating', async () => {
    const db = freshDb();
    const { session } = startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum', 'new_token'] });
    const rows = strategyAttribution(db, session.id, [
      { key: 'momentum', name: 'Momentum Trading', version: 1 },
      { key: 'new_token', name: 'New Token Discovery', version: 1 },
    ]);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.realizedPnlUsd).toBe(0);
      expect(row.unrealizedPnlUsd).toBe(0);
      expect(row.openPositions).toBe(0);
      expect(row.buyFills + row.sellFills).toBe(0);
    }
  });
});
