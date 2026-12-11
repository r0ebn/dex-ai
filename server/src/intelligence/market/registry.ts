import { getGeckoClient } from './geckoterminal.js';
import { getJupiterClient } from './jupiter.js';
import { createMarketRouter, type MarketRouter } from './router.js';

/**
 * The process-wide capability router.
 *
 * One instance, not one per scan: circuit breakers and quota windows must survive between scans,
 * or an exhausted provider would be re-probed on every pass. Jupiter is the primary source for
 * price, metadata, liquidity, volume and intelligence; GeckoTerminal covers candles and pools.
 * DexScreener stays outside the router as the discovery/behaviour source (see
 * market-data/price-source.ts for how its fresh price is the labelled fallback).
 */

let singleton: MarketRouter | null = null;

export function getMarketRouter(): MarketRouter {
  if (singleton) return singleton;
  singleton = createMarketRouter({
    jupiter: getJupiterClient(),
    gecko: getGeckoClient(),
  });
  return singleton;
}

/** Test seam: drop the singleton so the next call rebuilds it from the current environment. */
export function resetMarketRouter(): void {
  singleton = null;
}
