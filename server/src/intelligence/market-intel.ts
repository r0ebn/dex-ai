import type { Db } from '../db/client.js';
import { recordDataConflict, type DataConflict } from './conflicts.js';
import { compareMetric, type DiscoveryToken, type TokenOverview } from './overview.js';
import { getGeckoClient, type GeckoClient, type GeckoPool } from './market/geckoterminal.js';
import { getJupiterClient, type JupiterClient } from './market/jupiter.js';
import { getMarketRouter } from './market/registry.js';
import type { MarketRouter } from './market/router.js';
import type { MarketSnapshot } from './market/types.js';

/**
 * Market Intelligence composed from Jupiter (primary) and GeckoTerminal.
 *
 * Birdeye was removed entirely on 11 Dec 2026 (owner decision). What it used to contribute and
 * what replaced it is documented in docs/COMMUNITY-CORE.md; in short: discovery and overviews
 * were already Jupiter-first with Birdeye as a last resort, the holder cross-check now reads
 * Jupiter's audit figures against the RPC sample, and the 24 h top-trader wallet list has no
 * Jupiter equivalent, so smart-money candidates are the holder wallets alone.
 *
 * This layer only *describes* a candidate: it produces flags with the numbers behind them and
 * records disagreements between providers. It never scores, never sizes a position and never
 * returns BUY/WAIT — the Strategy Engine and the Risk Engine keep that authority (Phase 9).
 *
 * Every flag carries its evidence so the console can show why it fired, and every flag is
 * advisory: the scanner may attach it to a decision record, but no flag can authorise a trade.
 */

export interface VolumeSignal {
  trades24h: number | null;
  tradesChangePercent: number | null;
  /** buys / (buys + sells). 0.5 is balanced; below 0.42 is sell pressure. */
  buyShare: number | null;
  volumeToLiquidity: number | null;
  uniqueWallets24h: number | null;
  flags: string[];
  summary: string;
}

export interface AccumulationTrend {
  windowMinutes: number;
  top10DeltaPct: number | null;
  holderCountDelta: number | null;
  verdict: 'accumulating' | 'distributing' | 'flat' | 'insufficient-history';
}

export interface HolderCrossCheck {
  internalTop10Pct: number | null;
  /** Jupiter audit top-holders share, percent. A different sample than the RPC top-10, hence advisory. */
  externalTop10Pct: number | null;
  externalHolderCount: number | null;
  agrees: boolean | null;
  conflictRecorded: boolean;
  trend: AccumulationTrend;
  note: string;
}

/**
 * Kept in the candidate shape so decision records stay comparable across the Birdeye removal.
 * Always null now: Jupiter publishes no per-token trader wallet list, and inventing one from
 * balances would be exactly the guess this layer refuses to make.
 */
export interface TraderIntel {
  available: boolean;
  wallets: string[];
  /** Sum of reported 24h volume, USD. A measure of activity, not of skill. */
  volumeUsd: number | null;
  note: string;
}

export interface CandidateIntel {
  mint: string;
  overview: TokenOverview | null;
  overviewReason: string | null;
  volume: VolumeSignal | null;
  holders: HolderCrossCheck | null;
  traders: TraderIntel | null;
  conflicts: DataConflict[];
  /** Metrics where providers disagree unresolved: they must not be read as confirmed. */
  uncertainMetrics: string[];
  /**
   * Safety blockers raised by a severe cross-provider disagreement on a metric a BUY depends on.
   * The scanner downgrades an approved BUY to WAIT on these; they can only ever remove a trade.
   */
  blockers: string[];
  fetchedAt: string;
}

export interface IntelInternal {
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeH24Usd?: number | null;
  top10HolderPct?: number | null;
}

export interface AnalyseOptions {
  /** Cross-check holder concentration (one extra request). */
  holders?: boolean;
  /** Fetch 24h top traders for wallet candidates (one extra request, 15-min cache). */
  traders?: boolean;
}

export interface MarketIntel {
  readonly enabled: true;
  discover(limit: number): Promise<{ tokens: DiscoveryToken[]; sources: string[]; errors: string[]; sufficient: boolean }>;
  analyse(mint: string, internal: IntelInternal, opts?: AnalyseOptions): Promise<CandidateIntel>;
}

export interface IntelOptions {
  db: Db;
  now?: () => Date;
  /** Top-10 concentration disagreement, percentage points, that counts as a conflict. */
  holderTolerancePct?: number;
  /**
   * Capability router (Jupiter first, GeckoTerminal second). `null` disables overviews
   * entirely; omitted builds the default chain.
   */
  router?: MarketRouter | null;
  /** Jupiter client used for discovery fallback. `null` disables it; omitted uses the global one. */
  jupiter?: JupiterClient | null;
  /** GeckoTerminal client used for discovery when Jupiter cannot fill the universe. */
  gecko?: GeckoClient | null;
}

/**
 * Builds an overview from whatever the router could resolve. Every field keeps the source and
 * timestamp it arrived with in the snapshot; nothing is invented to fill a gap.
 */
export function overviewFromSnapshot(snapshot: MarketSnapshot, at: Date): TokenOverview | null {
  // A reading past its freshness budget is not a reading. Dropping it means an old quote cannot
  // inform a decision, and with every value dropped the caller gets no overview instead of a
  // stale one — the same rule the provider layer applies to missing data.
  const fresh = <T,>(sourced: { value: T | null; stale: boolean }): T | null => (sourced.value === null || sourced.stale ? null : sourced.value);
  const intel = fresh(snapshot.intelligence);
  const price = fresh(snapshot.price);
  const symbol = fresh(snapshot.symbol);
  const liquidity = fresh(snapshot.liquidity);
  const volume = fresh(snapshot.volume24h);
  if (price === null && symbol === null && liquidity === null && volume === null) return null;
  const provider = snapshot.price.source ?? snapshot.symbol.source ?? snapshot.liquidity.source ?? 'geckoterminal';
  const buys = intel?.buys24h ?? null;
  const sells = intel?.sells24h ?? null;
  return {
    source: provider,
    mint: snapshot.mint,
    symbol,
    name: fresh(snapshot.name),
    priceUsd: price,
    liquidityUsd: liquidity,
    marketCapUsd: fresh(snapshot.marketCap),
    fdvUsd: fresh(snapshot.fdv),
    holderCount: intel?.holderCount ?? null,
    topHoldersPercent: intel?.topHoldersPercent ?? null,
    uniqueWallets24h: intel?.uniqueWallets24h ?? null,
    trades24h: buys !== null && sells !== null ? buys + sells : null,
    trades24hChangePercent: null,
    buys24h: buys,
    sells24h: sells,
    volume24hUsd: volume,
    circulatingSupply: null,
    priceChange: { m5: null, m30: null, h1: null, h4: null, h24: null },
    fetchedAt: snapshot.fetchedAt ?? at.toISOString(),
  };
}

/** Builds an overview from whatever the router could resolve. */

/** Volume anomalies are derived from overview counts, never from a single price move. */
export function volumeSignal(overview: TokenOverview): VolumeSignal {
  const buys = overview.buys24h;
  const sells = overview.sells24h;
  const total = buys !== null && sells !== null ? buys + sells : null;
  const buyShare = buys !== null && total !== null && total > 0 ? Number((buys / total).toFixed(3)) : null;
  const volumeToLiquidity =
    overview.volume24hUsd !== null && overview.liquidityUsd !== null && overview.liquidityUsd > 0
      ? Number((overview.volume24hUsd / overview.liquidityUsd).toFixed(2))
      : null;

  const flags: string[] = [];
  const trades = overview.trades24h;
  const change = overview.trades24hChangePercent;
  if (trades !== null && trades >= 50 && change !== null && change >= 150) flags.push('volume-acceleration');
  if (buyShare !== null && buyShare < 0.42) flags.push('sell-pressure');
  if (overview.priceChange.h1 !== null && overview.priceChange.h1 <= -5 && change !== null && change >= 150) {
    flags.push('volume-price-divergence');
  }
  if (
    volumeToLiquidity !== null &&
    volumeToLiquidity >= 5 &&
    overview.uniqueWallets24h !== null &&
    overview.uniqueWallets24h < 50 &&
    (trades ?? 0) >= 100
  ) {
    flags.push('wash-trade-suspect');
  }
  if (overview.liquidityUsd !== null && overview.liquidityUsd < 15_000) flags.push('thin-liquidity');

  const parts: string[] = [];
  if (trades !== null) parts.push(`${trades} trades/24h`);
  if (change !== null) parts.push(`${change >= 0 ? '+' : ''}${change.toFixed(0)}% vs prior day`);
  if (buyShare !== null) parts.push(`buy share ${(buyShare * 100).toFixed(0)}%`);
  if (volumeToLiquidity !== null) parts.push(`volume/liquidity ${volumeToLiquidity}×`);
  if (overview.uniqueWallets24h !== null) parts.push(`${overview.uniqueWallets24h} unique wallets`);

  return {
    trades24h: trades,
    tradesChangePercent: change,
    buyShare,
    volumeToLiquidity,
    uniqueWallets24h: overview.uniqueWallets24h,
    flags,
    summary: parts.length > 0 ? parts.join(' · ') : 'no volume evidence reported',
  };
}

/** Process-lifetime holder samples for the accumulation trend (lost on restart, stated as such). */
const holderSamples = new Map<string, { atMs: number; top10: number | null; holders: number | null }>();
export const HOLDER_TREND_MIN_WINDOW_MS = 5 * 60_000;

export function recordHolderSample(mint: string, atMs: number, top10: number | null, holders: number | null): AccumulationTrend {
  const previous = holderSamples.get(mint);
  holderSamples.set(mint, { atMs, top10, holders });
  if (!previous) return { windowMinutes: 0, top10DeltaPct: null, holderCountDelta: null, verdict: 'insufficient-history' };
  const windowMs = atMs - previous.atMs;
  if (windowMs < HOLDER_TREND_MIN_WINDOW_MS) {
    return { windowMinutes: Math.round(windowMs / 60_000), top10DeltaPct: null, holderCountDelta: null, verdict: 'insufficient-history' };
  }
  const top10Delta = top10 !== null && previous.top10 !== null ? Number((top10 - previous.top10).toFixed(2)) : null;
  const holdersDelta = holders !== null && previous.holders !== null ? holders - previous.holders : null;
  let verdict: AccumulationTrend['verdict'] = 'flat';
  if (top10Delta !== null && top10Delta >= 1) verdict = 'accumulating';
  else if (top10Delta !== null && top10Delta <= -1) verdict = 'distributing';
  else if (holdersDelta !== null && holdersDelta <= -10) verdict = 'distributing';
  return { windowMinutes: Math.round(windowMs / 60_000), top10DeltaPct: top10Delta, holderCountDelta: holdersDelta, verdict };
}

export function clearHolderSamples(): void {
  holderSamples.clear();
}

export function createMarketIntel(opts: IntelOptions): MarketIntel | null {
  const jupiterClient = opts.jupiter === undefined ? getJupiterClient() : opts.jupiter;
  const router = opts.router === null ? null : (opts.router ?? getMarketRouter());
  if (!jupiterClient && !router) return null;
  const now = opts.now ?? (() => new Date());
  const holderTolerancePct = opts.holderTolerancePct ?? 10;

  return {
    enabled: true,

    async discover(limit) {
      const tokens: DiscoveryToken[] = [];
      const sources: string[] = [];
      const errors: string[] = [];
      const seen = new Set<string>();
      const addAll = (rows: DiscoveryToken[]) => {
        for (const row of rows) {
          if (seen.has(row.mint)) continue;
          seen.add(row.mint);
          tokens.push(row);
        }
      };
      const target = Math.max(3, Math.ceil(limit / 2));

      // 1. Jupiter: the primary discovery provider. Its trending endpoint returns price, liquidity
      // and volume with the candidate.
      const jupiter = opts.jupiter === undefined ? getJupiterClient() : opts.jupiter;
      if (jupiter) {
        try {
          const rows = await jupiter.trending(limit);
          const at = now().toISOString();
          addAll(
            rows.map((row) => ({
              source: 'jupiter-trending',
              mint: row.mint,
              symbol: row.symbol,
              name: row.name,
              priceUsd: row.priceUsd,
              liquidityUsd: row.liquidityUsd,
              marketCapUsd: row.marketCapUsd,
              volume24hUsd: row.volume24hUsd,
              volume24hChangePercent: null,
              price24hChangePercent: null,
              rank: null,
              fetchedAt: at,
            })),
          );
          if (rows.length > 0) sources.push('jupiter-trending');
          else errors.push('jupiter trending: no tokens returned');
        } catch (err) {
          errors.push(`jupiter trending: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        errors.push('jupiter trending: Jupiter client is disabled');
      }

      // 2. GeckoTerminal: network trending pools. Reached only when Jupiter left the universe
      // short, so a healthy Jupiter cycle never pays this call.
      if (tokens.length < target) {
        const gecko = opts.gecko === undefined ? getGeckoClient() : opts.gecko;
        if (gecko) {
          try {
            const pools = await gecko.trending(limit);
            const at = now().toISOString();
            const rows: DiscoveryToken[] = pools
              .filter((p): p is GeckoPool & { baseTokenId: string } => Boolean(p.baseTokenId))
              .map((p) => ({
                source: 'geckoterminal-trending',
                mint: p.baseTokenId,
                symbol: p.name.split('/')[0]?.trim() || null,
                name: null,
                priceUsd: p.tokenPriceUsd ?? (p.baseTokenId ? p.priceUsd : null),
                liquidityUsd: p.liquidityUsd,
                marketCapUsd: p.marketCapUsd,
                volume24hUsd: p.volume24hUsd,
                volume24hChangePercent: null,
                price24hChangePercent: p.priceChange24hPercent,
                rank: null,
                fetchedAt: at,
              }));
            addAll(rows);
            if (rows.length > 0) sources.push('geckoterminal-trending');
            else errors.push('geckoterminal trending: no pools returned');
          } catch (err) {
            errors.push(`geckoterminal trending: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      return { tokens, sources, errors, sufficient: tokens.length >= target };
    },

    async analyse(mint, internal, analyseOpts = {}) {
      const conflicts: DataConflict[] = [];
      const uncertain: string[] = [];
      const blockers: string[] = [];
      const at = now();

      // The router resolves price, metadata, liquidity and volume from Jupiter first.
      // `overviewFromSnapshot` drops stale readings,
      // which means an expired quote yields no overview rather than an old one.
      let overview: TokenOverview | null = null;
      let overviewReason: string | null = null;
      const fallbackFailures: string[] = [];
      if (router) {
        const snapshot = await router.snapshot(mint);
        overview = overviewFromSnapshot(snapshot, at);
        fallbackFailures.push(...snapshot.failures.map((f) => `${f.provider} ${f.capability}: ${f.code}`));
        if (!overview) {
          overviewReason = fallbackFailures.length > 0 ? `router: ${fallbackFailures.join('; ')}` : 'router: nothing fresh returned';
        }
      }

      if (!overview) {
        return {
          mint,
          overview: null,
          overviewReason: [overviewReason, ...fallbackFailures].filter(Boolean).join('; ') || 'no provider returned an overview',
          volume: null,
          holders: null,
          traders: null,
          conflicts,
          uncertainMetrics: ['overview'],
          blockers,
          fetchedAt: at.toISOString(),
        };
      }

      // Price and liquidity are the two numbers that decide whether a BUY is safe at this size.
      const priceCmp = compareMetric('price', internal.priceUsd, overview.priceUsd, { relTolerance: 0.02 });
      const liquidityCmp = compareMetric('liquidity', internal.liquidityUsd, overview.liquidityUsd, { relTolerance: 0.25 });
      for (const cmp of [priceCmp, liquidityCmp]) {
        if (cmp.agrees === false) {
          conflicts.push(
            recordDataConflict(
              opts.db,
              {
                mint,
                metric: cmp.metric,
                internal: cmp.internal,
                external: cmp.external,
                internalSource: 'dexscreener',
                externalSource: overview.source,
                now: at,
              },
              cmp,
            ),
          );
          uncertain.push(cmp.metric);
        }
      }
      // Severe divergence — the sources describe materially different markets — is a reason to
      // wait. Tolerance for the ledger is tight; tolerance for blocking a BUY is wide enough that
      // ordinary quote drift and rounding cannot stop a trade.
      if (severeRatioBreach(liquidityCmp, 0.5, 2)) blockers.push('LIQUIDITY_DIVERGENCE');
      if (severeRatioBreach(priceCmp, 0.8, 1.25)) blockers.push('PRICE_DIVERGENCE');

      // Holder cross-check: Jupiter's audit share against our own RPC top-10 sample. The two
      // samples are not identical (Jupiter's audit is not pool-adjusted the way the RPC read
      // is), so a disagreement is recorded as uncertainty — the RPC sample stays the risk fact
      // the score and the gates read, exactly as it was before the Birdeye removal.
      let holders: HolderCrossCheck | null = null;
      if (analyseOpts.holders && (overview.topHoldersPercent !== null || overview.holderCount !== null)) {
        const cmp = compareMetric('top10HoldPct', internal.top10HolderPct ?? null, overview.topHoldersPercent, {
          relTolerance: 0.5,
          absFloor: holderTolerancePct,
        });
        let conflictRecorded = false;
        if (cmp.agrees === false) {
          const conflict = recordDataConflict(
            opts.db,
            {
              mint,
              metric: 'top10HoldPct',
              internal: cmp.internal,
              external: cmp.external,
              internalSource: 'rpc-top-20',
              externalSource: 'jupiter-audit',
              detail: 'Jupiter audit top-holders share is not pool-adjusted like the RPC sample; a higher figure may be liquidity, not ownership',
              now: at,
            },
            cmp,
          );
          conflictRecorded = conflict.recorded;
          conflicts.push(conflict);
        }
        const trend = recordHolderSample(mint, at.getTime(), overview.topHoldersPercent, overview.holderCount);
        holders = {
          internalTop10Pct: internal.top10HolderPct ?? null,
          externalTop10Pct: overview.topHoldersPercent,
          externalHolderCount: overview.holderCount,
          agrees: cmp.agrees,
          conflictRecorded,
          trend,
          note:
            cmp.agrees === null
              ? 'one side unavailable; holder concentration is unconfirmed, not safe'
              : cmp.agrees
                ? 'both sources within tolerance'
                : 'sources disagree — concentration treated as uncertain (RPC sample remains the risk fact)',
        };
      }

      // No trader wallet list: Jupiter publishes none (see TraderIntel). Null, stated, not faked.
      const traders: TraderIntel | null = null;

      return {
        mint,
        overview,
        overviewReason: overview ? null : overviewReason,
        volume: volumeSignal(overview),
        holders,
        traders,
        conflicts,
        uncertainMetrics: uncertain,
        blockers,
        fetchedAt: at.toISOString(),
      };
    },
  };
}

/**
 * True when the external/internal ratio falls outside `[low, high]`. A one-sided breach is a
 * different market, not a rounding difference; the internal value may also be the wrong one, which
 * is exactly why the outcome is WAIT rather than "trust the other source".
 */
export function severeRatioBreach(cmp: { ratio: number | null; agrees: boolean | null }, low: number, high: number): boolean {
  if (cmp.agrees !== false || cmp.ratio === null) return false;
  return cmp.ratio < low || cmp.ratio > high;
}
