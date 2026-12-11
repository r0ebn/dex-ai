import { createGeckoProvider, type GeckoOptions, type OhlcvProvider } from './provider.js';
import type { CandleSeries, Timeframe } from './types.js';

/**
 * Chooses the OHLCV source.
 *
 * GeckoTerminal is the candle source: keyless, and Jupiter publishes no historical candle
 * series, so there is no Jupiter chain to pretend otherwise with. Birdeye used to be the last
 * resort here; it was removed entirely on 11 Dec 2026, so a GeckoTerminal outage now falls to
 * the stored-candle fallback in the service layer, labelled as stored there — never returned
 * as if it were a live reading.
 */

export interface OhlcvSourceOptions {
  gecko?: GeckoOptions;
  /** Explicit provider chain, for tests. Overrides the env-based defaults. */
  providers?: OhlcvProvider[];
}

export interface CompositeProvider extends OhlcvProvider {
  readonly name: string;
  /** Names of the providers that can be tried, in order. */
  chain(): string[];
}

export function createCompositeProvider(providers: OhlcvProvider[]): CompositeProvider {
  const [first] = providers;
  if (!first) throw new Error('OHLCV source needs at least one provider');
  return {
    name: providers.length > 1 ? 'auto' : first.name,
    chain: () => providers.map((p) => p.name),
    async fetchCandles(pairAddress: string, tf: Timeframe, limit: number): Promise<CandleSeries> {
      const failures: string[] = [];
      for (const provider of providers) {
        try {
          const series = await provider.fetchCandles(pairAddress, tf, limit);
          // An empty list is a failure, not a quiet "no data": the next source may have history.
          if (series.candles.length === 0) {
            failures.push(`${provider.name}: no candles`);
            continue;
          }
          return series;
        } catch (err) {
          failures.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      throw new Error(`OHLCV unavailable for ${tf} (${failures.join('; ')})`);
    },
  };
}

export function createOhlcvSource(opts: OhlcvSourceOptions = {}): CompositeProvider {
  if (opts.providers) return createCompositeProvider(opts.providers);
  return createCompositeProvider([createGeckoProvider(opts.gecko)]);
}
