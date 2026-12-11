/**
 * Capability model for market data.
 *
 * A provider is never "the market data provider": Jupiter and GeckoTerminal each cover
 * a different subset. Selection therefore happens per capability, and a value that came from a
 * provider other than the preferred one carries that provider's name and timestamp with it.
 */

/** A data capability the trader can ask for, independent of who answers it. */
export type Capability =
  | 'price'
  | 'metadata'
  | 'liquidity'
  | 'volume'
  | 'intelligence'
  | 'ohlcv'
  | 'pools'
  | 'swap';

export type MarketProvider = 'jupiter' | 'geckoterminal';

/**
 * Priority per capability. Read left to right: the first provider that can answer is used.
 *
 * Jupiter leads every capability it actually publishes (price, metadata, liquidity, volume, swap):
 * it is the primary price source for decisions, positions and quotes (owner decision, 11 Dec 2026;
 * Birdeye was removed entirely the same day — see docs/COMMUNITY-CORE.md for exactly what that
 * changed). DexScreener stays outside this router as the discovery/behaviour source, and its fresh
 * price is the labelled fallback when Jupiter cannot answer (market-data/price-source.ts).
 *
 * `ohlcv` and `pools` still exclude Jupiter-first ordering for a factual reason, not preference:
 * Jupiter publishes no candle series and no pool list, and pretending otherwise would mean
 * fabricating chart data. GeckoTerminal is the supported source for both.
 */
export const CAPABILITY_PRIORITY: Record<Capability, readonly MarketProvider[]> = {
  price: ['jupiter', 'geckoterminal'],
  metadata: ['jupiter', 'geckoterminal'],
  liquidity: ['jupiter', 'geckoterminal'],
  volume: ['jupiter', 'geckoterminal'],
  intelligence: ['jupiter', 'geckoterminal'],
  ohlcv: ['geckoterminal'],
  pools: ['geckoterminal'],
  swap: ['jupiter'],
};

/**
 * Why a provider did not answer. Kept separate because the responses differ: a daily quota is
 * measured against a reset time hours away, a 429 is a short window, an auth failure will not
 * fix itself until the key is replaced.
 */
export type FailureCode =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'auth'
  | 'network'
  | 'invalid'
  | 'missing'
  | 'unconfigured'
  | 'circuit_open';

export class ProviderError extends Error {
  constructor(
    readonly provider: MarketProvider,
    readonly code: FailureCode,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** A value with its provenance. `null` means unmeasured, never zero. */
export interface Sourced<T> {
  value: T | null;
  source: MarketProvider | null;
  /** When the provider produced the value, ISO 8601, or null when unknown. */
  at: string | null;
  /** Age against the capability's freshness budget. */
  stale: boolean;
}

export interface PoolInfo {
  address: string;
  name: string;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  priceUsd: number | null;
}

export interface TokenIntelligence {
  holderCount: number | null;
  buys24h: number | null;
  sells24h: number | null;
  uniqueWallets24h: number | null;
  organicScore: number | null;
  /** Provider-reported audit flags. Absent means "not reported", never "safe". */
  topHoldersPercent: number | null;
  mintAuthorityDisabled: boolean | null;
  freezeAuthorityDisabled: boolean | null;
}

export interface ProviderFailure {
  provider: MarketProvider;
  capability: Capability;
  code: FailureCode;
  message: string;
}

export interface MarketSnapshot {
  mint: string;
  price: Sourced<number>;
  liquidity: Sourced<number>;
  volume24h: Sourced<number>;
  marketCap: Sourced<number>;
  fdv: Sourced<number>;
  symbol: Sourced<string>;
  name: Sourced<string>;
  intelligence: Sourced<TokenIntelligence>;
  pools: Sourced<PoolInfo[]>;
  /** Every provider that was tried and did not answer, with the classified reason. */
  failures: ProviderFailure[];
  fetchedAt: string;
}

/** Freshness budget per capability, used to label a value stale rather than discard it. */
export const FRESHNESS_MS: Record<'price' | 'liquidity' | 'volume' | 'metadata', number> = {
  price: 60_000,
  liquidity: 120_000,
  volume: 300_000,
  metadata: 600_000,
};

export function emptySourced<T>(): Sourced<T> {
  return { value: null, source: null, at: null, stale: false };
}

export function sourcedAt<T>(
  value: T | null,
  source: MarketProvider,
  at: Date | null,
  freshnessMs: number,
  now: Date,
): Sourced<T> {
  if (value === null) return { value: null, source, at: at ? at.toISOString() : null, stale: false };
  const ageMs = at ? now.getTime() - at.getTime() : Number.POSITIVE_INFINITY;
  return {
    value,
    source,
    at: at ? at.toISOString() : null,
    stale: !at || ageMs > freshnessMs || ageMs < 0,
  };
}

/** Solana mint: base58, 32 to 44 characters. A malformed mint costs a provider call if unchecked. */
const MINT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isValidMint(value: string): boolean {
  return MINT_PATTERN.test(value);
}
