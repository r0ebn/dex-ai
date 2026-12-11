/**
 * The zero-key holder path (11 Dec 2026): clone, run, three hunters alive.
 * Without an own RPC the public endpoint refuses getTokenLargestAccounts,
 * holder distribution (15%) and smart money (10%) were both empty, and
 * coverage stopped at 75% against the 85% BUY gate. The keyless RugCheck
 * report now carries the holder measurement. These tests lock the whole
 * contract: real data only, gates and weights untouched, RPC precedence,
 * honest labels, and both score hunters actually buying with no key at all.
 */
import { describe, expect, it } from 'vitest';
import { assessRugReport, type RugCheckVerdict } from '../src/intelligence/rugcheck.js';
import type { NormalizedPair } from '../src/market-data/normalize.js';
import type { SecurityFacts } from '../src/risk-engine/risk.js';
import { needsRugCheckHolders, runScan, type ScannerGuards } from '../src/scanner/scanner.js';
import { scoreToken } from '../src/scanner/scoring.js';
import { startPaperSession } from '../src/trading/paper-session.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { makeDb, quietLogger } from './helpers.js';

const pair = (over: Partial<NormalizedPair> = {}): NormalizedPair => ({
  pairAddress: 'pair-1', tokenMint: 'mint-1', symbol: 'TEST', name: 'Test', dexId: 'raydium',
  quoteMint: 'So11111111111111111111111111111111111111112', quoteSymbol: 'SOL',
  priceUsd: 0.01, liquidityUsd: 250_000, fdvUsd: 1_200_000, marketCapUsd: 1_000_000,
  volM5: 12_000, volH1: 180_000, volH6: 600_000, volH24: 1_800_000,
  chgM5: 1.4, chgH1: 12, chgH6: 30, chgH24: 60,
  buysM5: 40, sellsM5: 18, buysH1: 300, sellsH1: 180, buysH24: 3000, sellsH24: 2100,
  pairCreatedAt: new Date(Date.now() - 6 * 3600_000).toISOString(), pairAgeMinutes: 360,
  url: null, imageUrl: null, websiteUrl: null, ...over,
});

/** What the public RPC leaves behind: authorities verified, holders refused. */
const keyless: SecurityFacts = {
  mintAuthority: null, freezeAuthority: null, top10HolderPct: null, top1HolderPct: null,
  verified: true, holderSource: null, holderAsOf: null, totalHolders: null,
};

describe('the RugCheck holder measurement', () => {
  const report = {
    score_normalised: 3, rugged: false, risks: [], mintAuthority: null, freezeAuthority: null,
    totalHolders: 4_213,
    knownAccounts: { curve: { name: 'Pump', type: 'AMM' }, locker: { name: 'Streamflow', type: 'LOCKER' } },
    topHolders: [
      { address: 'a', owner: 'curve', pct: 40 },
      { address: 'b', owner: 'w1', pct: 5 },
      { address: 'c', owner: 'w1', pct: 4 }, // same wallet, second account: one 9% owner
      { address: 'd', owner: 'w2', pct: 3 },
      { address: 'e', owner: 'locker', pct: 10 },
      { address: 'f', owner: 'w3', pct: null }, // no percentage: skipped, never 0%
    ],
    markets: [{ marketType: 'pump_fun_amm', lp: { lpLockedPct: 100 } }],
    token: { supply: 1_000_000 }, creatorBalance: 0,
  };

  it('excludes programs, de-duplicates by owner, carries top1 and the holder count', () => {
    const v = assessRugReport(report);
    expect(v.top10NonProgramPct).toBe(12);
    expect(v.top1NonProgramPct).toBe(9);
    expect(v.totalHolders).toBe(4_213);
    expect(v.state).toBe('clean');
  });

  it('a report with no measurable holders says null, not zero', () => {
    const v = assessRugReport({ ...report, topHolders: [{ address: 'a', owner: 'curve', pct: 100 }] });
    expect(v.top10NonProgramPct).toBeNull();
    expect(v.top1NonProgramPct).toBeNull();
  });
});

describe('coverage arithmetic, gates untouched', () => {
  it('keyless without holders stops at 75% and caps; the RugCheck figure makes 90%', () => {
    const before = scoreToken({ pair: pair(), security: keyless, smartMoney: null });
    expect(before.coverage).toBeCloseTo(0.75);
    expect(before.capped).toBe(true);
    expect(before.dataGaps).toContain('Holder distribution');

    const after = scoreToken({
      pair: pair(),
      security: { ...keyless, top10HolderPct: 12, top1HolderPct: 9, holderSource: 'rugcheck', holderAsOf: '2026-12-11T10:00:00.000Z', totalHolders: 4_213 },
      smartMoney: null,
    });
    // Smart money stays honestly missing without Helius: 90%, never a
    // re-labelled copy of another component. 90 clears the 85% gate.
    expect(after.coverage).toBeCloseTo(0.9);
    expect(after.capped).toBe(false);
    expect(after.dataGaps).toEqual(['Smart money signals']);
    const holder = after.components.find((c) => c.key === 'holderDistribution')!;
    expect(holder.score).toBe(100);
    expect(holder.quality).toBe('derived');
    expect(holder.detail).toContain('keyless RugCheck report');
    expect(holder.detail).toContain('4,213 holders');
  });

  it('the same concentration scores the same from either source; only the label differs', () => {
    const rug = scoreToken({ pair: pair(), security: { ...keyless, top10HolderPct: 45, holderSource: 'rugcheck' }, smartMoney: null });
    const rpc = scoreToken({ pair: pair(), security: { ...keyless, top10HolderPct: 45, holderSource: 'rpc' }, smartMoney: null });
    expect(rug.total).toBe(rpc.total);
    expect(rpc.components.find((c) => c.key === 'holderDistribution')!.detail).toContain('own RPC sample');
    expect(rpc.components.find((c) => c.key === 'holderDistribution')!.quality).toBe('live');
  });

  it('only a candidate the answer can save spends an early RugCheck call', () => {
    expect(needsRugCheckHolders(keyless, pair(), 0.75, 25_000)).toBe(true);
    expect(needsRugCheckHolders(keyless, pair(), 0.7, 25_000)).toBe(true); // 70 + 15 = 85 exactly
    expect(needsRugCheckHolders(keyless, pair(), 0.6, 25_000)).toBe(false); // cannot reach the gate
    expect(needsRugCheckHolders(keyless, pair({ liquidityUsd: 10_000 }), 0.75, 25_000)).toBe(false);
    expect(needsRugCheckHolders({ ...keyless, freezeAuthority: 'x' }, pair(), 0.75, 25_000)).toBe(false);
    expect(needsRugCheckHolders({ ...keyless, mintAuthority: 'x' }, pair(), 0.75, 25_000)).toBe(false);
    expect(needsRugCheckHolders({ ...keyless, top10HolderPct: 20, holderSource: 'rpc' }, pair(), 0.75, 25_000)).toBe(false);
    expect(needsRugCheckHolders(null, pair(), 0.75, 25_000)).toBe(false); // authorities unverified: never
  });
});

// --- Whole scans, no key anywhere -------------------------------------------

const MINT = '2'.repeat(32);
const cleanRug: RugCheckVerdict = {
  state: 'clean', source: 'rugcheck', scoreNormalised: 3, band: 'good', lpLockedPct: 100,
  top10NonProgramPct: 12, top1NonProgramPct: 4, totalHolders: 4_213, risks: [], reasons: [],
  checkedAt: new Date().toISOString(),
};
function guardsWith(rug: RugCheckVerdict, counter = { calls: 0 }): ScannerGuards {
  return {
    rugcheck: { check: async () => { counter.calls += 1; return rug; } },
    tracker: { configured: false, check: async () => ({ state: 'unavailable' as const, riskScore: null, rugged: null, risks: [], bundlerPct: null, sniperPct: null, holders: null, top10Pct: null, reasons: ['no key'], checkedAt: new Date().toISOString() }) },
    narrative: { configured: false, look: async () => ({ state: 'unavailable' as const, query: null, mentions: null, uniqueAuthors: null, totalViews: null, bigAccounts: null, stagedFlag: false, reasons: ['no key'], checkedAt: new Date().toISOString() }) },
  } as ScannerGuards;
}
function marketWith(p: Record<string, unknown>): DexScreenerClient {
  return {
    async latestTokenProfiles() { return [{ chainId: 'solana', tokenAddress: MINT }]; },
    async latestBoosts() { return []; },
    async pairsForMints(mints: string[]) { return mints.includes(MINT) ? [p] : []; },
    async search() { return []; },
    stats() { return { cachedEntries: 0, rateLimitAvailable: 100 }; },
  } as unknown as DexScreenerClient;
}
const strongPair = (over: Record<string, unknown> = {}) => ({
  chainId: 'solana', dexId: 'raydium', pairAddress: 'pair-zero-key',
  baseToken: { address: MINT, name: 'Kuat', symbol: 'KUAT' },
  quoteToken: { address: 'USDC', name: 'USD Coin', symbol: 'USDC' },
  priceUsd: '0.01',
  volume: { m5: 10_000, h1: 80_000, h6: 250_000, h24: 480_000 },
  priceChange: { m5: 4, h1: 20, h6: 35, h24: 40 },
  txns: { m5: { buys: 60, sells: 30 }, h1: { buys: 300, sells: 150 }, h6: { buys: 900, sells: 600 }, h24: { buys: 2000, sells: 1500 } },
  liquidity: { usd: 500_000 }, boosts: { active: 100 },
  pairCreatedAt: Date.now() - 2 * 86_400_000, ...over,
});
const season = { label: 'Normal', solChangeH24: 1, caution: false, checkedAt: new Date().toISOString() };

async function keylessScan(strategy: string, pairOver: Record<string, unknown> = {}, rug: RugCheckVerdict = cleanRug, security: SecurityFacts = keyless) {
  const db = makeDb({ paper_trading_state: 'stopped' });
  startPaperSession(db, { startingEquityUsd: 300, strategyKeys: [strategy], strategySettings: {} });
  const counter = { calls: 0 };
  const result = await runScan({
    db, market: marketWith(strongPair(pairOver)), logger: quietLogger,
    securityProvider: async () => security, smartMoney: null,
    intel: null, prices: null, quote: null, guards: guardsWith(rug, counter), season,
  });
  return { db, result, counter };
}

describe('a clone with no keys at all', () => {
  it('Momentum buys: RugCheck holders, 90% coverage, provenance on the record', async () => {
    const { db, result } = await keylessScan('momentum');
    expect(result.holders).toMatchObject({ rpc: 0, rugcheck: 1, missing: 0, rugcheckCalls: 1 });
    expect(result.executed).toBe(1);
    const score = db.prepare(`SELECT coverage, confounded FROM token_scores ORDER BY id DESC LIMIT 1`).get() as { coverage: number; confounded: number };
    expect(score.coverage).toBeCloseTo(0.9);
    expect(score.confounded).toBe(0);
    const pos = db.prepare(`SELECT signals_json FROM positions`).get() as { signals_json: string };
    const signals = JSON.parse(pos.signals_json) as Record<string, unknown>;
    expect(signals.holderSource).toBe('rugcheck');
    expect(signals.top10HolderPct).toBe(12);
    expect(signals.totalHolders).toBe(4_213);
    expect(signals.coverage).toBeCloseTo(0.9);
  });

  it('New Token buys too, on a two-hour-old pair', async () => {
    const { db, result } = await keylessScan('new_token', { pairCreatedAt: Date.now() - 2 * 3600_000 });
    expect(result.executed).toBe(1);
    const decision = db.prepare(`SELECT strategy_key FROM ai_decisions WHERE action = 'BUY' ORDER BY id DESC LIMIT 1`).get() as { strategy_key: string };
    expect(decision.strategy_key).toBe('new_token');
  });

  it('an own RPC still wins: its sample is never overwritten or re-fetched early', async () => {
    const rpcFacts: SecurityFacts = { ...keyless, top10HolderPct: 20, top1HolderPct: 5, holderSource: 'rpc', holderAsOf: new Date().toISOString() };
    const { db, result, counter } = await keylessScan('momentum', {}, cleanRug, rpcFacts);
    expect(result.holders).toMatchObject({ rpc: 1, rugcheck: 0, rugcheckCalls: 0 });
    expect(counter.calls).toBe(1); // the final lane guard only, as before
    expect(result.executed).toBe(1);
    const signals = JSON.parse((db.prepare(`SELECT signals_json FROM positions`).get() as { signals_json: string }).signals_json) as Record<string, unknown>;
    expect(signals.holderSource).toBe('rpc');
    expect(signals.top10HolderPct).toBe(20);
  });

  it('a dirty report still measures holders, and the lane guard still refuses the token', async () => {
    const dirty: RugCheckVerdict = { ...cleanRug, state: 'dirty', scoreNormalised: 55, band: 'danger', reasons: ['RugCheck score 55 in the danger band (>40)'] };
    const { db, result } = await keylessScan('momentum', {}, dirty);
    expect(result.executed).toBe(0);
    const score = db.prepare(`SELECT coverage FROM token_scores ORDER BY id DESC LIMIT 1`).get() as { coverage: number };
    expect(score.coverage).toBeCloseTo(0.9); // measured, then refused — not blind, not bought
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
  });

  it('RugCheck down means holder data missing and no BUY, exactly as honest as before', async () => {
    const down: RugCheckVerdict = {
      state: 'fallback_clean', source: 'rpc_fallback', scoreNormalised: null, band: null,
      lpLockedPct: null, top10NonProgramPct: null, risks: [], reasons: ['RugCheck unavailable (HTTP 503)'],
      checkedAt: new Date().toISOString(),
    };
    const { db, result } = await keylessScan('momentum', {}, down);
    expect(result.holders).toMatchObject({ rugcheck: 0, missing: 1 });
    expect(result.executed).toBe(0);
    const score = db.prepare(`SELECT coverage, confounded FROM token_scores ORDER BY id DESC LIMIT 1`).get() as { coverage: number; confounded: number };
    expect(score.coverage).toBeCloseTo(0.75);
    expect(score.confounded).toBe(1);
  });

  it('a candidate below the liquidity floor never spends an early call', async () => {
    const { result, counter } = await keylessScan('momentum', { liquidity: { usd: 10_000 } });
    expect(result.holders?.rugcheckCalls).toBe(0);
    expect(counter.calls).toBe(0);
    expect(result.executed).toBe(0);
  });
});
