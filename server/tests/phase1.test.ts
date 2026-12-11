import { describe, expect, it } from 'vitest';
import { assessRisk, type SecurityFacts } from '../src/risk-engine/risk.js';
import { scoreToken } from '../src/scanner/scoring.js';
import type { NormalizedPair } from '../src/market-data/normalize.js';

const pair = (over: Partial<NormalizedPair> = {}): NormalizedPair => ({
  pairAddress: 'pair-1',
  tokenMint: 'mint-1',
  symbol: 'TEST',
  name: 'Test',
  dexId: 'raydium',
  quoteMint: 'So11111111111111111111111111111111111111112',
  quoteSymbol: 'SOL',
  priceUsd: 0.01,
  liquidityUsd: 250_000,
  fdvUsd: 1_200_000,
  marketCapUsd: 1_000_000,
  volM5: 12_000,
  volH1: 180_000,
  volH6: 600_000,
  volH24: 1_800_000,
  chgM5: 1.4,
  chgH1: 12,
  chgH6: 30,
  chgH24: 60,
  buysM5: 40,
  sellsM5: 18,
  buysH1: 300,
  sellsH1: 180,
  buysH24: 3000,
  sellsH24: 2100,
  pairCreatedAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
  pairAgeMinutes: 360,
  url: null,
  imageUrl: null,
  websiteUrl: null,
  ...over,
});

const safe: SecurityFacts = {
  mintAuthority: null,
  freezeAuthority: null,
  top10HolderPct: 22,
  top1HolderPct: 3,
  verified: true,
};

const settings = {
  min_liquidity_usd: 25_000,
  min_volume_h24_usd: 50_000,
  max_price_impact_pct: 3,
  min_score_coverage: 0.6,
  max_pair_age_days: 30,
};

const riskBase = {
  pair: pair(),
  security: safe,
  scoreCoverage: 1,
  score: 80,
  tradeUsd: 50,
  settings,
};

describe('Phase 1 — scoring', () => {
  it('scores a healthy pair higher than a thin, quiet one', () => {
    const healthy = scoreToken({ pair: pair(), security: safe });
    const thin = scoreToken({ pair: pair({ liquidityUsd: 6_000, volH1: 900, volH24: 20_000 }), security: safe });
    expect(healthy.total).toBeGreaterThan(thin.total);
    expect(healthy.coverage).toBeGreaterThan(0);
  });

  it('reports missing holder data as a gap instead of inventing a score', () => {
    const withSecurity = scoreToken({ pair: pair(), security: safe });
    const without = scoreToken({ pair: pair(), security: null });
    expect(without.dataGaps.length).toBeGreaterThan(withSecurity.dataGaps.length);
    expect(without.coverage).toBeLessThan(withSecurity.coverage);
    const holder = without.components.find((c) => c.key === 'holderDistribution');
    expect(holder?.score).toBeNull();
    expect(holder?.quality).toBe('missing');
  });

  it('keeps every component score inside 0..100', () => {
    const result = scoreToken({ pair: pair({ chgH1: 900, buysH1: 1000, sellsH1: 0 }), security: safe });
    for (const c of result.components) {
      if (c.score !== null) {
        expect(c.score).toBeGreaterThanOrEqual(0);
        expect(c.score).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe('Phase 1 — risk gate', () => {
  it('passes a clean, liquid pair', () => {
    const r = assessRisk(riskBase);
    expect(r.level).toBe('LOW');
    expect(r.blocking).toBe(false);
    expect(r.reasons).toHaveLength(0);
  });

  it('blocks on a live freeze authority', () => {
    const r = assessRisk({ ...riskBase, security: { ...safe, freezeAuthority: 'authority' } });
    expect(r.level).toBe('CRITICAL');
    expect(r.blocking).toBe(true);
    expect(r.reasons.map((x) => x.code)).toContain('FREEZE_AUTHORITY_LIVE');
  });

  it('treats unverified security as a risk, never as safe', () => {
    const r = assessRisk({ ...riskBase, security: null });
    expect(r.level).toBe('HIGH');
    expect(r.reasons.map((x) => x.code)).toContain('SECURITY_UNVERIFIED');
  });

  it('marks a honeypot-style one-sided market', () => {
    const r = assessRisk({ ...riskBase, pair: pair({ buysH1: 400, sellsH1: 0, sellsM5: 0 }) });
    expect(r.reasons.map((x) => x.code)).toContain('NO_SELL_ACTIVITY');
    expect(r.level === 'HIGH' || r.level === 'CRITICAL').toBe(true);
  });

  it('blocks a trade whose estimated impact is far over the limit', () => {
    const r = assessRisk({ ...riskBase, tradeUsd: 50_000, pair: pair({ liquidityUsd: 60_000 }) });
    expect(r.blocking).toBe(true);
    expect(r.priceImpactPct).not.toBeNull();
  });

  it('always explains itself', () => {
    const r = assessRisk({ ...riskBase, pair: pair({ liquidityUsd: 1_000 }) });
    expect(r.reasons.length).toBeGreaterThan(0);
    for (const reason of r.reasons) expect(reason.message.length).toBeGreaterThan(10);
  });
});
