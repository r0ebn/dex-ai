import { describe, expect, it } from 'vitest';
import { MIN_TRADE_USD, evaluateCapital, type CapitalInput, type CapitalSettings, type OpenPositionLite } from '../src/capital/limits.js';

const settings: CapitalSettings = {
  reserve_capital_usd: 250,
  max_position_usd: 75,
  max_position_pct: 10,
  max_open_positions: 4,
  max_portfolio_exposure_pct: 60,
  daily_loss_limit_usd: 75,
  max_drawdown_pct: 20,
};

const pos = (id: number, mint: string, basis = 75, value = 75): OpenPositionLite => ({
  id,
  tokenMint: mint,
  costBasisUsd: basis,
  marketValueUsd: value,
});

const base = (over: Partial<CapitalInput> = {}): CapitalInput => ({
  settings,
  ledger: { startingCapitalUsd: 1000, cashUsd: 1000, realizedPnlUsd: 0, highWaterUsd: 1000 },
  positions: [],
  dailyRealizedPnlUsd: 0,
  tokenMint: 'mint-new',
  desiredUsd: 200,
  liquidityUsd: 100_000,
  ...over,
});

describe('capital limits', () => {
  it('clamps a large request to the per-position cap', () => {
    const r = evaluateCapital(base());
    expect(r.allowed).toBe(true);
    expect(r.sizeUsd).toBe(75);
    expect(r.equityUsd).toBe(1000);
  });

  it('honours a smaller per-position percent cap on small equity', () => {
    const r = evaluateCapital(base({ ledger: { startingCapitalUsd: 400, cashUsd: 400, realizedPnlUsd: 0, highWaterUsd: 400 } }));
    // 10% of 400 = 40
    expect(r.sizeUsd).toBe(40);
  });

  it('keeps the reserve untouched and sizes to what is available above it', () => {
    const r = evaluateCapital(
      base({ ledger: { startingCapitalUsd: 260, cashUsd: 260, realizedPnlUsd: 0, highWaterUsd: 260 } }),
    );
    expect(r.availableUsd).toBe(10);
    expect(r.sizeUsd).toBe(10);
    expect(r.blockedBy).not.toContain('RESERVE_PROTECTED');
  });

  it('blocks when nothing is left above the reserve', () => {
    const r = evaluateCapital(base({ ledger: { startingCapitalUsd: 1000, cashUsd: 250, realizedPnlUsd: 0, highWaterUsd: 1000 } }));
    expect(r.allowed).toBe(false);
    expect(r.sizeUsd).toBe(0);
    expect(r.blockedBy).toContain('RESERVE_PROTECTED');
  });

  it('blocks the fifth position when the slot cap is four', () => {
    const positions = [pos(1, 'a'), pos(2, 'b'), pos(3, 'c'), pos(4, 'd')];
    const r = evaluateCapital(base({ positions, ledger: { startingCapitalUsd: 1000, cashUsd: 700, realizedPnlUsd: 0, highWaterUsd: 1000 } }));
    expect(r.allowed).toBe(false);
    expect(r.blockedBy).toContain('POSITION_SLOTS');
    expect(r.sizeUsd).toBe(0);
  });

  it('blocks a duplicate token even with a free slot', () => {
    const r = evaluateCapital(base({ tokenMint: 'mint-1', positions: [pos(1, 'mint-1')] }));
    expect(r.blockedBy).toContain('DUPLICATE_POSITION');
    expect(r.allowed).toBe(false);
  });

  it('blocks once portfolio exposure reaches its cap', () => {
    const positions = [pos(1, 'a', 300, 300), pos(2, 'b', 300, 300)];
    const r = evaluateCapital(
      base({
        positions,
        ledger: { startingCapitalUsd: 1000, cashUsd: 400, realizedPnlUsd: 0, highWaterUsd: 1000 },
        desiredUsd: 50,
      }),
    );
    expect(r.exposurePct).toBe(60);
    expect(r.blockedBy).toContain('EXPOSURE_LIMIT');
    expect(r.allowed).toBe(false);
  });

  it('records the daily loss but never vetoes on it (DEX AI 2.0: trading breakers removed)', () => {
    // The owner removed daily-loss/drawdown breakers on 11 Dec 2026; per-position
    // stop losses are the protection. The figure stays on the record.
    const r = evaluateCapital(base({ dailyRealizedPnlUsd: -75 }));
    expect(r.blockedBy).not.toContain('DAILY_LOSS_LIMIT');
    expect(r.allowed).toBe(true);
    expect(r.checks.find((c) => c.code === 'DAILY_LOSS_LIMIT')?.detail).toContain('recorded only');
    expect(evaluateCapital(base({ dailyRealizedPnlUsd: -74.99 })).allowed).toBe(true);
  });

  it('records drawdown past the old limit without vetoing (DEX AI 2.0)', () => {
    const r = evaluateCapital(base({ ledger: { startingCapitalUsd: 1000, cashUsd: 790, realizedPnlUsd: -210, highWaterUsd: 1000 } }));
    expect(r.drawdownPct).toBe(21);
    expect(r.blockedBy).not.toContain('DRAWDOWN_LIMIT');
    expect(r.allowed).toBe(true);
  });

  it('never returns a size larger than the pool liquidity cap', () => {
    const r = evaluateCapital(base({ liquidityUsd: 10_000, desiredUsd: 100 }));
    // 0.5% of 10k = 50
    expect(r.sizeUsd).toBe(50);
  });

  it('returns zero size whenever any hard gate fails', () => {
    const positions = [pos(1, 'a'), pos(2, 'b'), pos(3, 'c'), pos(4, 'd')];
    const r = evaluateCapital(
      base({ positions, ledger: { startingCapitalUsd: 1000, cashUsd: 0, realizedPnlUsd: -200, highWaterUsd: 1000 } }),
    );
    expect(r.allowed).toBe(false);
    expect(r.sizeUsd).toBe(0);
    expect(r.checks.every((c) => typeof c.detail === 'string')).toBe(true);
  });

  it('enforces the $5 minimum trade floor', () => {
    const r = evaluateCapital(
      base({ ledger: { startingCapitalUsd: 1000, cashUsd: 254, realizedPnlUsd: 0, highWaterUsd: 1000 }, desiredUsd: 100 }),
    );
    expect(r.sizeUsd).toBe(0);
    expect(r.blockedBy).toContain('BELOW_MIN_TRADE');
    expect(MIN_TRADE_USD).toBe(5);
  });
});
