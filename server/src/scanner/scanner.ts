import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import { chartGateDecision, normaliseGate } from './chart-gate.js';
import type { Logger } from '../lib/logger.js';
import { DexScreenerClient } from '../market-data/dexscreener.js';
import { isLikelyMint } from '../market-data/dexscreener.js';
import { expandImageUrl, pickBestPair, type NormalizedPair } from '../market-data/normalize.js';
import { getMintInfo, rpcCooldowns } from '../market-data/rpc.js';
import { getHolderDistribution } from '../market-data/holders.js';
import { defaultSmartMoneyProvider, type SmartMoneyProvider } from '../intelligence/smart-money.js';
import { createMarketIntel, type MarketIntel, type CandidateIntel } from '../intelligence/market-intel.js';
import { getPriceSource, type PriceSource } from '../market-data/price-source.js';
import { assessRisk, type SecurityFacts } from '../risk-engine/risk.js';
import { SCORE_WEIGHTS, scoreToken, type ScoreResult, type SmartMoneySignal } from './scoring.js';
import { decide, type CapitalContext, type Decision, type DecisionSettings } from '../ai-brain/decision.js';
import { portfolioSummary } from '../db/seed.js';
import { executePaperBuy } from '../execution/paper.js';
import { recordFillBlock } from '../execution/fill-block.js';
import { activeSessionConfig, activeStrategyKeys, lastClosedAt, strategyOpenCount, ticketSettingsFor } from '../trading/session-strategies.js';
import { analyseBehaviour, patternLabel, type Behaviour } from './behavior.js';
import { refreshSeason, type Season } from './season.js';
import { recordShadow, updateShadowOutcomes } from './shadow.js';
import { COOLDOWN_MINUTES, decideLane, inCooldown } from '../ai-brain/lanes.js';
import { createRugCheckClient, type RugCheckClient } from '../intelligence/rugcheck.js';
import { createSolanaTrackerClient, type SolanaTrackerClient } from '../intelligence/solana-tracker.js';
import { createNarrativeClient, type NarrativeClient } from '../intelligence/monid-narrative.js';
import { equityState } from '../portfolio/accounting.js';
import { activeSessionId } from '../trading/paper-session.js';
import { tradingBlock } from '../safety/breakers.js';
import { createJupiterClient, type JupiterClient } from '../execution/jupiter.js';
import { activeLiveSession } from '../trading/live-session.js';
import type { LiveCandidate, LiveBuyOutcome } from '../execution/live-engine.js';

export interface SecurityProvider {
  (mint: string): Promise<SecurityFacts | null>;
}

/**
 * Chart Intelligence hook. The scanner only annotates a decision with it — the chart engine can
 * never approve a trade. With `chart_gate = 'block'` (owner opt-in) a chart REJECT/CONFLICT removes
 * an already-approved BUY from this cycle; nothing else in the decision pipeline changes.
 */
export interface ChartAnnotation {
  classification: 'STRONG_BUY_CANDIDATE' | 'BUY_CANDIDATE' | 'WATCH' | 'CONFLICT' | 'REJECT';
  score: number | null;
  conflict: boolean;
  disagreements: string[];
  summary: string;
  /** True only when every timeframe behind the analysis was a fresh live fetch. */
  liveData?: boolean;
  /** Age of the newest candle in the primary timeframe, in seconds. */
  dataAgeSeconds?: number;
}

export interface ChartAnnotator {
  annotate(mint: string): Promise<ChartAnnotation | null>;
}

/**
 * The BUY message. A filled paper buy has left the reference price behind in the adverse direction,
 * so the text names the fill price, the modelled impact and the fee: the three things that decide
 * whether the trade is already behind at entry.
 */
export function buyNotificationText(
  token: { symbol?: string | null; mint: string },
  fill: { positionId: number | null; sizeUsd: number; fillPrice: number | null; priceImpactPct: number | null; feeUsd: number | null },
): string {
  return (
    `BUY #${fill.positionId ?? '?'} ${token.symbol ?? `${token.mint.slice(0, 6)}…`} $${fill.sizeUsd.toFixed(2)}` +
    ` @ $${fill.fillPrice ?? 0}` +
    `${fill.priceImpactPct === null ? '' : ` · impact ${fill.priceImpactPct.toFixed(2)}%`}` +
    `${fill.feeUsd === null ? '' : ` · fee $${fill.feeUsd.toFixed(2)}`} · PAPER`
  );
}

export interface ScannerDeps {
  db: Db;
  market: DexScreenerClient;
  logger: Logger;
  /** Injectable so tests do not need the chain. */
  securityProvider?: SecurityProvider;
  now?: () => Date;
  /** Max tokens to run RPC security enrichment on per scan. */
  enrichLimit?: number;
  /** Injectable Jupiter quote client; `null` disables quotes (reference-price fills only). */
  quote?: JupiterClient | null;
  /** Set by tests to exercise decisions without touching the paper ledger. */
  skipExecution?: boolean;
  /** Chart Intelligence annotator; absent means the feature is not wired for this scan. */
  chart?: ChartAnnotator | null;
  /** Wallet-intelligence provider; absent means the real Helius-backed one, `null` disables it. */
  smartMoney?: SmartMoneyProvider | null;
  /** Jupiter/GeckoTerminal intelligence; absent means the real layer, `null` disables it. */
  intel?: MarketIntel | null;
  /** Primary price source (Jupiter, DexScreener-labelled fallback); `null` keeps DexScreener prices. */
  prices?: PriceSource | null;
  /** Outbound notification hook; the scheduler supplies the Telegram notifier. */
  notify?: (kind: string, text: string) => void;
  /** DEX AI 2.0 guards; absent means the real clients, `null` disables guard calls
   *  (candidates then read as guard-unknown and the score lanes refuse them). */
  guards?: ScannerGuards | null;
  /** Season override for tests; absent refreshes SOL's 24 h move (15-min cache). */
  season?: Season;
  /** Real-money buy hook. Present in production; a live session without it executes nothing. */
  liveBuy?: (candidate: LiveCandidate) => Promise<LiveBuyOutcome>;
}

export interface ScannerGuards {
  rugcheck: RugCheckClient;
  tracker: SolanaTrackerClient;
  narrative: NarrativeClient;
}

export interface ScannedToken {
  mint: string;
  symbol: string | null;
  pair: NormalizedPair;
  score: ScoreResult;
  security: SecurityFacts | null;
  risk: ReturnType<typeof assessRisk>;
  decision: Decision;
  /** Market intelligence for this candidate: evidence only, never an authorisation. */
  intel?: CandidateIntel | null;
}

export interface ScanResult {
  startedAt: string;
  finishedAt: string;
  discovered: number;
  priced: number;
  /** Why the rest were not priced: no Solana pair came back at all, or the pair carried no usable price/liquidity. */
  unpriced?: { noPair: number; unusable: number };
  scored: number;
  decisions: { buy: number; wait: number; reject: number };
  executed: number;
  blocked: string[];
  /** Chart Intelligence annotations for this cycle (never an execution authorisation). */
  chart: ({ mint: string } & ChartAnnotation)[];
  /** Holder provenance this cycle: own-RPC samples, keyless RugCheck reports, still missing, and what the RugCheck phase cost. */
  holders?: { rpc: number; rugcheck: number; missing: number; rugcheckCalls: number; rugcheckMs: number };
  /** How many candidates had a real wallet-activity signal this cycle. */
  smartMoney?: { available: number; missing: number };
  /** Intelligence coverage for this cycle, including conflicts and BUY→WAIT holds. */
  intel?: {
    available: number;
    unavailable: number;
    conflicts: number;
    uncertain: number;
    blockedBuys: number;
    flags: Record<string, number>;
    discovery?: { tokens: number; sources: string[] };
  };
  errors: string[];
  skipped: boolean;
  skipReason?: string;
  top: ScannedToken[];
}

let inFlight: Promise<ScanResult> | null = null;

/** Candidates per cycle that also get 24h top-trader evidence (30 CU per call, 15-min cache). */
const INTELLIGENCE_TRADER_LIMIT = 3;

/**
 * Candidates per cycle that get the paid-for deep checks (holders 30 CU, top traders 30 CU).
 * Overview is 18 CU and runs for every screened candidate; these two do not, because the marginal
 * value of a second holder sample on a token already rejected is zero.
 */
const INTELLIGENCE_DEEP_LIMIT = 3;

export function isScanning(): boolean {
  return inFlight !== null;
}

/** Single-flight: concurrent callers share the running scan instead of duplicating work. */
export async function runScan(deps: ScannerDeps): Promise<ScanResult> {
  if (inFlight) return inFlight;
  inFlight = doScan(deps).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export const defaultSecurityProvider: SecurityProvider = async (mint) => {
  let mintInfo;
  try {
    mintInfo = await getMintInfo(mint);
  } catch {
    return null; // mint account unreadable: nothing here is verified
  }
  const holders = await getHolderDistribution(mint);
  return {
    mintAuthority: mintInfo.mintAuthority,
    freezeAuthority: mintInfo.freezeAuthority,
    top10HolderPct: holders.top10Pct,
    top1HolderPct: holders.top1Pct,
    verified: true,
    holderSource: holders.top10Pct !== null ? 'rpc' : null,
    holderAsOf: holders.top10Pct !== null ? holders.fetchedAt : null,
    totalHolders: null, // the top-20 RPC sample is a sample, not a population count
  };
};

/**
 * The zero-key holder path (11 Dec 2026). Measured before it was built:
 * without an own SOLANA_RPC_URL the public endpoint refuses
 * getTokenLargestAccounts, so holder distribution (15% of the score) was
 * empty for every candidate and smart money (10%, Helius) with it —
 * coverage stopped at 75% against the 85% BUY gate, and New Token and
 * Momentum could mathematically never buy. The keyless RugCheck report
 * the guards already fetch carries the same measurement (non-program top
 * holders, de-duplicated by owner), so it now fills the component when
 * the RPC cannot. Coverage rises only because real data arrived: the 85%
 * gate, the 68/72 lanes and every weight are untouched, smart money stays
 * honestly missing without Helius (90% coverage, not a re-labelled
 * copy of the buy/sell component), and an own RPC still wins whenever it
 * answers because its sample is minutes old against a report cached for
 * up to 6 hours.
 *
 * A candidate only spends a RugCheck call this early when the answer can
 * change its fate: the mint/freeze facts are verified on chain and dead
 * (a live authority already fails the risk gate), liquidity clears the
 * decision floor, and the data already present plus the 15% holder
 * weight can reach the 85% gate at all. Everyone else keeps the old
 * behaviour — RugCheck as the final guard for approved candidates only.
 */
export function needsRugCheckHolders(
  security: SecurityFacts | null,
  pair: NormalizedPair,
  coverageWithoutHolders: number,
  minLiquidityUsd: number,
): boolean {
  if (!security?.verified || security.top10HolderPct !== null) return false;
  if (security.mintAuthority || security.freezeAuthority) return false;
  if ((pair.liquidityUsd ?? 0) < minLiquidityUsd) return false;
  return coverageWithoutHolders + SCORE_WEIGHTS.holderDistribution >= 0.85 - 1e-9;
}

/**
 * Wall-clock budget for the early RugCheck holder phase. Calls run best
 * candidate first through the client's own ~1 rps queue and 6-hour
 * per-mint cache, so a warm cycle costs almost nothing; the budget only
 * bites when RugCheck itself is slow or down, and then the rest of the
 * cycle proceeds with holder data honestly missing instead of a scan
 * that takes minutes. The default scan interval is 5 minutes.
 */
export const HOLDER_FALLBACK_BUDGET_MS = 40_000;

async function doScan(deps: ScannerDeps): Promise<ScanResult> {
  const { db, market, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const settings = getSettings(db);
  const errors: string[] = [];

  const result: ScanResult = {
    startedAt,
    finishedAt: startedAt,
    discovered: 0,
    priced: 0,
    scored: 0,
    decisions: { buy: 0, wait: 0, reject: 0 },
    executed: 0,
    blocked: [],
    chart: [],
    errors,
    skipped: false,
    top: [],
  };

  if (settings.system_paused === true) {
    result.skipped = true;
    result.skipReason = 'System paused by owner';
    writeJobState(db, { lastScanAt: startedAt, status: 'skipped', reason: result.skipReason });
    return result;
  }
  // Live mode with no running live session still scans (the Brain stays alive);
  // execution below is what a running session alone can unlock.

  const maxTokens = Number(settings.scan_max_tokens ?? 40);
  const enrichLimit = deps.enrichLimit ?? 12;

  // --- 1. Discovery ---------------------------------------------------------
  const [profilesRes, boostsRes] = await Promise.allSettled([market.latestTokenProfiles(), market.latestBoosts()]);
  if (profilesRes.status === 'rejected') errors.push(`token-profiles: ${String(profilesRes.reason)}`);
  if (boostsRes.status === 'rejected') errors.push(`token-boosts: ${String(boostsRes.reason)}`);

  const sources = new Map<string, Set<string>>();
  const icons = new Map<string, string | null>();
  const boostAmounts = new Map<string, number>();
  const addSource = (mint: string, source: string) => {
    if (!sources.has(mint)) sources.set(mint, new Set());
    sources.get(mint)!.add(source);
  };

  if (profilesRes.status === 'fulfilled') {
    for (const p of profilesRes.value) {
      if (p.chainId !== 'solana' || !isLikelyMint(p.tokenAddress)) continue;
      addSource(p.tokenAddress, 'token-profile');
      icons.set(p.tokenAddress, expandImageUrl(p.icon));
    }
  }
  if (boostsRes.status === 'fulfilled') {
    for (const b of boostsRes.value) {
      if (b.chainId !== 'solana' || !isLikelyMint(b.tokenAddress)) continue;
      addSource(b.tokenAddress, 'boost');
      if (typeof b.totalAmount === 'number') boostAmounts.set(b.tokenAddress, b.totalAmount);
      if (b.icon) icons.set(b.tokenAddress, expandImageUrl(b.icon));
    }
  }

  // Provider discovery adds candidates (Jupiter first, then GeckoTerminal). It runs after the DexScreener lists so those keep their priority in the token cap, and
  // it can never turn discovery into a BUY: these mints still have to pass pricing, scoring and the
  // decision engine like any other candidate.
  const intel = deps.intel === undefined ? createMarketIntel({ db, now }) : deps.intel;
  if (intel) {
    try {
      const found = await intel.discover(8);
      for (const token of found.tokens) {
        if (!isLikelyMint(token.mint)) continue;
        addSource(token.mint, token.source);
      }
      // A provider that failed while another one covered the universe is not a degraded scan: the
      // data is sufficient, so the failure is recorded as a note rather than an error. Degradation
      // is reported only when the universe itself came back short. That is what lets a healthy
      // Jupiter cycle run with GeckoTerminal down and still report `ok`.
      if (found.sufficient) {
        if (found.errors.length > 0) {
          logger.info('scanner', 'Discovery provider fell back; data is sufficient', { notes: found.errors });
        }
      } else {
        errors.push(...found.errors);
      }
      result.intel = {
        available: 0,
        unavailable: 0,
        conflicts: 0,
        uncertain: 0,
        blockedBuys: 0,
        flags: {},
        discovery: { tokens: found.tokens.length, sources: found.sources },
      };
    } catch (err) {
      errors.push(`provider discovery: ${String(err)}`);
    }
  }

  const mints = [...sources.keys()].slice(0, maxTokens);
  result.discovered = mints.length;

  if (mints.length === 0) {
    errors.push('No Solana tokens discovered from DexScreener or Jupiter');
    result.finishedAt = now().toISOString();
    writeJobState(db, { lastScanAt: result.finishedAt, status: 'error', reason: errors[0] });
    logger.warn('scanner', 'Scan found no tokens', { errors });
    return result;
  }

  // --- 2. Prices ------------------------------------------------------------
  let pairs: Awaited<ReturnType<DexScreenerClient['pairsForMints']>> = [];
  try {
    pairs = await market.pairsForMints(mints);
  } catch (err) {
    errors.push(`token pairs: ${String(err)}`);
    result.finishedAt = now().toISOString();
    writeJobState(db, { lastScanAt: result.finishedAt, status: 'error', reason: String(err) });
    logger.error('scanner', 'Price fetch failed, scan aborted', { error: String(err) });
    return result;
  }

  const nowMs = now().getTime();
  const prepared: { mint: string; pair: NormalizedPair }[] = [];
  // "17/40 priced" alone reads like a fault; keep the reason beside the number.
  const unpriced = { noPair: 0, unusable: 0 };
  for (const mint of mints) {
    const pair = pickBestPair(pairs, mint, nowMs);
    if (!pair) {
      if (pairs.some((x) => x.chainId === 'solana' && x.baseToken.address === mint)) unpriced.unusable += 1;
      else unpriced.noPair += 1;
      continue;
    }
    if (pair.boostActive === null && boostAmounts.has(mint)) pair.boostActive = boostAmounts.get(mint)!;
    prepared.push({ mint, pair });
  }
  result.priced = prepared.length;
  result.unpriced = unpriced;

  // --- 2b. Primary price: Jupiter ------------------------------------------------
  // DexScreener discovered and described these pairs; the price a decision is priced on comes
  // from Jupiter (one batched call, shared request gate, 15 s cache). A mint Jupiter cannot
  // answer keeps its fresh DexScreener price, labelled as such on the pair and in the decision
  // record — the fallback is visible, never silent. The DexScreener figure is kept alongside
  // so the cross-provider conflict check below still compares two different sources.
  const priceSource = deps.prices === undefined ? getPriceSource() : deps.prices;
  if (priceSource && prepared.length > 0) {
    const capturedAt = now().toISOString();
    const fresh = new Map(prepared.map(({ mint, pair }) => [mint, { priceUsd: pair.priceUsd, at: capturedAt }]));
    try {
      const resolved = await priceSource.prices(prepared.map(({ mint }) => mint), fresh);
      for (const { mint, pair } of prepared) {
        pair.dexscreenerPriceUsd = pair.priceUsd;
        const priced = resolved.get(mint);
        if (priced) {
          pair.priceUsd = priced.priceUsd;
          pair.priceSource = priced.source;
          pair.priceAt = priced.at;
        } else {
          pair.priceSource = 'dexscreener';
          pair.priceAt = capturedAt;
        }
      }
      const fallbacks = prepared.filter(({ pair }) => pair.priceSource === 'dexscreener').length;
      if (fallbacks > 0) {
        logger.info('scanner', 'Jupiter did not price every candidate; fresh DexScreener price used and labelled', {
          jupiter: prepared.length - fallbacks,
          dexscreenerFallback: fallbacks,
        });
      }
    } catch (err) {
      // The price source already falls back internally; this is belt and braces so a pricing
      // surprise can never abort a scan that DexScreener already priced.
      for (const { pair } of prepared) {
        pair.dexscreenerPriceUsd = pair.priceUsd;
        pair.priceSource = 'dexscreener';
        pair.priceAt = capturedAt;
      }
      logger.warn('scanner', 'Jupiter pricing failed; DexScreener prices kept and labelled', { error: String(err) });
    }
  }

  // --- 3. Persist tokens + pairs + snapshots --------------------------------
  const persist = db.transaction((items: { mint: string; pair: NormalizedPair }[]) => {
    const upsertToken = db.prepare(`
      INSERT INTO tokens (mint, symbol, name, chain_id, image_url, website_url, first_seen_at, last_seen_at, source, metadata_json)
      VALUES (@mint, @symbol, @name, 'solana', @image, @website, @ts, @ts, @source, @meta)
      ON CONFLICT(mint) DO UPDATE SET
        symbol = COALESCE(excluded.symbol, tokens.symbol),
        name = COALESCE(excluded.name, tokens.name),
        image_url = COALESCE(excluded.image_url, tokens.image_url),
        website_url = COALESCE(excluded.website_url, tokens.website_url),
        last_seen_at = excluded.last_seen_at,
        source = excluded.source,
        metadata_json = excluded.metadata_json
    `);
    const upsertPair = db.prepare(`
      INSERT INTO token_pairs (pair_address, token_mint, dex_id, quote_mint, quote_symbol, pair_created_at,
        price_usd, liquidity_usd, fdv_usd, market_cap_usd, url, updated_at)
      VALUES (@pairAddress, @tokenMint, @dexId, @quoteMint, @quoteSymbol, @pairCreatedAt,
        @priceUsd, @liquidityUsd, @fdvUsd, @marketCapUsd, @url, @ts)
      ON CONFLICT(pair_address) DO UPDATE SET
        price_usd = excluded.price_usd, liquidity_usd = excluded.liquidity_usd,
        fdv_usd = excluded.fdv_usd, market_cap_usd = excluded.market_cap_usd,
        dex_id = excluded.dex_id, updated_at = excluded.updated_at
    `);
    const insertSnapshot = db.prepare(`
      INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, fdv_usd,
        market_cap_usd, vol_m5_usd, vol_h1_usd, vol_h6_usd, vol_h24_usd, chg_m5_pct, chg_h1_pct, chg_h6_pct,
        chg_h24_pct, buys_m5, sells_m5, buys_h1, sells_h1, buys_h6, sells_h6, buys_h24, sells_h24,
        boost_active, pair_age_minutes)
      VALUES (@pairAddress, @tokenMint, @ts, @priceUsd, @liquidityUsd, @fdvUsd, @marketCapUsd, @volM5, @volH1,
        @volH6, @volH24, @chgM5, @chgH1, @chgH6, @chgH24, @buysM5, @sellsM5, @buysH1, @sellsH1, @buysH6, @sellsH6,
        @buysH24, @sellsH24, @boostActive, @pairAgeMinutes)
    `);

    for (const { mint, pair } of items) {
      const src = [...(sources.get(mint) ?? new Set<string>())].join(',');
      upsertToken.run({
        mint,
        symbol: pair.symbol,
        name: pair.name,
        image: icons.get(mint) ?? pair.imageUrl,
        website: pair.websiteUrl,
        ts: now().toISOString(),
        source: src || 'dexscreener',
        meta: JSON.stringify({ sources: [...(sources.get(mint) ?? [])] }),
      });
      upsertPair.run({ ...pair, ts: now().toISOString() });
      insertSnapshot.run({ ...pair, ts: now().toISOString() });
    }
  });
  persist(prepared);

  // --- 4. Preliminary score, then security enrichment on the best candidates --
  const prelim = prepared
    .map(({ mint, pair }) => ({ mint, pair, prelimScore: scoreToken({ pair, security: null }) }))
    .sort((a, b) => b.prelimScore.total - a.prelimScore.total)
    .slice(0, enrichLimit);

  // One guard set for the whole cycle: the early holder phase and the final
  // lane guard share the RugCheck queue and its 6-hour per-mint cache, so a
  // candidate measured early is never fetched twice.
  const guards: ScannerGuards | null =
    deps.guards === undefined
      ? { rugcheck: createRugCheckClient({ db }), tracker: createSolanaTrackerClient({ db }), narrative: createNarrativeClient({ db }) }
      : deps.guards;
  const provider = deps.securityProvider ?? defaultSecurityProvider;
  const security = new Map<string, SecurityFacts | null>();
  await Promise.all(
    prelim.map(async ({ mint }) => {
      try {
        security.set(mint, await provider(mint));
      } catch {
        security.set(mint, null);
      }
    }),
  );

  // --- 4a2. Holders without a key: RugCheck fills what the RPC could not --
  {
    const startedMs = Date.now();
    let calls = 0;
    let filled = 0;
    let skippedForBudget = 0;
    if (guards) {
      const minLiquidity = Number(settings.min_liquidity_usd ?? 25_000);
      for (const { mint, pair, prelimScore } of prelim) {
        const sec = security.get(mint) ?? null;
        if (!needsRugCheckHolders(sec, pair, prelimScore.coverage, minLiquidity)) continue;
        if (Date.now() - startedMs > HOLDER_FALLBACK_BUDGET_MS) {
          skippedForBudget += 1;
          continue;
        }
        calls += 1;
        const rug = await guards.rugcheck.check(mint, sec).catch(() => null);
        // Only a real report counts as holder data. The RPC-fallback verdict
        // merely echoes the security facts we already have (top10 null), and
        // a dirty report's concentration is still a measurement — the lane
        // guard refuses the token later with the number on the record.
        if (rug && rug.source === 'rugcheck' && rug.top10NonProgramPct !== null && sec) {
          security.set(mint, {
            ...sec,
            top10HolderPct: rug.top10NonProgramPct,
            top1HolderPct: rug.top1NonProgramPct ?? sec.top1HolderPct,
            holderSource: 'rugcheck',
            holderAsOf: rug.checkedAt,
            totalHolders: rug.totalHolders ?? null,
          });
          filled += 1;
        }
      }
    }
    const values = [...security.values()];
    result.holders = {
      rpc: values.filter((s) => s?.top10HolderPct !== null && s?.top10HolderPct !== undefined && s.holderSource !== 'rugcheck').length,
      rugcheck: values.filter((s) => s?.holderSource === 'rugcheck').length,
      missing: values.filter((s) => !s || s.top10HolderPct === null).length,
      rugcheckCalls: calls,
      rugcheckMs: Date.now() - startedMs,
    };
    if (calls > 0) {
      logger.info('security', 'Holder concentration from the keyless RugCheck report where the RPC could not answer', {
        calls,
        filled,
        skippedForBudget,
        ms: result.holders.rugcheckMs,
        rpc: result.holders.rpc,
        missing: result.holders.missing,
      });
    }
  }

  // --- 4c. Jupiter intelligence: evidence on the decision, never a signal -----------
  // The overview/volume/holder/trader facts are attached to the decision record and used to
  // record provider conflicts. They cannot raise a score or approve a trade; the only thing they
  // can do to a decision is hold an approved BUY when liquidity or price disagrees severely
  // between providers (Phase 9: uncertain critical data means WAIT).
  const intelByMint = new Map<string, CandidateIntel>();
  if (intel) {
    await Promise.all(
      prelim.map(async ({ mint, pair }, index) => {
        try {
          const candidate = await intel.analyse(
            mint,
            {
              // Conflict checks compare DexScreener against Jupiter, so the internal side is
              // the pre-overlay DexScreener price, not the Jupiter price now on the pair.
              priceUsd: pair.dexscreenerPriceUsd ?? pair.priceUsd,
              liquidityUsd: pair.liquidityUsd,
              volumeH24Usd: pair.volH24,
              top10HolderPct: security.get(mint)?.top10HolderPct ?? null,
            },
            { holders: index < INTELLIGENCE_DEEP_LIMIT, traders: index < INTELLIGENCE_TRADER_LIMIT },
          );
          intelByMint.set(mint, candidate);
        } catch (err) {
          errors.push(`market intel ${mint.slice(0, 8)}: ${String(err)}`);
        }
      }),
    );
    const values = [...intelByMint.values()];
    const withOverview = values.filter((v) => v.overview !== null).length;
    const flags: Record<string, number> = {};
    for (const v of values) for (const flag of v.volume?.flags ?? []) flags[flag] = (flags[flag] ?? 0) + 1;
    result.intel = {
      available: withOverview,
      unavailable: prelim.length - withOverview,
      conflicts: values.reduce((n, v) => n + v.conflicts.filter((c) => c.recorded).length, 0),
      uncertain: values.filter((v) => v.uncertainMetrics.length > 0).length,
      blockedBuys: 0,
      flags,
      discovery: result.intel?.discovery,
    };
    if (result.intel.conflicts > 0) {
      logger.warn('intel', 'Jupiter disagreed with an internal source; conflicts recorded in the risk ledger', {
        conflicts: result.intel.conflicts,
        uncertain: result.intel.uncertain,
      });
    }
  }

  // --- 4b. Smart money: real wallet activity, never a balance-based guess ----
  // Candidates are the holder wallets alone since the Birdeye removal (11 Dec 2026): Jupiter
  // publishes no per-token top-trader list, so the extra wallet candidates Birdeye used to add
  // are gone. The signal itself is unchanged — Helius transfer history — but it can be
  // unavailable for a token whose holders alone show no tracked activity, and then the score
  // simply carries no smart-money weight (see docs/COMMUNITY-CORE.md).
  const smartMoneyProvider = deps.smartMoney === null ? null : (deps.smartMoney ?? defaultSmartMoneyProvider);
  const smartMoney = new Map<string, SmartMoneySignal | null>();
  if (smartMoneyProvider) {
    await Promise.all(
      prelim.map(async ({ mint }) => {
        try {
          smartMoney.set(mint, await smartMoneyProvider(mint));
        } catch {
          smartMoney.set(mint, null);
        }
      }),
    );
  }
  result.smartMoney = {
    available: [...smartMoney.values()].filter((s) => s !== null).length,
    missing: prelim.length - [...smartMoney.values()].filter((s) => s !== null).length,
  };
  if (result.smartMoney.missing > 0) {
    logger.info('intelligence', 'Smart-money signal unavailable for part of the cycle — those scores stay uncapped by it, not credited by it', {
      missing: result.smartMoney.missing,
      analysed: result.smartMoney.available,
      helius: process.env.HELIUS_API_KEY ? 'configured' : 'not configured',
    });
  }

  // --- 5. Risk + decision + persistence ------------------------------------
  const securityValues = [...security.values()];
  const missingHolders = securityValues.filter((s) => s && s.top10HolderPct === null).length;
  const cooldowns = rpcCooldowns();
  if (missingHolders > 0) {
    const limited = Object.keys(cooldowns).length > 0;
    const message =
      'Neither the RPC nor the keyless RugCheck report produced a holder sample for them this cycle ' +
      '(a candidate below the liquidity floor, with a live authority, or without enough other data ' +
      'to reach the coverage gate is not sent to RugCheck early). An own SOLANA_RPC_URL that allows ' +
      'getTokenLargestAccounts makes holder data minutes-fresh instead of report-cached; it is an ' +
      'upgrade, not a requirement.' +
      (limited ? ` RPC method(s) rate-limited: ${Object.keys(cooldowns).join(', ')}.` : '');
    logger[limited ? 'warn' : 'info'](
      'security',
      `Holder concentration unavailable for ${missingHolders}/${securityValues.length} tokens from either source — those scores stay capped and no BUY is approved without it`,
      { cooldowns, fix: message },
    );
    const hourAgo = new Date(nowMs - 3_600_000).toISOString();
    const existing = db
      .prepare(`SELECT 1 FROM risk_events WHERE code = 'RPC_HOLDER_DATA' AND created_at > ? LIMIT 1`)
      .get(hourAgo);
    if (!existing) {
      db.prepare(
        `INSERT INTO risk_events (created_at, severity, code, token_mint, message, meta_json)
         VALUES (?, 'MEDIUM', 'RPC_HOLDER_DATA', NULL, ?, ?)`,
      ).run(
        now().toISOString(),
        `Holder concentration could not be read for ${missingHolders} token(s) from either source, so their scores are capped and no BUY is approved for them. ${message}`,
        JSON.stringify({ cooldowns }),
      );
    }
  }
  const liveSession = activeLiveSession(db);
  const runKind = liveSession ? 'live' as const : 'paper' as const;
  const capital = liveSession ? buildLiveCapitalContext(db, settings, liveSession) : buildCapitalContext(db, settings);
  const sessionConfig = activeSessionConfig(db, runKind);
  const ticketed = (sessionConfig?.config ?? []).filter((c) => c.settings);
  // A 2.0 ticket governs slots and size; the old global caps would otherwise
  // refuse candidates the ticket explicitly has room for (15 slots vs 4).
  const decisionSettings = (ticketed.length
    ? {
        ...settings,
        max_open_positions: ticketed.reduce((sum, c) => sum + c.settings!.maxPositions, 0),
        max_position_usd: Math.max(...ticketed.map((c) => c.settings!.sizeUsd)),
        max_position_pct: 100,
        max_portfolio_exposure_pct: 100,
      }
    : settings) as unknown as DecisionSettings;
  const season = deps.season ?? (await refreshSeason(db, market, now()));
  const riskSettings = settings as unknown as Parameters<typeof assessRisk>[0]['settings'];

  const insertScore = db.prepare(`
    INSERT INTO token_scores (token_mint, pair_address, scored_at, total_score, band, coverage, confounded, risk_level, risk_score, components_json, reasons_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertDecision = db.prepare(`
    INSERT INTO ai_decisions (created_at, token_mint, pair_address, symbol, action, status, confidence, price_usd,
      token_score, risk_level, risk_score, strategy_key, proposed_position_usd, net_return_estimate_pct,
      entry_json, exit_json, market_json, reasoning, model_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRiskEvent = db.prepare(`
    INSERT INTO risk_events (created_at, severity, code, token_mint, message, meta_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const recentRisk = db.prepare(
    `SELECT 1 FROM risk_events WHERE token_mint = ? AND code = ? AND created_at > ? LIMIT 1`,
  );

  const scanned: ScannedToken[] = [];
  const buyCandidates: {
    decisionId: number;
    mint: string;
    pair: NormalizedPair;
    symbol: string | null;
    strategyKey: string | null;
    desiredUsd: number;
    score: ScoreResult;
    behaviour: Behaviour;
    security: SecurityFacts | null;
    lane?: string;
    signals?: Record<string, unknown>;
  }[] = [];
  const behaviourByMint = new Map<string, Behaviour>();
  const record = db.transaction(() => {
    for (const { mint, pair, prelimScore } of prelim) {
      const sec = security.get(mint) ?? null;
      const candidateIntel = intelByMint.get(mint) ?? null;
      const score = scoreToken({ pair, security: sec, smartMoney: smartMoney.get(mint) ?? null });
      const risk = assessRisk({
        pair,
        security: sec,
        scoreCoverage: score.coverage,
        score: score.total,
        tradeUsd: Number(settings.max_position_usd ?? 75),
        settings: riskSettings,
      });
      const behaviour = analyseBehaviour(pair, candidateIntel?.overview?.uniqueWallets24h ?? null);
      behaviourByMint.set(mint, behaviour);
      let decision = decide({ pair, score, risk, capital, settings: decisionSettings });
      // Intelligence can hold a BUY, never create one: severe disagreement on price or liquidity means
      // the trade would be sized and priced on data two sources cannot agree about. WAIT is the
      // safe action; the conflict row in the risk ledger says why.
      if (decision.action === 'BUY' && candidateIntel && candidateIntel.blockers.length > 0) {
        result.intel!.blockedBuys += 1;
        decision = {
          ...decision,
          action: 'WAIT',
          status: 'blocked',
          reasoning: `${decision.reasoning} Held: ${candidateIntel.blockers.join(', ')} — Jupiter and DexScreener disagree on a critical metric, so the trade waits until it is resolved.`,
          checks: [
            ...decision.checks,
            { step: 'intel_conflict', passed: false, detail: candidateIntel.blockers.join(',') },
          ],
        };
        logger.warn('intel', 'BUY held: provider disagreement on price/liquidity', {
          mint,
          symbol: pair.symbol,
          blockers: candidateIntel.blockers,
        });
      }

      insertScore.run(
        mint,
        pair.pairAddress,
        now().toISOString(),
        score.total,
        score.band,
        score.coverage,
        score.capped ? 1 : 0,
        risk.level,
        risk.safetyScore,
        JSON.stringify(score.components),
        JSON.stringify([...score.reasons, ...risk.reasons.map((r) => r.message)]),
      );
      const decisionRes = insertDecision.run(
        now().toISOString(),
        mint,
        pair.pairAddress,
        pair.symbol,
        decision.action,
        decision.status,
        decision.confidence,
        pair.priceUsd,
        score.total,
        risk.level,
        risk.safetyScore,
        decision.strategyKey,
        decision.proposedPositionUsd,
        decision.netReturnEstimatePct,
        JSON.stringify(decision.entry),
        JSON.stringify(decision.exit),
        JSON.stringify({
          priceUsd: pair.priceUsd,
          liquidityUsd: pair.liquidityUsd,
          volH24: pair.volH24,
          chgH1: pair.chgH1,
          chgM5: pair.chgM5,
          buysH1: pair.buysH1,
          sellsH1: pair.sellsH1,
          pairAgeMinutes: pair.pairAgeMinutes,
          checks: decision.checks,
          behaviour: { pattern: behaviour.pattern, pressureScore: behaviour.pressureScore, buyRatios: behaviour.buyRatios, volumeAcceleration: behaviour.volumeAcceleration, boosted: behaviour.boosted, wash: behaviour.wash },
          season: { label: season.label, solChangeH24: season.solChangeH24, caution: season.caution },
          holderSource: sec?.holderSource ?? null,
          holderAsOf: sec?.holderAsOf ?? null,
          top10HolderPct: sec?.top10HolderPct ?? null,
          totalHolders: sec?.totalHolders ?? null,
          priceSource: pair.priceSource ?? 'dexscreener',
          priceAt: pair.priceAt ?? null,
          dexscreenerPriceUsd: pair.dexscreenerPriceUsd ?? pair.priceUsd,
          // Evidence, not a signal: what the intelligence layer saw and where it disagreed.
          intel: candidateIntel
            ? {
                overview: candidateIntel.overview
                  ? {
                      priceUsd: candidateIntel.overview.priceUsd,
                      liquidityUsd: candidateIntel.overview.liquidityUsd,
                      marketCapUsd: candidateIntel.overview.marketCapUsd,
                      holderCount: candidateIntel.overview.holderCount,
                      trades24h: candidateIntel.overview.trades24h,
                      uniqueWallets24h: candidateIntel.overview.uniqueWallets24h,
                    }
                  : null,
                volume: candidateIntel.volume ? { flags: candidateIntel.volume.flags, summary: candidateIntel.volume.summary } : null,
                holders: candidateIntel.holders
                  ? {
                      externalTop10Pct: candidateIntel.holders.externalTop10Pct,
                      internalTop10Pct: candidateIntel.holders.internalTop10Pct,
                      agrees: candidateIntel.holders.agrees,
                      trend: candidateIntel.holders.trend.verdict,
                    }
                  : null,
                traders: candidateIntel.traders
                  ? { available: candidateIntel.traders.available, wallets: candidateIntel.traders.wallets.length }
                  : null,
                uncertainMetrics: candidateIntel.uncertainMetrics,
                blockers: candidateIntel.blockers,
              }
            : null,
        }),
        decision.reasoning,
        'rule-engine-v1',
      );
      const decisionId = Number(decisionRes.lastInsertRowid);

      for (const r of risk.reasons) {
        if (r.level !== 'CRITICAL' && r.level !== 'HIGH') continue;
        const hourAgo = new Date(nowMs - 3_600_000).toISOString();
        if (recentRisk.get(mint, r.code, hourAgo)) continue;
        insertRiskEvent.run(now().toISOString(), r.level, r.code, mint, r.message, JSON.stringify({ symbol: pair.symbol }));
      }

      if (decision.action === 'BUY') {
        result.decisions.buy += 1;
        buyCandidates.push({
          decisionId,
          mint,
          pair,
          symbol: pair.symbol,
          strategyKey: decision.strategyKey,
          desiredUsd: decision.proposedPositionUsd,
          score,
          behaviour,
          security: sec,
        });
      } else if (decision.action === 'REJECT') result.decisions.reject += 1;
      else result.decisions.wait += 1;

      scanned.push({ mint, symbol: pair.symbol, pair, score, security: sec, risk, decision, intel: candidateIntel });
    }
  });
  record();

  // --- 5a. Session strategy filter ------------------------------------------
  // Only strategies selected for the running paper session may trade. A legacy session that
  // recorded no selection returns null and keeps its previous behaviour; a configured session
  // never places an order for an unselected strategy, and the decision is downgraded to WAIT so
  // the record states why nothing happened rather than pretending the signal was never made.
  const sessionStrategies = activeStrategyKeys(db, runKind);
  if (sessionStrategies !== null) {
    for (let i = buyCandidates.length - 1; i >= 0; i -= 1) {
      const candidate = buyCandidates[i]!;
      if (candidate.strategyKey !== null && sessionStrategies.has(candidate.strategyKey)) continue;
      buyCandidates.splice(i, 1);
      result.decisions.buy -= 1;
      result.decisions.wait += 1;
      const label = candidate.strategyKey ?? 'unattributed';
      db.prepare('UPDATE ai_decisions SET action = ?, reasoning = ? WHERE id = ?').run(
        'WAIT',
        `Strategy ${label} is not selected for this ${runKind} session; no order was placed. Stop the session and start a new one with this strategy selected to trade it.`,
        candidate.decisionId,
      );
      result.blocked.push(`${candidate.symbol ?? candidate.mint}: strategy ${label} not selected`);
    }
  }

  // --- 5a2. DEX AI 2.0 lanes: pattern veto, guards, season, shadow ---------
  // Only candidates the whole existing gate stack approved reach the tracker
  // and narrative guards; RugCheck may already have measured holders for a
  // plausible candidate in 4a2, and the shared cache makes this call free. A refusal here
  // downgrades the decision to WAIT with the reason on the record and keeps the
  // coin in shadow mode; an approval stamps lane + the full signal bundle.
  {
    const threshold = Number(settings.buy_score_threshold ?? 72);
    const sessionId = liveSession?.id ?? activeSessionId(db);
    for (let i = buyCandidates.length - 1; i >= 0; i -= 1) {
      const c = buyCandidates[i]!;
      const ticket = ticketSettingsFor(db, c.strategyKey, runKind);
      const baseSignals: Record<string, unknown> = {
        score: c.score.total,
        scoreBand: c.score.band,
        coverage: c.score.coverage,
        components: c.score.components,
        pattern: c.behaviour.pattern,
        patternEvidence: c.behaviour.evidence,
        pressureScore: c.behaviour.pressureScore,
        pressureLabel: c.behaviour.pressureLabel,
        buyRatios: c.behaviour.buyRatios,
        volumeAcceleration: c.behaviour.volumeAcceleration,
        boosted: c.behaviour.boosted,
        boostActive: c.behaviour.boostActive,
        wash: c.behaviour.wash,
        season: { label: season.label, solChangeH24: season.solChangeH24, caution: season.caution },
        threshold,
        holderSource: c.security?.holderSource ?? null,
        holderAsOf: c.security?.holderAsOf ?? null,
        top10HolderPct: c.security?.top10HolderPct ?? null,
        totalHolders: c.security?.totalHolders ?? null,
      };
      const refuse = (code: string, reason: string, signals: Record<string, unknown>) => {
        buyCandidates.splice(i, 1);
        result.decisions.buy -= 1;
        result.decisions.wait += 1;
        db.prepare('UPDATE ai_decisions SET action = ?, status = ?, reasoning = ?, signals_json = ? WHERE id = ?').run(
          'WAIT', 'blocked', `Gate 2.0 rejected it: ${reason}`, JSON.stringify({ ...signals, refusal: code }), c.decisionId,
        );
        recordShadow(db, {
          mint: c.mint, pairAddress: c.pair.pairAddress, symbol: c.symbol, strategyKey: c.strategyKey,
          reason: code, priceUsd: c.pair.priceUsd, score: c.score.total, signals,
        }, now());
        result.blocked.push(`${c.symbol ?? c.mint}: ${reason}`);
      };

      if (inCooldown(lastClosedAt(db, c.mint, undefined, runKind), COOLDOWN_MINUTES.score, now())) {
        refuse('cooldown', `this mint was just closed; score-lane cooldown of ${COOLDOWN_MINUTES.score} minutes`, baseSignals);
        continue;
      }
      if (ticket && sessionId && c.strategyKey && strategyOpenCount(db, sessionId, c.strategyKey, runKind) >= ticket.maxPositions) {
        refuse('slot_penuh', `${c.strategyKey} slots are full (${ticket.maxPositions})`, baseSignals);
        continue;
      }
      // Cheap refusals first: a veto pattern or a low score never spends a guard call.
      const pre = decideLane({ score: c.score.total, threshold, behaviour: c.behaviour, caution: season.caution, rugState: 'clean', trackerState: 'unavailable' });
      if (!pre.lane) { // pre-check assumed a clean guard, so any refusal here is final
        refuse(pre.refusalCode ?? 'gerbang', pre.reasons.join('; '), baseSignals);
        continue;
      }
      const rug = guards ? await guards.rugcheck.check(c.mint, c.security) : null;
      const tracker = guards && rug && rug.state !== 'dirty' && rug.state !== 'unknown' ? await guards.tracker.check(c.mint) : null;
      const verdict = decideLane({
        score: c.score.total, threshold, behaviour: c.behaviour, caution: season.caution,
        rugState: rug?.state ?? 'unknown', trackerState: tracker?.state ?? 'unavailable',
      });
      const signals: Record<string, unknown> = {
        ...baseSignals,
        rugcheck: rug,
        solanaTracker: tracker,
        lane: verdict.lane,
        laneReasons: verdict.reasons,
      };
      if (!verdict.lane) {
        refuse(verdict.refusalCode ?? 'gerbang', verdict.reasons.join('; '), signals);
        continue;
      }
      // Narrative is recorded only, after every gate, and never for P6.
      signals.narrative = guards ? await guards.narrative.look(c.mint, c.symbol) : null;
      signals.story =
        `${c.symbol ?? c.mint.slice(0, 6)} caught by the ${verdict.lane === 'istimewa' ? 'Elite' : 'Trial'} lane: ` +
        `score ${c.score.total}, ${patternLabel(c.behaviour.pattern).toLowerCase()} pattern, ` +
        `buy pressure ${c.behaviour.pressureScore ?? 'unknown'}, guard ${rug?.state === 'clean' ? 'clean' : 'through on on-chain facts'}` +
        `${season.caution ? ', in a caution season' : ''}.`;
      c.lane = verdict.lane;
      c.signals = signals;
      c.desiredUsd = Math.round((ticket ? ticket.sizeUsd : c.desiredUsd) * verdict.sizeFactor * 100) / 100;
      db.prepare('UPDATE ai_decisions SET lane = ?, signals_json = ?, proposed_position_usd = ? WHERE id = ?').run(
        verdict.lane, JSON.stringify(signals), c.desiredUsd, c.decisionId,
      );
    }
    // Near misses the first gate stack refused are shadow-tracked too, cheaply.
    for (const s of scanned) {
      if (s.decision.action === 'BUY' || s.score.total < 60) continue;
      const behaviour = behaviourByMint.get(s.mint);
      recordShadow(db, {
        mint: s.mint, pairAddress: s.pair.pairAddress, symbol: s.symbol,
        strategyKey: s.decision.strategyKey, reason: 'gerbang_awal',
        priceUsd: s.pair.priceUsd, score: s.score.total,
        signals: behaviour ? { pattern: behaviour.pattern, pressureScore: behaviour.pressureScore, buyRatios: behaviour.buyRatios, wash: behaviour.wash } : null,
      }, now());
    }
    try {
      updateShadowOutcomes(db, now());
    } catch (err) {
      logger.warn('scanner', 'Shadow outcome update failed; scan continues', { error: String(err) });
    }
  }

  // --- 5b. Chart Intelligence annotation (additive) ------------------------
  // The chart engine only annotates. It runs for the already-approved BUYs plus the strongest
  // WAITs, capped, so a scan never spends the whole OHLCV rate limit on one cycle.
  const chartGate = normaliseGate(settings.chart_gate);
  if (deps.chart && chartGate !== 'off') {
    const cap = Math.max(1, Math.min(8, Number(settings.chart_annotation_limit ?? 4)));
    const candidates = [
      ...buyCandidates.map((c) => c.mint),
      ...scanned
        .filter((s) => s.decision.action !== 'BUY')
        .sort((a, b) => b.score.total - a.score.total)
        .map((s) => s.mint),
    ].slice(0, cap);

    for (const mint of candidates) {
      try {
        const annotation = await deps.chart.annotate(mint);
        if (!annotation) continue;
        result.chart.push({ mint, ...annotation });
        const gate = chartGateDecision(chartGate, annotation);
        if (gate.block) {
          const idx = buyCandidates.findIndex((c) => c.mint === mint);
          if (idx >= 0) {
            const [blocked] = buyCandidates.splice(idx, 1);
            result.decisions.buy -= 1;
            result.decisions.wait += 1;
            const symbol = blocked?.symbol ?? mint;
            result.blocked.push(`${symbol}: ${gate.reason}`);
            logger.info('chart', 'Chart gate downgraded a BUY to WATCH', { symbol, classification: annotation.classification, disagreements: annotation.disagreements });
            db.prepare('UPDATE ai_decisions SET action = ?, reasoning = ? WHERE id = ?').run(
              'WAIT',
              `Chart gate ${annotation.classification}: ${annotation.summary} Existing strategy approved a BUY; the chart engine does not authorise it.`,
              blocked?.decisionId ?? 0,
            );
          }
        }
      } catch (err) {
        logger.warn('chart', 'Chart annotation failed; decision left unchanged', { mint, error: String(err) });
      }
    }
  }

  // --- 6. Execution: approved BUYs become positions, once each ---------------
  // A running live session routes the very same approved candidates to the
  // live engine (real SOL); otherwise paper, and only in paper mode.
  const tradingMode = String(settings.trading_mode ?? 'paper');
  const breakerBlock = tradingBlock(db);
  if (!deps.skipExecution && liveSession && buyCandidates.length > 0) {
    if (breakerBlock.blocked) {
      for (const c of buyCandidates) {
        result.blocked.push(`${c.symbol ?? c.mint}: blocked by open breaker(s): ${breakerBlock.reasons.map((r) => r.key).join(', ')}`);
        recordFillBlock(db, c.decisionId, { code: 'TECHNICAL_GUARD', mode: 'live', detail: { breakers: breakerBlock.reasons } });
      }
    } else if (!deps.liveBuy) {
      for (const c of buyCandidates) {
        result.blocked.push(`${c.symbol ?? c.mint}: live session running but no live engine is wired; nothing was sent`);
        recordFillBlock(db, c.decisionId, { code: 'LIVE_ENGINE_MISSING', mode: 'live', detail: {} });
      }
      logger.error('scanner', 'Live session running without a live engine hook; approved buys were NOT executed');
    } else {
      buyCandidates.sort((a, b) => b.desiredUsd - a.desiredUsd || a.mint.localeCompare(b.mint));
      for (const c of buyCandidates) {
        if (c.pair.priceUsd === null || c.pair.priceUsd <= 0) {
          recordFillBlock(db, c.decisionId, { code: 'NO_REFERENCE_PRICE', mode: 'live', detail: { expectedPrice: c.pair.priceUsd } });
          continue;
        }
        const fill = await deps.liveBuy({
          tokenMint: c.mint, pairAddress: c.pair.pairAddress, symbol: c.symbol,
          strategyKey: c.strategyKey, decisionId: c.decisionId, desiredUsd: c.desiredUsd,
          expectedPrice: c.pair.priceUsd, liquidityUsd: c.pair.liquidityUsd,
          lane: c.lane ?? null, signals: c.signals ?? null,
        });
        if (fill.ok) result.executed += 1;
        else result.blocked.push(`${c.symbol ?? c.mint}: live ${fill.reason ?? 'not filled'}`);
      }
    }
  } else if (!deps.skipExecution && !liveSession && tradingMode === 'paper' && buyCandidates.length > 0) {
    if (breakerBlock.blocked) {
      const keys = breakerBlock.reasons.map((r) => r.key).join(', ');
      for (const c of buyCandidates) {
        result.blocked.push(`${c.symbol ?? c.mint}: blocked by open breaker(s): ${keys}`);
        recordFillBlock(db, c.decisionId, { code: 'TECHNICAL_GUARD', mode: 'paper', detail: { breakers: breakerBlock.reasons } });
      }
      logger.warn('scanner', 'New buys blocked by circuit breakers', {
        breakers: breakerBlock.reasons,
        candidates: buyCandidates.length,
      });
    } else {
    const quote = deps.quote === undefined ? createJupiterClient() : deps.quote;
    buyCandidates.sort((a, b) => b.desiredUsd - a.desiredUsd || a.mint.localeCompare(b.mint));
    for (const c of buyCandidates) {
      if (c.pair.priceUsd === null || c.pair.priceUsd <= 0) {
        recordFillBlock(db, c.decisionId, { code: 'NO_REFERENCE_PRICE', mode: 'paper', detail: { expectedPrice: c.pair.priceUsd } });
        continue;
      }
      const fill = await executePaperBuy(
        { db, settings, quote },
        {
          tokenMint: c.mint,
          pairAddress: c.pair.pairAddress,
          symbol: c.symbol,
          strategyKey: c.strategyKey,
          decisionId: c.decisionId,
          desiredUsd: c.desiredUsd,
          expectedPrice: c.pair.priceUsd,
          liquidityUsd: c.pair.liquidityUsd,
          lane: c.lane ?? null,
          signals: c.signals ?? null,
        },
      );
      if (fill.ok) {
        result.executed += 1;
        deps.notify?.('buy', buyNotificationText({ symbol: c.symbol, mint: c.mint }, fill));
      } else {
        result.blocked.push(`${c.symbol ?? c.mint}: ${fill.reason ?? 'not filled'}`);
      }
    }
    }
  } else if (buyCandidates.length > 0) {
    // Approved, but no executor was ever asked: say which of the two it was.
    for (const c of buyCandidates) {
      recordFillBlock(db, c.decisionId, deps.skipExecution
        ? { code: 'EXECUTION_SKIPPED', mode: null, detail: {} }
        : { code: 'MODE_NOT_PAPER', mode: null, detail: { mode: tradingMode } });
    }
  }

  result.scored = scanned.length;
  result.top = scanned.sort((a, b) => b.score.total - a.score.total).slice(0, 10);
  result.finishedAt = now().toISOString();

  writeJobState(db, {
    lastScanAt: result.finishedAt,
    status: errors.length ? 'degraded' : 'ok',
    discovered: result.discovered,
    priced: result.priced,
    unpriced: result.unpriced ?? null,
    scored: result.scored,
    decisions: result.decisions,
    errors,
  });

  logger.info('scanner', `Scan complete: ${result.priced}/${result.discovered} priced, ${result.decisions.buy} buy / ${result.decisions.wait} wait / ${result.decisions.reject} reject`, {
    errors: errors.length ? errors : undefined,
  });

  return result;
}

/**
 * Live capital as the decision engine sees it: the session budget in dollars
 * (at the SOL price the session started on — sizing itself reprices fresh in
 * the live engine), minus what open live positions already commit. Paper
 * cash, positions and P&L are invisible here, and vice versa.
 */
function buildLiveCapitalContext(db: Db, settings: Record<string, unknown>, session: NonNullable<ReturnType<typeof activeLiveSession>>): CapitalContext {
  const solPrice = session.sol_price_usd ?? 0;
  const budgetUsd = (Number(session.budget_sol_lamports) / 1e9) * solPrice;
  const open = db.prepare(`SELECT token_mint, cost_basis_usd FROM positions WHERE state = 'open' AND mode = 'live'`).all() as { token_mint: string; cost_basis_usd: number }[];
  const invested = open.reduce((sum, o) => sum + o.cost_basis_usd, 0);
  const today = new Date().toISOString().slice(0, 10);
  const daily = db.prepare(`SELECT COALESCE(SUM(net_pnl_usd), 0) AS pnl FROM trades WHERE mode = 'live' AND side = 'sell' AND substr(executed_at, 1, 10) = ?`).get(today) as { pnl: number };
  return {
    equityUsd: budgetUsd,
    cashUsd: Math.max(0, budgetUsd - invested),
    reservedUsd: 0,
    investedUsd: invested,
    openPositions: open.length,
    openPositionMints: open.map((o) => o.token_mint),
    dailyPnlUsd: daily.pnl,
    paused: settings.system_paused === true,
    liveEnabled: true,
  };
}

function buildCapitalContext(db: Db, settings: Record<string, unknown>): CapitalContext {
  const sessionId = activeSessionId(db);
  const ticketed = (activeSessionConfig(db)?.config ?? []).some((c) => c.settings);
  if (sessionId && ticketed) {
    // The ticket's wallet is the session ledger, not the legacy global row.
    const state = equityState(db, 'paper', sessionId);
    const open = db
      .prepare(`SELECT token_mint FROM positions WHERE state = 'open' AND mode = 'paper'`)
      .all() as { token_mint: string }[];
    const today = new Date().toISOString().slice(0, 10);
    const daily = db
      .prepare(`SELECT COALESCE(SUM(net_pnl_usd), 0) AS pnl FROM trades WHERE mode = 'paper' AND side = 'sell' AND substr(executed_at, 1, 10) = ? AND session_id = ?`)
      .get(today, sessionId) as { pnl: number };
    return {
      equityUsd: state.equityUsd,
      cashUsd: state.cashUsd,
      reservedUsd: 0,
      investedUsd: state.investedUsd,
      openPositions: state.openPositions,
      openPositionMints: open.map((o) => o.token_mint),
      dailyPnlUsd: daily.pnl,
      paused: settings.system_paused === true,
      liveEnabled: settings.live_trading_enabled === true,
    };
  }
  const p = portfolioSummary(db);
  const today = new Date().toISOString().slice(0, 10);
  const daily = db
    .prepare('SELECT realized_pnl_usd FROM daily_performance WHERE trading_day = ? AND mode = ?')
    .get(today, 'paper') as { realized_pnl_usd: number } | undefined;
  const open = db
    .prepare(`SELECT token_mint FROM positions WHERE state = 'open' AND mode = 'paper'`)
    .all() as { token_mint: string }[];

  return {
    equityUsd: p.equityUsd,
    cashUsd: p.cashUsd,
    reservedUsd: Number(settings.reserve_capital_usd ?? 0),
    investedUsd: p.investedUsd,
    openPositions: open.length,
    openPositionMints: open.map((o) => o.token_mint),
    dailyPnlUsd: daily?.realized_pnl_usd ?? 0,
    paused: settings.system_paused === true,
    liveEnabled: settings.live_trading_enabled === true,
  };
}

export function writeJobState(db: Db, value: Record<string, unknown>): void {
  db.prepare(
    `INSERT INTO job_state (key, value_json, updated_at) VALUES ('scanner', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(value), new Date().toISOString());
}

export function readJobState(db: Db): Record<string, unknown> | null {
  const row = db.prepare(`SELECT value_json FROM job_state WHERE key = 'scanner'`).get() as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as Record<string, unknown>;
  } catch {
    return null;
  }
}
