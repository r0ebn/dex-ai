import type { DexPair } from './types.js';

export interface NormalizedPair {
  pairAddress: string;
  tokenMint: string;
  symbol: string | null;
  name: string | null;
  dexId: string | null;
  quoteMint: string | null;
  quoteSymbol: string | null;
  priceUsd: number | null;
  /** Who priced `priceUsd`. Jupiter is primary; DexScreener is the labelled fresh fallback. */
  priceSource?: 'jupiter' | 'dexscreener';
  /** When that price was produced, ISO 8601. */
  priceAt?: string | null;
  /** The DexScreener pair price before the Jupiter overlay, kept for conflict checks. */
  dexscreenerPriceUsd?: number | null;
  liquidityUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  volM5: number | null;
  volH1: number | null;
  volH6: number | null;
  volH24: number | null;
  chgM5: number | null;
  chgH1: number | null;
  chgH6: number | null;
  chgH24: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  buysH6: number | null;
  sellsH6: number | null;
  buysH24: number | null;
  sellsH24: number | null;
  /** Paid DexScreener boost amount active on the pair, when reported. */
  boostActive: number | null;
  pairCreatedAt: string | null;
  pairAgeMinutes: number | null;
  url: string | null;
  imageUrl: string | null;
  websiteUrl: string | null;
}

export const QUOTE_USD_MINTS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/**
 * DexScreener returns token images either as a full CDN URL or as a bare image id.
 * Normalise both to a full URL so the API's image proxy can serve them.
 */
export function expandImageUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (/^[A-Za-z0-9_-]{6,64}$/.test(value)) {
    return `https://cdn.dexscreener.com/cms/images/${value}?width=64&height=64&fit=crop&quality=95&format=auto`;
  }
  return null;
}

export function normalizePair(pair: DexPair, now = Date.now()): NormalizedPair | null {
  const price = num(pair.priceUsd);
  const liquidity = num(pair.liquidity?.usd);
  if (price === null || price <= 0) return null;
  if (liquidity === null || liquidity < 0) return null;

  const created = num(pair.pairCreatedAt);
  const pairCreatedAt = created !== null ? new Date(created).toISOString() : null;
  const pairAgeMinutes = created !== null ? Math.max(0, (now - created) / 60_000) : null;

  return {
    pairAddress: pair.pairAddress,
    tokenMint: pair.baseToken.address,
    symbol: pair.baseToken.symbol ?? null,
    name: pair.baseToken.name ?? null,
    dexId: pair.dexId ?? null,
    quoteMint: pair.quoteToken.address ?? null,
    quoteSymbol: pair.quoteToken.symbol ?? null,
    priceUsd: price,
    liquidityUsd: liquidity,
    fdvUsd: num(pair.fdv),
    marketCapUsd: num(pair.marketCap),
    volM5: num(pair.volume?.m5),
    volH1: num(pair.volume?.h1),
    volH6: num(pair.volume?.h6),
    volH24: num(pair.volume?.h24),
    chgM5: num(pair.priceChange?.m5),
    chgH1: num(pair.priceChange?.h1),
    chgH6: num(pair.priceChange?.h6),
    chgH24: num(pair.priceChange?.h24),
    buysM5: num(pair.txns?.m5?.buys),
    sellsM5: num(pair.txns?.m5?.sells),
    buysH1: num(pair.txns?.h1?.buys),
    sellsH1: num(pair.txns?.h1?.sells),
    buysH6: num(pair.txns?.h6?.buys),
    sellsH6: num(pair.txns?.h6?.sells),
    buysH24: num(pair.txns?.h24?.buys),
    sellsH24: num(pair.txns?.h24?.sells),
    boostActive: num(pair.boosts?.active),
    pairCreatedAt,
    pairAgeMinutes,
    url: pair.url ?? null,
    imageUrl: expandImageUrl(pair.info?.imageUrl),
    websiteUrl: pair.info?.websites?.[0]?.url ?? null,
  };
}

/**
 * Best pair for a mint: the pair where the mint is the base token and liquidity is
 * highest. Pairs quoted in SOL are kept (most Solana trading is SOL-quoted); the USD
 * price comes from DexScreener regardless of quote.
 */
export function pickBestPair(pairs: DexPair[], mint: string, now = Date.now()): NormalizedPair | null {
  const candidates = pairs
    .filter((p) => p.chainId === 'solana' && p.baseToken.address === mint)
    .map((p) => normalizePair(p, now))
    .filter((p): p is NormalizedPair => p !== null);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
  return candidates[0] ?? null;
}

export function buySellRatio(p: { buysH1: number | null; sellsH1: number | null }): number | null {
  const buys = p.buysH1 ?? 0;
  const sells = p.sellsH1 ?? 0;
  if (buys + sells === 0) return null;
  return buys / (buys + sells);
}

/**
 * Constant-product price impact estimate for a trade against the pool's USD liquidity.
 * Half the liquidity is treated as the tradable side. Deliberately pessimistic.
 */
export function estimatePriceImpactPct(tradeUsd: number, liquidityUsd: number | null): number | null {
  if (liquidityUsd === null || liquidityUsd <= 0) return null;
  const side = liquidityUsd / 2;
  return (tradeUsd / (side + tradeUsd)) * 100;
}
