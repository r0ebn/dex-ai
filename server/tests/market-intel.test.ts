import { describe, expect, it } from 'vitest';
import { compareMetric, type TokenOverview } from '../src/intelligence/overview.js';
import { fillMissing, recordDataConflict, DATA_CONFLICT_CODE } from '../src/intelligence/conflicts.js';
import {
  clearHolderSamples,
  createMarketIntel,
  recordHolderSample,
  severeRatioBreach,
  volumeSignal,
} from '../src/intelligence/market-intel.js';
import { mergeWalletCandidates } from '../src/intelligence/smart-money.js';
import { makeDb } from './helpers.js';

/**
 * The intelligence layer after the Birdeye removal (11 Dec 2026): the conflict ledger, the
 * volume flags and the BUY-hold rule all survive, fed by Jupiter through the router. The
 * holder cross-check reads Jupiter's audit; the trader list is honestly null.
 */
const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const OTHER = 'So11111111111111111111111111111111111111112';
const AT = new Date('2026-12-01T00:00:00.000Z');

function overview(over: Partial<TokenOverview> = {}): TokenOverview {
  return {
    source: 'jupiter', mint: MINT, symbol: 'BONK', name: 'Bonk', priceUsd: 0.0000123,
    liquidityUsd: 4_400_000, marketCapUsd: 900_000_000, fdvUsd: 900_000_000, holderCount: 800_000,
    topHoldersPercent: 18, uniqueWallets24h: 4_000, trades24h: 2_100, trades24hChangePercent: 220,
    buys24h: 1_092, sells24h: 1_008, volume24hUsd: 6_000_000, circulatingSupply: null,
    priceChange: { m5: null, m30: null, h1: 4.2, h4: null, h24: 12 }, fetchedAt: AT.toISOString(),
    ...over,
  };
}

function snapshotRouter(liquidityUsd: number) {
  const sourced = (value: unknown) => ({ value, source: 'jupiter' as const, at: AT.toISOString(), stale: false });
  const snapshot = {
    mint: MINT,
    price: sourced(0.0000123), liquidity: sourced(liquidityUsd), volume24h: sourced(6_000_000),
    marketCap: sourced(900_000_000), fdv: sourced(900_000_000), symbol: sourced('BONK'), name: sourced('Bonk'),
    intelligence: sourced({
      holderCount: 800_000, buys24h: 1_092, sells24h: 1_008, uniqueWallets24h: 4_000,
      organicScore: 80, topHoldersPercent: 18, mintAuthorityDisabled: true, freezeAuthorityDisabled: true,
    }),
    pools: { value: null, source: null, at: null, stale: false },
    failures: [], fetchedAt: AT.toISOString(),
  };
  return { snapshot: async () => snapshot } as unknown as Parameters<typeof createMarketIntel>[0]['router'];
}

describe('cross-provider conflicts', () => {
  it('compares two sources with tolerance and returns unknown when a side is missing', () => {
    expect(compareMetric('liquidity', 100_000, 90_000, { relTolerance: 0.25 }).agrees).toBe(true);
    expect(compareMetric('liquidity', 100_000, 10_000, { relTolerance: 0.25 }).agrees).toBe(false);
    expect(compareMetric('liquidity', null, 10_000).agrees).toBeNull();
  });

  it('records one DATA_CONFLICT row per mint+metric per hour, and nothing when sources agree', () => {
    const db = makeDb();
    const first = recordDataConflict(db, { mint: MINT, metric: 'liquidity', internal: 100_000, external: 10_000, internalSource: 'dexscreener', externalSource: 'jupiter', now: AT });
    const second = recordDataConflict(db, { mint: MINT, metric: 'liquidity', internal: 100_000, external: 9_000, internalSource: 'dexscreener', externalSource: 'jupiter', now: new Date(AT.getTime() + 60_000) });
    const agree = recordDataConflict(db, { mint: OTHER, metric: 'liquidity', internal: 100, external: 101, internalSource: 'dexscreener', externalSource: 'jupiter', now: AT });
    const rows = db.prepare('SELECT code, token_mint, message FROM risk_events WHERE code = ?').all(DATA_CONFLICT_CODE);
    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(false);
    expect(agree.recorded).toBe(false);
    expect(rows).toHaveLength(1);
  });

  it('fills only empty fields and never overwrites a valid internal value', () => {
    const { merged, filled } = fillMissing({ liquidityUsd: 50_000, priceUsd: null }, { liquidityUsd: 10, priceUsd: 2 });
    expect(merged.liquidityUsd).toBe(50_000);
    expect(merged.priceUsd).toBe(2);
    expect(filled).toEqual(['priceUsd']);
  });
});

describe('market intelligence composition', () => {
  it('flags volume anomalies from counts and never from price alone', () => {
    const signal = volumeSignal({ ...overview(), priceChange: { m5: null, m30: null, h1: -6, h4: null, h24: 12 } });
    expect(signal.flags).toContain('volume-acceleration');
    expect(signal.flags).toContain('volume-price-divergence');
    expect(signal.buyShare).toBeCloseTo(0.52, 2);
  });

  it('does not flag acceleration when trades are too few to mean anything', () => {
    const thin = overview({ trades24h: 5, trades24hChangePercent: 900, buys24h: 1, sells24h: 4 });
    expect(volumeSignal(thin).flags).not.toContain('volume-acceleration');
    expect(volumeSignal(thin).flags).toContain('sell-pressure');
  });

  it('holds a BUY only on a severe ratio breach, not on ordinary drift', () => {
    expect(severeRatioBreach(compareMetric('liquidity', 100_000, 70_000, { relTolerance: 0.25 }), 0.5, 2)).toBe(false);
    expect(severeRatioBreach(compareMetric('liquidity', 100_000, 10_000, { relTolerance: 0.25 }), 0.5, 2)).toBe(true);
    expect(severeRatioBreach(compareMetric('liquidity', null, 10_000), 0.5, 2)).toBe(false);
  });

  it('marks holder trends accumulating only after a real window', () => {
    clearHolderSamples();
    expect(recordHolderSample(MINT, 1_000_000, 30, 1000).verdict).toBe('insufficient-history');
    expect(recordHolderSample(MINT, 1_000_000 + 60_000, 32, 1010).verdict).toBe('insufficient-history');
    const trend = recordHolderSample(MINT, 1_000_000 + 11 * 60_000, 34, 1012);
    expect(trend.verdict).toBe('accumulating');
    expect(trend.top10DeltaPct).toBe(2);
  });

  it('records a Jupiter conflict through analyse(), cross-checks holders from the audit, and keeps traders honestly null', async () => {
    const db = makeDb();
    const intel = createMarketIntel({ db, router: snapshotRouter(4_400_000), jupiter: null, now: () => AT });
    const calm = await intel!.analyse(MINT, { priceUsd: 0.0000123, liquidityUsd: 4_400_000, top10HolderPct: 20 }, { holders: true, traders: true });
    expect(calm.overview?.source).toBe('jupiter');
    expect(calm.conflicts).toHaveLength(0);
    expect(calm.blockers).toHaveLength(0);
    expect(calm.holders?.externalTop10Pct).toBe(18);
    expect(calm.holders?.agrees).toBe(true);
    // Jupiter publishes no trader wallet list. Null, never invented.
    expect(calm.traders).toBeNull();

    const divergent = await intel!.analyse(MINT, { priceUsd: 0.0000123, liquidityUsd: 40_000, top10HolderPct: 20 }, { holders: false, traders: false });
    expect(divergent.uncertainMetrics).toContain('liquidity');
    expect(divergent.blockers).toContain('LIQUIDITY_DIVERGENCE');
    const rows = db.prepare('SELECT COUNT(*) AS n FROM risk_events WHERE code = ?').get(DATA_CONFLICT_CODE) as { n: number };
    expect(rows.n).toBe(1);
  });

  it('de-duplicates wallets across sources so one wallet cannot be counted twice', () => {
    const merged = mergeWalletCandidates(['a', 'b', 'c'], ['c', 'a', 'd'], 5);
    expect(merged).toEqual(['a', 'c', 'b', 'd']);
    expect(new Set(merged).size).toBe(merged.length);
  });
});
