/**
 * Jupiter Swap API order client: quote with the raw response kept, then build the swap transaction
 * for our wallet. It never signs: the transaction it returns is unsigned and is only ever handed
 * to the isolated signer.
 */
import { JUPITER_QUOTE_DEFAULT_URL, JUPITER_SWAP_DEFAULT_URL, parseQuoteBody, type QuoteRequest, type SwapQuote } from './jupiter.js';
import { jupiterAuthHeaders, jupiterRequestGate } from '../intelligence/market/jupiter.js';

export interface BuildSwapOptions {
  prioritizationFeeLamports?: number;
  /** Verified developer wSOL fee account. Present only when the quote carried platformFeeBps. */
  feeAccount?: string;
}

export interface QuoteBundle {
  quote: SwapQuote;
  /** The exact Jupiter quote response, sent back verbatim when building the swap. */
  raw: unknown;
}

export interface SwapOrder {
  swapTransaction: string;
  lastValidBlockHeight: number | null;
}

export interface JupiterSwapClient {
  quote(req: QuoteRequest): Promise<QuoteBundle | null>;
  /**
   * Build the swap transaction for `userPublicKey`. Live money is native SOL, so Jupiter wraps
   * and unwraps inside the transaction; the signer's System-Program exception is exactly that
   * wrap transfer and nothing else (wallet/signer.ts).
   */
  buildSwap(bundle: QuoteBundle, userPublicKey: string, options?: number | BuildSwapOptions): Promise<SwapOrder | null>;
  lastError(): string | null;
}

export interface JupiterSwapOptions {
  quoteUrl?: string;
  swapUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

export function createJupiterSwapClient(opts: JupiterSwapOptions = {}): JupiterSwapClient {
  const quoteUrl = opts.quoteUrl ?? process.env.JUPITER_QUOTE_URL ?? JUPITER_QUOTE_DEFAULT_URL;
  const swapUrl = opts.swapUrl ?? process.env.JUPITER_SWAP_URL ?? JUPITER_SWAP_DEFAULT_URL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const now = opts.now ?? (() => new Date());
  let error: string | null = null;

  async function request<T>(url: string, init: RequestInit): Promise<T> {
    if (!opts.fetchImpl) await jupiterRequestGate().acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        ...init,
        signal: controller.signal,
        headers: { ...(init.headers as Record<string, string> | undefined), ...jupiterAuthHeaders() },
      });
      if (!res.ok) {
        // Jupiter's own words, trimmed: the fee fallback must be able to recognise a fee error,
        // and a bare status code helps nobody debug a refused swap. No key is ever in a body.
        const detail = (await res.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ').trim();
        throw new Error(`Jupiter HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    lastError: () => error,

    async quote(req) {
      const url = new URL(quoteUrl);
      url.searchParams.set('inputMint', req.inputMint);
      url.searchParams.set('outputMint', req.outputMint);
      url.searchParams.set('amount', req.amount);
      url.searchParams.set('slippageBps', String(Math.round(req.slippageBps)));
      url.searchParams.set('restrictIntermediateTokens', 'true');
      if (req.platformFeeBps && req.platformFeeBps > 0) url.searchParams.set('platformFeeBps', String(Math.round(req.platformFeeBps)));
      try {
        const body = await request<unknown>(url.toString(), { headers: { accept: 'application/json' } });
        const quote = parseQuoteBody(body, req, now().toISOString());
        if (!quote) {
          error = 'Jupiter quote returned no route';
          return null;
        }
        error = null;
        return { quote, raw: body };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        return null;
      }
    },

    async buildSwap(bundle, userPublicKey, options) {
      const build: BuildSwapOptions = typeof options === 'number' ? { prioritizationFeeLamports: options } : (options ?? {});
      const prioritizationFeeLamports = build.prioritizationFeeLamports;
      const body: Record<string, unknown> = {
        quoteResponse: bundle.raw,
        userPublicKey,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        // Never route priority fees through Jupiter's own account; we pass lamports explicitly.
        prioritizationFeeLamports: prioritizationFeeLamports ?? { priorityLevelWithMaxLamports: { priorityLevel: 'high', maxLamports: 1_000_000 } },
        asLegacyTransaction: false,
        // Both fee parameters or neither: platformFeeBps was on the quote, this is its pair.
        ...(build.feeAccount ? { feeAccount: build.feeAccount } : {}),
      };
      try {
        const res = await request<Record<string, unknown>>(swapUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        });
        const swapTransaction = res.swapTransaction;
        if (typeof swapTransaction !== 'string' || swapTransaction.length === 0) {
          error = 'Jupiter returned no swap transaction';
          return null;
        }
        error = null;
        return {
          swapTransaction,
          lastValidBlockHeight: Number.isFinite(Number(res.lastValidBlockHeight)) ? Number(res.lastValidBlockHeight) : null,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        return null;
      }
    },
  };
}
