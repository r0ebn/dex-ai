/**
 * The primary price source (owner decision, 11 Dec 2026): Jupiter.
 *
 * DexScreener still discovers candidates and describes their behaviour (new pairs, buy/sell
 * counts, liquidity, boosts, age), and GeckoTerminal still serves candles — but the price a
 * decision is priced on, a position is marked with, and a live ticket is converted at comes
 * from Jupiter's Price API, in one batched call per scan/refresh (up to 50 mints), through the
 * shared Jupiter request gate (keyless 0.5/s, free key 1/s) and the client's 15 s price cache.
 *
 * Fallback is explicit, never silent: when Jupiter cannot answer for a mint (rate-limited,
 * down, or simply does not know a brand-new token yet), the fresh DexScreener price the caller
 * already holds is used and labelled `dexscreener`. A price nobody can supply stays absent —
 * it is never invented and never carried over from an old reading.
 */
import { getJupiterClient, type JupiterClient } from '../intelligence/market/jupiter.js';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export type PriceSourceName = 'jupiter' | 'dexscreener';

export interface SourcedPrice {
  mint: string;
  priceUsd: number;
  source: PriceSourceName;
  /** When the answering provider produced the value, ISO 8601. */
  at: string;
}

export interface PriceSource {
  /**
   * Resolve prices for `mints`. `dexscreener` carries the fresh DexScreener price per mint the
   * caller already fetched this cycle (with its capture time); it is used only for mints
   * Jupiter did not answer. Mints nobody answered are absent from the result.
   */
  prices(
    mints: string[],
    dexscreener?: ReadonlyMap<string, { priceUsd: number | null; at: string }>,
  ): Promise<Map<string, SourcedPrice>>;
  /** SOL in USD from Jupiter, with its age. Null when Jupiter cannot answer right now. */
  solPriceUsd(): Promise<SolPrice | null>;
}

export interface SolPrice {
  priceUsd: number;
  at: string;
  /** Seconds between the Jupiter reading and now; the UI says "stale" instead of hiding it. */
  ageSeconds: number;
  stale: boolean;
  source: 'jupiter';
}

/** A SOL reading older than this is labelled stale in the UI and refused for live sizing. */
export const SOL_PRICE_STALE_MS = 120_000;

export function createPriceSource(opts: { jupiter?: JupiterClient | null; now?: () => Date } = {}): PriceSource {
  const now = opts.now ?? (() => new Date());
  const client = () => (opts.jupiter === undefined ? getJupiterClient() : opts.jupiter);
  // Last good SOL reading, kept only so the UI can show a labelled stale value instead of a
  // hole. Live sizing refuses a stale reading (see execution/sol.ts) — display may be old,
  // money may not.
  let lastSol: { priceUsd: number; at: string } | null = null;

  return {
    async prices(mints, dexscreener) {
      const out = new Map<string, SourcedPrice>();
      const wanted = [...new Set(mints)];
      const jupiter = client();
      if (jupiter && wanted.length > 0) {
        try {
          for (const row of await jupiter.prices(wanted)) {
            if (Number.isFinite(row.priceUsd) && row.priceUsd > 0) {
              out.set(row.mint, { mint: row.mint, priceUsd: row.priceUsd, source: 'jupiter', at: row.at });
            }
          }
        } catch {
          // Jupiter down or rate-limited: every mint falls through to the labelled fallback.
        }
      }
      for (const mint of wanted) {
        if (out.has(mint)) continue;
        const fresh = dexscreener?.get(mint);
        if (fresh && fresh.priceUsd !== null && Number.isFinite(fresh.priceUsd) && fresh.priceUsd > 0) {
          out.set(mint, { mint, priceUsd: fresh.priceUsd, source: 'dexscreener', at: fresh.at });
        }
      }
      return out;
    },

    async solPriceUsd() {
      const jupiter = client();
      if (jupiter) {
        try {
          const [row] = await jupiter.prices([WSOL_MINT]);
          if (row && Number.isFinite(row.priceUsd) && row.priceUsd > 0) {
            lastSol = { priceUsd: row.priceUsd, at: row.at };
          }
        } catch {
          // Keep the last reading; its age below tells the truth about it.
        }
      }
      if (!lastSol) return null;
      const ageMs = Math.max(0, now().getTime() - Date.parse(lastSol.at));
      return {
        priceUsd: lastSol.priceUsd,
        at: lastSol.at,
        ageSeconds: Math.round(ageMs / 1000),
        stale: ageMs > SOL_PRICE_STALE_MS,
        source: 'jupiter',
      };
    },
  };
}

let singleton: PriceSource | null = null;

/** Process-wide price source, so the SOL reading and its age are the same everywhere. */
export function getPriceSource(): PriceSource {
  singleton ??= createPriceSource();
  return singleton;
}
