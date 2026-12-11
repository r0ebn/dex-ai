/**
 * Jupiter Swap API V2 quote client, read-only. It never signs or sends a transaction: the
 * paper executor uses the quote for a realistic price-impact and route model. Failures return
 * null so the caller can fall back to the reference price and say so in the audit trail.
 */

import { jupiterAuthHeaders, jupiterRequestGate } from '../intelligence/market/jupiter.js';

/** Paper trading's dollar leg. Live money is SOL (execution/sol.ts); paper stays in dollars. */
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** api.jup.ag, not the retiring lite-api: keyless works there at 0.5/s, a free key at 1/s. */
export const JUPITER_QUOTE_DEFAULT_URL = 'https://api.jup.ag/swap/v1/quote';
export const JUPITER_SWAP_DEFAULT_URL = 'https://api.jup.ag/swap/v1/swap';

export interface QuoteRequest {
  inputMint: string;
  outputMint: string;
  /** Integer string in the input mint's base units. */
  amount: string;
  slippageBps: number;
  /**
   * Developer fee in basis points, live swaps only. Only ever set together with a verified
   * feeAccount at swap time (execution/dev-fee.ts decides); paper quotes never carry it.
   */
  platformFeeBps?: number;
}

export interface SwapQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  /** Percent, e.g. 0.42 for 0.42%. Jupiter reports a fraction, converted here. */
  priceImpactPct: number;
  slippageBps: number;
  routeLabels: string[];
  /** Minimum output after slippage, when Jupiter reports it. Verification reads this. */
  otherAmountThreshold: string | null;
  /** Jupiter's reported platform fee, exactly as reported — never recomputed or re-subtracted. */
  platformFee: { amount: string; feeBps: number } | null;
  quotedAt: string;
  source: 'jupiter';
}

export interface JupiterClient {
  quote(req: QuoteRequest): Promise<SwapQuote | null>;
  /** Last transport/validation failure, for honest UI messaging. */
  lastError(): string | null;
}

export interface JupiterOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : NaN;
};

/** Parse a Jupiter quote response into the normalized shape, or null when there is no route. */
export function parseQuoteBody(body: unknown, req: QuoteRequest, at: string): SwapQuote | null {
  const raw = (body ?? {}) as Record<string, unknown>;
  const inAmount = String(raw.inAmount ?? '');
  const outAmount = String(raw.outAmount ?? '');
  const impactFraction = num(raw.priceImpactPct);
  if (!/^\d+$/.test(inAmount) || !/^\d+$/.test(outAmount) || BigInt(outAmount) <= 0n) return null;
  // Jupiter reports priceImpactPct as a fraction of 1 (0.0012 = 0.12%).
  const impactPct = Number.isFinite(impactFraction) ? Math.max(0, impactFraction * 100) : 0;
  const route = Array.isArray(raw.routePlan) ? (raw.routePlan as { swapInfo?: { label?: string } }[]) : [];
  return {
    inputMint: String(raw.inputMint ?? req.inputMint),
    outputMint: String(raw.outputMint ?? req.outputMint),
    inAmount,
    outAmount,
    priceImpactPct: Math.round(impactPct * 10_000) / 10_000,
    slippageBps: Math.round(num(raw.slippageBps) || req.slippageBps),
    routeLabels: route.map((r) => r.swapInfo?.label ?? '').filter(Boolean),
    otherAmountThreshold: /^\d+$/.test(String(raw.otherAmountThreshold ?? '')) ? String(raw.otherAmountThreshold) : null,
    platformFee: (() => {
      const fee = raw.platformFee as { amount?: unknown; feeBps?: unknown } | null | undefined;
      if (!fee || !/^\d+$/.test(String(fee.amount ?? ''))) return null;
      return { amount: String(fee.amount), feeBps: Math.round(num(fee.feeBps) || 0) };
    })(),
    quotedAt: at,
    source: 'jupiter',
  };
}

export function createJupiterClient(opts: JupiterOptions = {}): JupiterClient {
  const baseUrl = opts.baseUrl ?? process.env.JUPITER_QUOTE_URL ?? JUPITER_QUOTE_DEFAULT_URL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 6000;
  const now = opts.now ?? (() => new Date());
  let error: string | null = null;

  return {
    lastError: () => error,
    async quote(req) {
      const url = new URL(baseUrl);
      url.searchParams.set('inputMint', req.inputMint);
      url.searchParams.set('outputMint', req.outputMint);
      url.searchParams.set('amount', req.amount);
      url.searchParams.set('slippageBps', String(Math.round(req.slippageBps)));
      url.searchParams.set('restrictIntermediateTokens', 'true');
      if (req.platformFeeBps && req.platformFeeBps > 0) url.searchParams.set('platformFeeBps', String(Math.round(req.platformFeeBps)));

      // An injected fetch is a test double, not Jupiter: only real calls queue at the gate.
      if (!opts.fetchImpl) await jupiterRequestGate().acquire();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json', ...jupiterAuthHeaders() } });
        if (!res.ok) {
          error = `Jupiter quote HTTP ${res.status}`;
          return null;
        }
        const body = (await res.json()) as Record<string, unknown>;
        const quote = parseQuoteBody(body, req, now().toISOString());
        if (!quote) {
          error = 'Jupiter quote returned no route';
          return null;
        }
        error = null;
        return quote;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
