/**
 * Deterministic paper-fill price model. Every input is a number that already exists at execution
 * time (trade size, pool depth, Jupiter's quote impact, the configured slippage cap), so the same
 * trade always produces the same fill: no randomness, no clock, no re-sampling of the market.
 *
 * The model is deliberately pessimistic. A paper fill must never be more favourable than a real
 * taker fill would have been, because an optimistic paper engine invents profit that live trading
 * will not reproduce.
 *
 * Assumptions (all documented in docs/PAPER-ENGINE.md):
 *  1. The pool is a constant-product AMM. For a quote-in swap the realised price is exactly
 *     mid × (1 + size / quoteReserve), so the fractional price impact is size / quoteReserve.
 *  2. `liquidity.usd` from DexScreener is the value of both sides of the pool, so the quote-side
 *     reserve is half of it. `DEX_QUOTE_SHARE` states that share in one place.
 *  3. Every fill crosses half of a 20 bps spread (`halfSpreadBps`), which is the usual bid-ask cost
 *     on a Solana AMM pool. It is added on top of price impact, in the adverse direction only.
 *  4. A Jupiter quote, when one exists, can only raise the modelled impact, never lower it: a quote
 *     is taken at one moment and a fill would land later, against whatever moved in between.
 *  5. When the pool depth is unknown the model cannot price impact. A buy is then refused rather
 *     than filled at mid; a sell must still be able to exit and is charged `unknownLiquidityBps`.
 *  6. The swap fee and priority fee are charged separately in USD (settings.swap_fee_bps and
 *     settings.priority_fee_usd); they are not part of the price and are not in this model.
 */

/** Share of DexScreener's `liquidity.usd` that sits on the quote (USDC) side of the pool. */
export const DEX_QUOTE_SHARE = 0.5;

export interface SlippageConfig {
  /** Half the bid-ask spread paid by a taker, in basis points. */
  halfSpreadBps: number;
  /** Impact charged on a sell when no pool depth is known, in basis points. */
  unknownLiquidityBps: number;
}

export const DEFAULT_SLIPPAGE_CONFIG: SlippageConfig = {
  halfSpreadBps: 10,
  unknownLiquidityBps: 250,
};

export interface SlippageInput {
  side: 'buy' | 'sell';
  sizeUsd: number;
  /** Pool depth in USD from the market data provider; null when it was never measured. */
  liquidityUsd: number | null;
  /** Jupiter's reported price impact in percent, when a quote was taken. */
  quoteImpactPct?: number | null;
  /** settings.max_slippage_bps: the cap a real transaction would be sent with. */
  maxSlippageBps: number;
  config?: Partial<SlippageConfig>;
}

export interface SlippageQuote {
  /** Final price impact in percent, stored on the order as price_impact_pct. */
  impactPct: number;
  /** Price impact in basis points, before the spread. */
  impactBps: number;
  /** Spread charged on this fill, in basis points. */
  spreadBps: number;
  /** Slippage actually applied to the fill, in basis points (integer). */
  slippageBps: number;
  /** Slippage the model demanded before the cap, in basis points. */
  requiredBps: number;
  /** True when the applied slippage was capped by maxSlippageBps. */
  capped: boolean;
  /** True when the model demanded more slippage than the cap allows. */
  exceedsLimit: boolean;
  /** True when the fill could not be priced because the pool depth is unknown. */
  unknownLiquidity: boolean;
  /** Multiplier applied to the reference price: > 1 on a buy, < 1 on a sell. */
  fillMultiplier: number;
  /** Human-readable reason when the fill must not happen at all. */
  blockReason: string | null;
  assumptions: string[];
}

/**
 * Fractional price impact (percent) of a quote-in swap against a constant-product pool.
 * Exact for that curve: realised price = mid × (1 + size / quoteReserve).
 */
export function ammImpactPct(sizeUsd: number, liquidityUsd: number): number {
  const reserve = (liquidityUsd * DEX_QUOTE_SHARE);
  if (!(sizeUsd > 0) || !(reserve > 0)) return 0;
  return (sizeUsd / reserve) * 100;
}

/** Price impact used by the model: the worse of the AMM estimate and any real Jupiter quote. */
export function priceImpactPct(input: Pick<SlippageInput, 'sizeUsd' | 'liquidityUsd' | 'quoteImpactPct'>): number {
  const quote = Number.isFinite(input.quoteImpactPct ?? NaN) ? Math.max(0, input.quoteImpactPct as number) : 0;
  const known = input.liquidityUsd !== null && input.liquidityUsd > 0;
  const amm = known ? ammImpactPct(input.sizeUsd, input.liquidityUsd as number) : 0;
  return round4(Math.max(amm, quote));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Price a paper fill. Pure: identical inputs return an identical quote, so a stored order can be
 * reproduced and audited later.
 */
export function quoteSlippage(input: SlippageInput): SlippageQuote {
  const config = { ...DEFAULT_SLIPPAGE_CONFIG, ...(input.config ?? {}) };
  const cap = Math.max(0, Math.round(input.maxSlippageBps));
  const hasQuote = Number.isFinite(input.quoteImpactPct ?? NaN) && (input.quoteImpactPct as number) >= 0;
  const knownLiquidity = input.liquidityUsd !== null && Number.isFinite(input.liquidityUsd) && (input.liquidityUsd as number) > 0;
  const assumptions: string[] = [];

  // Unknown depth and no quote: impact cannot be priced at all.
  if (!knownLiquidity && !hasQuote) {
    assumptions.push('pool depth unknown: no price impact could be modelled');
    if (input.side === 'buy') {
      return {
        impactPct: 0,
        impactBps: 0,
        spreadBps: 0,
        slippageBps: 0,
        requiredBps: 0,
        capped: false,
        exceedsLimit: true,
        unknownLiquidity: true,
        fillMultiplier: 1,
        blockReason: 'LIQUIDITY_UNKNOWN',
        assumptions,
      };
    }
    // Sells must be able to exit: charge the conservative unknown-depth assumption.
    assumptions.push(`sell with unknown depth charged ${config.unknownLiquidityBps} bps`);
    const requiredBps = Math.round(config.unknownLiquidityBps);
    const applied = Math.min(requiredBps, cap);
    return {
      impactPct: round4(requiredBps / 100),
      impactBps: requiredBps,
      spreadBps: 0,
      slippageBps: applied,
      requiredBps,
      capped: applied < requiredBps,
      exceedsLimit: requiredBps > cap,
      unknownLiquidity: true,
      fillMultiplier: 1 - applied / 10_000,
      blockReason: null,
      assumptions,
    };
  }

  const impactPct = priceImpactPct(input);
  assumptions.push(
    hasQuote ? 'impact is the worse of the AMM estimate and the Jupiter quote' : 'impact is the constant-product AMM estimate',
  );
  if (knownLiquidity) assumptions.push(`quote-side reserve assumed to be ${DEX_QUOTE_SHARE * 100}% of pool liquidity`);

  const impactBps = Math.round(impactPct * 100);
  const spreadBps = Math.round(Math.max(0, config.halfSpreadBps));
  const requiredBps = impactBps + spreadBps;
  const exceedsLimit = requiredBps > cap;

  if (input.side === 'buy' && exceedsLimit) {
    // A real transaction sent with maxSlippageBps would fail rather than fill at mid. A fill at the
    // cap would be a profit the market never offered, so the buy is blocked instead.
    assumptions.push('buy blocked because required slippage exceeds the configured maximum');
    return {
      impactPct,
      impactBps,
      spreadBps,
      slippageBps: cap,
      requiredBps,
      capped: true,
      exceedsLimit: true,
      unknownLiquidity: false,
      fillMultiplier: 1,
      blockReason: 'SLIPPAGE_LIMIT',
      assumptions,
    };
  }

  // Sells clamp: refusing to exit would hold a position the risk rules decided to close.
  const applied = Math.min(requiredBps, cap);
  if (input.side === 'sell' && applied < requiredBps) assumptions.push('sell slippage capped by maxSlippageBps so the exit can complete');

  return {
    impactPct,
    impactBps,
    spreadBps,
    slippageBps: applied,
    requiredBps,
    capped: applied < requiredBps,
    exceedsLimit,
    unknownLiquidity: false,
    fillMultiplier: input.side === 'buy' ? 1 + applied / 10_000 : 1 - applied / 10_000,
    blockReason: null,
    assumptions,
  };
}
