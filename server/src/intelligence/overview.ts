/**
 * Provider-neutral token overview shapes and the cross-provider metric comparison.
 * (These lived in the Birdeye normaliser until Birdeye was removed on 11 Dec 2026;
 * the shapes are the router's, not any one provider's.)
 */

/** Which provider produced an overview. The capability router records the true source. */
export type OverviewSource = 'jupiter' | 'geckoterminal';

export interface TokenOverview {
  source: OverviewSource;
  mint: string;
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  holderCount: number | null;
  /** Jupiter audit: share of supply held by the top holders, percent. Null = not reported. */
  topHoldersPercent: number | null;
  uniqueWallets24h: number | null;
  trades24h: number | null;
  trades24hChangePercent: number | null;
  buys24h: number | null;
  sells24h: number | null;
  volume24hUsd: number | null;
  circulatingSupply: number | null;
  priceChange: { m5: number | null; m30: number | null; h1: number | null; h4: number | null; h24: number | null };
  fetchedAt: string;
}

export interface DiscoveryToken {
  source: 'jupiter-trending' | 'geckoterminal-trending';
  mint: string;
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  volume24hChangePercent: number | null;
  price24hChangePercent: number | null;
  rank: number | null;
  fetchedAt: string;
}

export interface MetricComparison {
  metric: string;
  internal: number | null;
  external: number | null;
  /** null when a side is missing: "unknown", never "agrees". */
  agrees: boolean | null;
  ratio: number | null;
}

/**
 * Cross-provider comparison. Agree means within the larger of a relative tolerance and an absolute
 * floor (two sources can quote the same small liquidity with different rounding).
 */
export function compareMetric(
  metric: string,
  internal: number | null,
  external: number | null,
  opts: { relTolerance?: number; absFloor?: number } = {},
): MetricComparison {
  if (internal === null || external === null) {
    return { metric, internal, external, agrees: null, ratio: null };
  }
  const rel = opts.relTolerance ?? 0.25;
  const floor = opts.absFloor ?? 0;
  const diff = Math.abs(internal - external);
  const scale = Math.max(Math.abs(internal), Math.abs(external));
  const agrees = diff <= Math.max(floor, rel * scale);
  const ratio = internal === 0 ? (external === 0 ? 1 : null) : Number((external / internal).toFixed(4));
  return { metric, internal, external, agrees, ratio };
}
