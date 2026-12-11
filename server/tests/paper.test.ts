import { describe, expect, it } from 'vitest';
import { executePaperBuy, executePaperSell, modelledImpactPct, modelledSlippageBps } from '../src/execution/paper.js';
import { equityState, loadPortfolio, rollupDaily, snapshotEquity } from '../src/portfolio/accounting.js';
import {
  MINT,
  PAIR,
  assertLedgerInvariant,
  fakeQuoteClient,
  makeDb,
  makeFileDb,
  settingsOf,
} from './helpers.js';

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

describe('paper execution — buys', () => {
  it('fills a buy at reference price plus modelled slippage and a fee', async () => {
    const db = makeDb();
    const res = await buy(db);
    expect(res.ok).toBe(true);
    expect(res.sizeUsd).toBe(7.5);
    expect(res.fillPrice).toBeGreaterThan(0.001);
    expect(res.feeUsd).toBeCloseTo(0.04, 2);

    const [order] = db.prepare(`SELECT * FROM orders WHERE side = 'buy'`).all() as { status: string; executed_price: number; amount_usd: number }[];
    expect(order?.status).toBe('filled');
    expect(order?.executed_price).toBe(res.fillPrice);

    const [pos] = db.prepare(`SELECT * FROM positions`).all() as { state: string; cost_basis_usd: number; token_amount: number }[];
    expect(pos?.state).toBe('open');
    // cost basis includes the fee so P&L is net of costs
    expect(pos?.cost_basis_usd).toBeCloseTo(7.5 + (res.feeUsd ?? 0), 2);

    // paper cash starts at the seeded balance minus notional and fee
    expect(loadPortfolio(db).cash_usd).toBeCloseTo(100 - 7.5 - (res.feeUsd ?? 0), 2);
    assertLedgerInvariant(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE side = 'buy'`).get()).toEqual({ n: 1 });
  });

  it('does not double-fill a retried decision (idempotency key)', async () => {
    const db = makeDb();
    const first = await buy(db);
    const second = await buy(db);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.orderId).toBe(first.orderId);
    expect(second.positionId).toBe(first.positionId);

    expect(db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE side = 'buy'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades`).get()).toEqual({ n: 1 });
    assertLedgerInvariant(db);
  });

  it('never opens a second position in the same token', async () => {
    const db = makeDb();
    await buy(db);
    const second = await buy(db, { decisionId: 2, idempotencyKey: 'paper:buy:mint-2' });
    expect(second.ok).toBe(false);
    expect(second.reason).toBe('DUPLICATE_POSITION');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions WHERE state = 'open'`).get()).toEqual({ n: 1 });
  });

  it('sizes to the per-position cap instead of the requested amount', async () => {
    const db = makeDb();
    const res = await buy(db, { desiredUsd: 500 });
    expect(res.sizeUsd).toBe(7.5);
    assertLedgerInvariant(db);
  });

  it('refuses to open a position while the system is paused', async () => {
    const db = makeDb({ system_paused: true });
    const res = await buy(db);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('SYSTEM_PAUSED');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    const rejected = db.prepare(`SELECT status, error FROM orders`).all() as { status: string; error: string }[];
    expect(rejected[0]?.status).toBe('rejected');
  });

  it('blocks a trade whose Jupiter price impact exceeds the limit', async () => {
    const db = makeDb();
    const quote = fakeQuoteClient('75000000000', 9.5); // 9.5% impact, limit is 3%
    const res = await executePaperBuy(
      { db, settings: settingsOf(db), quote },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 7,
        desiredUsd: 75,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('PRICE_IMPACT_LIMIT');
    expect(quote.calls()).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    const blocked = db.prepare(`SELECT status, error FROM orders`).all() as { status: string; error: string }[];
    expect(blocked[0]?.status).toBe('blocked');
    expect(blocked[0]?.error).toContain('PRICE_IMPACT_LIMIT');
  });

  it('falls back to the reference price when Jupiter returns no route', async () => {
    const db = makeDb();
    const quote = fakeQuoteClient('none');
    const res = await executePaperBuy(
      { db, settings: settingsOf(db), quote },
      {
        tokenMint: MINT,
        pairAddress: PAIR,
        symbol: 'TEST',
        strategyKey: 'momentum',
        decisionId: 8,
        desiredUsd: 75,
        expectedPrice: 0.001,
        liquidityUsd: 100_000,
      },
    );
    expect(res.ok).toBe(true);
    expect(res.quoteSource).toBe('reference');
    const [order] = db.prepare(`SELECT raw_json FROM orders WHERE status = 'filled'`).all() as { raw_json: string }[];
    expect(JSON.parse(order?.raw_json ?? '{}').quote.quoteError).toBe('no route');
  });
});

describe('paper execution — sells and accounting', () => {
  it('closes a position, books realized P&L and keeps the ledger invariant', async () => {
    const db = makeDb();
    const opened = await buy(db);
    const positionId = opened.positionId as number;

    const sold = await executePaperSell(
      { db, settings: settingsOf(db), quote: null },
      { positionId, reason: 'manual', markPrice: 0.0012, liquidityUsd: 100_000 },
    );
    expect(sold.ok).toBe(true);
    expect(sold.fillPrice).toBeLessThan(0.0012); // sell slippage applied against us
    expect(sold.realizedPnlUsd).toBeGreaterThan(0);
    expect(sold.realizedPnlUsd).toBeCloseTo(
      (sold.sizeUsd ?? 0) - (sold.feeUsd ?? 0) - ((opened.sizeUsd ?? 0) + (opened.feeUsd ?? 0)),
      2,
    );

    const pos = db.prepare(`SELECT * FROM positions WHERE id = ?`).get(positionId) as {
      state: string;
      qty_remaining: number;
      cost_basis_usd: number;
      exit_reason: string;
    };
    expect(pos.state).toBe('closed');
    expect(pos.qty_remaining).toBe(0);
    expect(pos.cost_basis_usd).toBe(0);
    expect(pos.exit_reason).toBe('manual');

    const p = loadPortfolio(db);
    expect(p.realized_pnl_usd).toBeCloseTo(sold.realizedPnlUsd ?? 0, 2);
    assertLedgerInvariant(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE side = 'sell'`).get()).toEqual({ n: 1 });
    expect(equityState(db).unrealizedPnlUsd).toBe(0);
  });

  it('refuses to sell the same position twice', async () => {
    const db = makeDb();
    const opened = await buy(db);
    const positionId = opened.positionId as number;
    const first = await executePaperSell({ db, settings: settingsOf(db) }, { positionId, reason: 'take_profit', markPrice: 0.0013 });
    const second = await executePaperSell({ db, settings: settingsOf(db) }, { positionId, reason: 'take_profit', markPrice: 0.0013 });
    expect(first.ok).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.reason).toBe('DUPLICATE_ORDER');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE side = 'sell'`).get()).toEqual({ n: 1 });
    assertLedgerInvariant(db);
  });

  it('survives a process restart with positions, cash and history intact', async () => {
    const { db, file, cleanup } = makeFileDb();
    try {
      const opened = await buy(db);
      const before = loadPortfolio(db);
      const stateBefore = equityState(db);
      db.close();

      // simulate a restart: same file, fresh connection, migrations and seed re-run
      const { openDb } = await import('../src/db/client.js');
      const db2 = openDb({ path: file });
      try {
        const positions = db2.prepare(`SELECT * FROM positions WHERE state = 'open'`).all();
        expect(positions).toHaveLength(1);
        expect(loadPortfolio(db2).cash_usd).toBeCloseTo(before.cash_usd, 2);
        expect(equityState(db2).equityUsd).toBeCloseTo(stateBefore.equityUsd, 2);
        assertLedgerInvariant(db2);

        // a retried decision after the restart must still be recognised as filled
        const retry = await buy(db2);
        expect(retry.duplicate).toBe(true);
        expect(retry.positionId).toBe(opened.positionId);

        const sold = await executePaperSell(
          { db: db2, settings: settingsOf(db2) },
          { positionId: opened.positionId as number, reason: 'manual', markPrice: 0.0011 },
        );
        expect(sold.ok).toBe(true);
        assertLedgerInvariant(db2);
      } finally {
        db2.close();
      }
    } finally {
      cleanup();
    }
  });

  it('keeps cash + basis == starting + realized through random fills', async () => {
    const db = makeDb({ max_open_positions: 8, reserve_capital_usd: 50, max_portfolio_exposure_pct: 95 });
    let seedValue = 7;
    const rand = () => {
      seedValue = (seedValue * 1103515245 + 12345) % 2 ** 31;
      return seedValue / 2 ** 31;
    };
    const mints = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'];
    const marks = new Map<string, number>();

    for (let i = 0; i < 40; i += 1) {
      const mint = mints[Math.floor(rand() * mints.length)] as string;
      const open = db.prepare(`SELECT * FROM positions WHERE state = 'open' AND token_mint = ?`).get(mint) as
        | { id: number }
        | undefined;
      if (open && rand() > 0.4) {
        const mark = marks.get(mint) ?? 0.001;
        await executePaperSell({ db, settings: settingsOf(db) }, { positionId: open.id, reason: 'manual', markPrice: mark });
      } else if (!open) {
        const price = 0.0005 + rand() * 0.002;
        marks.set(mint, price * (0.8 + rand() * 0.6));
        await executePaperBuy(
          { db, settings: settingsOf(db) },
          {
            tokenMint: mint,
            pairAddress: `pair-${mint}`,
            symbol: mint.toUpperCase(),
            strategyKey: 'test',
            decisionId: i + 1,
            desiredUsd: 20 + rand() * 200,
            expectedPrice: price,
            liquidityUsd: 200_000,
            skipQuote: true,
          },
        );
      }
      assertLedgerInvariant(db);
    }
    const state = equityState(db);
    expect(state.equityUsd).toBeCloseTo(state.startingCapitalUsd + state.realizedPnlUsd + state.unrealizedPnlUsd, 2);
    expect(state.cashUsd).toBeGreaterThanOrEqual(0);
  });

  it('rolls up a daily performance row and an equity snapshot', async () => {
    const db = makeDb();
    const opened = await buy(db);
    await executePaperSell(
      { db, settings: settingsOf(db) },
      { positionId: opened.positionId as number, reason: 'take_profit', markPrice: 0.0013 },
    );
    snapshotEquity(db, new Date());
    rollupDaily(db, new Date());

    const day = db.prepare(`SELECT * FROM paper_session_daily_performance`).get() as {
      trades: number;
      wins: number;
      realized_pnl_usd: number;
      ending_equity: number;
    };
    expect(day.trades).toBe(1);
    expect(day.wins).toBe(1);
    expect(day.realized_pnl_usd).toBeGreaterThan(0);
    expect(day.ending_equity).toBeCloseTo(equityState(db).equityUsd, 2);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM equity_snapshots`).get()).toEqual({ n: 1 });
  });

  it('models impact and slippage monotonically in trade size', () => {
    // Constant-product curve on the quote side: 50 USD into 50 000 USD of quote reserve = 0.1%.
    expect(modelledImpactPct(50, 100_000)).toBeCloseTo(0.1, 4);
    expect(modelledImpactPct(500, 100_000)).toBeGreaterThan(modelledImpactPct(50, 100_000));
    // The taker half-spread is the floor on any fill.
    expect(modelledSlippageBps(0, 100)).toBe(10);
    expect(modelledSlippageBps(2, 100)).toBeGreaterThan(modelledSlippageBps(0.2, 100));
    expect(modelledSlippageBps(50, 100)).toBe(100);
    expect(modelledImpactPct(50, null)).toBe(0);
  });
});
