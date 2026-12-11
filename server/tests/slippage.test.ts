import { describe, expect, it } from 'vitest';
import {
  DEX_QUOTE_SHARE,
  DEFAULT_SLIPPAGE_CONFIG,
  ammImpactPct,
  priceImpactPct,
  quoteSlippage,
} from '../src/execution/slippage.js';
import { executePaperBuy, executePaperSell } from '../src/execution/paper.js';
import { MINT, PAIR, makeDb, settingsOf } from './helpers.js';

const buyOpts = (over: Record<string, unknown> = {}) => ({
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
});

describe('slippage model — constants and curve', () => {
  it('prices impact on the quote-side share of pool liquidity', () => {
    expect(DEX_QUOTE_SHARE).toBe(0.5);
    // 1 000 USD into a 100 000 USD pool = 50 000 USD quote reserve = 2% impact.
    expect(ammImpactPct(1_000, 100_000)).toBeCloseTo(2, 9);
    // Linear in size on a constant-product quote-in curve, not quadratic.
    expect(ammImpactPct(2_000, 100_000)).toBeCloseTo(4, 9);
    expect(ammImpactPct(1_000, 50_000)).toBeCloseTo(4, 9);
  });

  it('never reports a negative or NaN impact', () => {
    expect(ammImpactPct(0, 100_000)).toBe(0);
    expect(ammImpactPct(100, 0)).toBe(0);
    expect(priceImpactPct({ sizeUsd: 100, liquidityUsd: 100_000, quoteImpactPct: -0.5 })).toBeCloseTo(0.2, 9);
    expect(priceImpactPct({ sizeUsd: 100, liquidityUsd: 100_000, quoteImpactPct: Number.NaN })).toBeCloseTo(0.2, 9);
  });

  it('takes the worse of the AMM estimate and the Jupiter quote, never the better one', () => {
    const amm = priceImpactPct({ sizeUsd: 1_000, liquidityUsd: 100_000 });
    expect(amm).toBeCloseTo(2, 9);
    // A quote claiming less impact than the curve allows cannot make the fill cheaper.
    expect(priceImpactPct({ sizeUsd: 1_000, liquidityUsd: 100_000, quoteImpactPct: 0.1 })).toBeCloseTo(2, 9);
    // A quote reporting more impact is honoured.
    expect(priceImpactPct({ sizeUsd: 1_000, liquidityUsd: 100_000, quoteImpactPct: 3.5 })).toBeCloseTo(3.5, 9);
  });
});

describe('slippage model — fills', () => {
  // 200 USD into 50 000 USD of quote reserve = 0.4% = 40 bps, plus the 10 bps half-spread: inside
  // the 100 bps cap, so the fill is not blocked.
  const base = { sizeUsd: 200, liquidityUsd: 100_000, maxSlippageBps: 100 } as const;

  it('is deterministic: identical inputs give an identical quote', () => {
    const a = quoteSlippage({ side: 'buy', ...base });
    const b = quoteSlippage({ side: 'buy', ...base });
    expect(a).toEqual(b);
    expect(a.impactBps).toBe(40);
    expect(a.spreadBps).toBe(10);
    expect(a.slippageBps).toBe(a.impactBps + a.spreadBps);
  });

  it('charges buyers more and sellers less than the reference price', () => {
    const buy = quoteSlippage({ side: 'buy', ...base });
    const sell = quoteSlippage({ side: 'sell', ...base });
    expect(buy.fillMultiplier).toBeGreaterThan(1);
    expect(sell.fillMultiplier).toBeLessThan(1);
    expect(buy.fillMultiplier).toBeCloseTo(1.005, 9);
    expect(sell.fillMultiplier).toBeCloseTo(0.995, 9);
    expect(buy.impactBps).toBe(sell.impactBps);
    expect(buy.exceedsLimit).toBe(false);
  });

  it('always pays at least the half-spread, so a tiny trade is never free', () => {
    const tiny = quoteSlippage({ side: 'buy', sizeUsd: 0.01, liquidityUsd: 10_000_000, maxSlippageBps: 100 });
    expect(tiny.slippageBps).toBe(DEFAULT_SLIPPAGE_CONFIG.halfSpreadBps);
    expect(tiny.fillMultiplier).toBeGreaterThan(1);
    const sell = quoteSlippage({ side: 'sell', sizeUsd: 0.01, liquidityUsd: 10_000_000, maxSlippageBps: 100 });
    expect(sell.slippageBps).toBe(DEFAULT_SLIPPAGE_CONFIG.halfSpreadBps);
    expect(sell.fillMultiplier).toBeLessThan(1);
  });

  it('blocks a buy that would need more slippage than the cap, instead of filling at mid', () => {
    const q = quoteSlippage({ side: 'buy', sizeUsd: 5_000, liquidityUsd: 50_000, maxSlippageBps: 100 });
    expect(q.exceedsLimit).toBe(true);
    expect(q.blockReason).toBe('SLIPPAGE_LIMIT');
    expect(q.fillMultiplier).toBe(1);
  });

  it('lets a sell complete at the cap so a decided exit is never held open', () => {
    const q = quoteSlippage({ side: 'sell', sizeUsd: 5_000, liquidityUsd: 50_000, maxSlippageBps: 100 });
    expect(q.exceedsLimit).toBe(true);
    expect(q.capped).toBe(true);
    expect(q.blockReason).toBeNull();
    expect(q.slippageBps).toBe(100);
    expect(q.fillMultiplier).toBeLessThan(1);
  });

  it('refuses to price a buy with unknown depth and charges a sell for it', () => {
    const buy = quoteSlippage({ side: 'buy', sizeUsd: 75, liquidityUsd: null, maxSlippageBps: 100 });
    expect(buy.blockReason).toBe('LIQUIDITY_UNKNOWN');
    expect(buy.unknownLiquidity).toBe(true);
    expect(buy.fillMultiplier).toBe(1);

    // The sell is charged the unknown-depth impact (250 bps) but still cannot exceed the cap.
    const sell = quoteSlippage({ side: 'sell', sizeUsd: 75, liquidityUsd: null, maxSlippageBps: 400 });
    expect(sell.blockReason).toBeNull();
    expect(sell.unknownLiquidity).toBe(true);
    expect(sell.slippageBps).toBe(DEFAULT_SLIPPAGE_CONFIG.unknownLiquidityBps);
    expect(sell.fillMultiplier).toBeLessThan(1);

    const capped = quoteSlippage({ side: 'sell', sizeUsd: 75, liquidityUsd: null, maxSlippageBps: 100 });
    expect(capped.capped).toBe(true);
    expect(capped.slippageBps).toBe(100);
    expect(capped.fillMultiplier).toBeLessThan(1);
  });

  it('honours a Jupiter quote when that quote is the worse estimate', () => {
    const q = quoteSlippage({
      side: 'buy',
      sizeUsd: 100,
      liquidityUsd: 10_000_000,
      quoteImpactPct: 1.2,
      maxSlippageBps: 500,
    });
    expect(q.impactPct).toBeCloseTo(1.2, 9);
    expect(q.impactBps).toBe(120);
    expect(q.slippageBps).toBe(130);
  });
});

describe('slippage model — integrated with paper execution', () => {
  it('blocks a thin-pool buy with SLIPPAGE_LIMIT and opens no position', async () => {
    const db = makeDb({ max_position_usd: 75, max_position_pct: 75 });
    const res = await executePaperBuy(
      { db, settings: settingsOf(db), quote: null },
      buyOpts({ desiredUsd: 75, liquidityUsd: 2_000 }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('SLIPPAGE_LIMIT');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    const [order] = db.prepare(`SELECT status, error FROM orders`).all() as { status: string; error: string }[];
    expect(order?.status).toBe('blocked');
    expect(order?.error).toMatch(/^SLIPPAGE_LIMIT:/);
  });

  it('blocks a buy with unknown pool depth instead of filling at mid', async () => {
    const db = makeDb();
    const res = await executePaperBuy(
      { db, settings: settingsOf(db), quote: null },
      buyOpts({ liquidityUsd: null }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('LIQUIDITY_UNKNOWN');
  });

  it('records the model and its assumptions on the order', async () => {
    const db = makeDb({
      max_position_usd: 75,
      max_position_pct: 75,
      reserve_capital_usd: 0,
      max_portfolio_exposure_pct: 100,
    });
    db.prepare(
      "UPDATE paper_sessions SET strategy_config_json = ? WHERE status = 'running'",
    ).run(JSON.stringify([{ key: 'momentum', name: 'Momentum', version: 1 }]));
    const res = await executePaperBuy({ db, settings: settingsOf(db), quote: null }, buyOpts());
    expect(res.ok).toBe(true);
    const [order] = db.prepare(`SELECT raw_json FROM orders WHERE side = 'buy'`).all() as { raw_json: string }[];
    const raw = JSON.parse(order.raw_json) as { slippage: { impactBps: number; spreadBps: number; assumptions: string[] } };
    // 75 USD into 50 000 USD of quote reserve = 0.15% = 15 bps, plus 10 bps half-spread.
    expect(raw.slippage.impactBps).toBe(15);
    expect(raw.slippage.spreadBps).toBe(10);
    expect(raw.slippage.assumptions.length).toBeGreaterThan(0);
  });

  it('loses money on a flat round trip: spread, impact and fees are all paid', async () => {
    const db = makeDb();
    const opened = await executePaperBuy({ db, settings: settingsOf(db), quote: null }, buyOpts());
    expect(opened.ok).toBe(true);
    expect(opened.fillPrice).toBeGreaterThan(0.001);

    const sold = await executePaperSell(
      { db, settings: settingsOf(db), quote: null },
      { positionId: opened.positionId as number, reason: 'manual', markPrice: 0.001, liquidityUsd: 100_000 },
    );
    expect(sold.ok).toBe(true);
    expect(sold.fillPrice).toBeLessThan(0.001);
    expect(sold.realizedPnlUsd as number).toBeLessThan(0);
  });

  it('costs more to round-trip a thin pool than a deep one', async () => {
    const roundTrip = async (liquidityUsd: number) => {
      const db = makeDb();
      const opened = await executePaperBuy({ db, settings: settingsOf(db), quote: null }, buyOpts({ liquidityUsd }));
      expect(opened.ok).toBe(true);
      const sold = await executePaperSell(
        { db, settings: settingsOf(db), quote: null },
        { positionId: opened.positionId as number, reason: 'manual', markPrice: 0.001, liquidityUsd },
      );
      expect(sold.ok).toBe(true);
      return sold.realizedPnlUsd as number;
    };

    const deep = await roundTrip(1_000_000);
    const thin = await roundTrip(40_000);
    expect(thin).toBeLessThan(deep);
  });
});
