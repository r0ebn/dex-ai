import type { Db } from '../src/db/client.js';
import { USDC_MINT, type SwapQuote } from '../src/execution/jupiter.js';
import { WSOL_MINT as WSOL } from '../src/market-data/price-source.js';
import type { JupiterSwapClient, QuoteBundle } from '../src/execution/jupiter-swap.js';
import type { SolanaTransport, SignatureStatus, TransactionResult, TokenBalance } from '../src/execution/solana-rpc.js';
import type { LiveSettings } from '../src/execution/live.js';
import { parseTransaction, signatureToBase58 } from '../src/wallet/tx.js';
import { authorizeLive, recordSecurityCheck } from '../src/wallet/store.js';
import { LIVE_AUTHORIZATION_PHRASE } from '../src/wallet/live-gates.js';

export const LIVE_SETTINGS: LiveSettings = { swap_fee_bps: 30, priority_fee_usd: 0.01, slippage_bps: 100, min_sol_reserve: 0.05 };
/** Fixed fresh SOL price for offline live tests: $200, Jupiter-shaped. */
export const TEST_SOL_PRICE = { priceUsd: 200, at: new Date().toISOString(), ageSeconds: 1, stale: false, source: 'jupiter' as const };
export const testSolPrice = async () => ({ ...TEST_SOL_PRICE, at: new Date().toISOString() });

export function quoteFor(inputMint: string, outputMint: string, inAmount: string, outAmount: string): SwapQuote {
  return {
    inputMint,
    outputMint,
    inAmount,
    outAmount,
    priceImpactPct: 0.1,
    slippageBps: 100,
    routeLabels: ['Raydium'],
    otherAmountThreshold: null,
    platformFee: null,
    quotedAt: new Date().toISOString(),
    source: 'jupiter',
  };
}

/** A Jupiter client whose swap transaction is whatever the test hands it. */
export function fakeSwapClient(
  txBase64: string | (() => string),
  opts: { inAmount?: string; outAmount?: string; quote?: boolean; swap?: boolean } = {},
): JupiterSwapClient & { quoteCalls: number; buildCalls: number } {
  const client = {
    quoteCalls: 0,
    buildCalls: 0,
    lastError: () => null,
    async quote(req: { inputMint: string; outputMint: string }): Promise<QuoteBundle | null> {
      client.quoteCalls += 1;
      if (opts.quote === false) return null;
      return {
        quote: quoteFor(req.inputMint, req.outputMint, opts.inAmount ?? '10000000', opts.outAmount ?? '1000000000'),
        raw: { test: true },
      };
    },
    async buildSwap(): Promise<{ swapTransaction: string; lastValidBlockHeight: number } | null> {
      client.buildCalls += 1;
      if (opts.swap === false) return null;
      return { swapTransaction: typeof txBase64 === 'function' ? txBase64() : txBase64, lastValidBlockHeight: 1000 };
    },
  };
  return client;
}

function balance(mint: string, owner: string, amount: string, decimals = 6): TokenBalance {
  return { accountIndex: 1, mint, owner, amount, decimals };
}

export interface FakeTransportOptions {
  wallet: string;
  inputMint: string;
  outputMint: string;
  inRaw: string;
  outRaw: string;
  txErr?: unknown;
  status?: 'confirmed' | 'failed';
  sendError?: string;
  blockhashLike?: string;
}

/** Stand-in for Solana RPC. `sent` records every wire transaction it was asked to broadcast. */
export function fakeTransport(opts: FakeTransportOptions): SolanaTransport & { sent: string[] } {
  const sent: string[] = [];
  let signature = '';
  const transport: SolanaTransport & { sent: string[] } = {
    sent,
    lastError: () => null,
    async sendTransaction(signedBase64) {
      sent.push(signedBase64);
      if (opts.sendError) throw new Error(opts.sendError);
      signature = signatureToBase58(parseTransaction(signedBase64).signatures[0] ?? new Uint8Array(64));
      return signature;
    },
    async getSignatureStatuses(signatures) {
      return signatures.map(
        (sig): SignatureStatus => ({
          signature: sig,
          slot: 42,
          confirmations: opts.status === 'failed' ? null : 1,
          err: opts.status === 'failed' ? { InstructionError: ['mocked failure'] } : null,
          confirmationStatus: opts.status === 'failed' ? null : 'confirmed',
        }),
      );
    },
    async getTransaction(): Promise<TransactionResult | null> {
      return {
        signature,
        slot: 42,
        blockTime: 1_800_000_000,
        err: opts.txErr ?? null,
        feeLamports: 5000,
        // SOL-shaped: the token balance moves, native lamports move by the SOL leg plus the
        // base fee, no wSOL token balance survives the unwrap.
        preTokenBalances: [balance(opts.inputMint === WSOL ? opts.outputMint : opts.inputMint, opts.wallet, opts.inputMint === WSOL ? '0' : opts.inRaw)],
        postTokenBalances: [balance(opts.inputMint === WSOL ? opts.outputMint : opts.inputMint, opts.wallet, opts.inputMint === WSOL ? opts.outRaw : '0')],
        preBalances: [10_000_000_000],
        postBalances: [opts.inputMint === WSOL ? 10_000_000_000 - Number(BigInt(opts.inRaw)) - 5000 : 10_000_000_000 + Number(BigInt(opts.outRaw)) - 5000],
        accountKeys: [opts.wallet],
      };
    },
    async getBalance() {
      return 10_000_000_000;
    },
    async getAccountInfo() {
      return null;
    },
    async getMultipleAccountsBase64(addresses) {
      return addresses.map(() => null);
    },
  };
  return transport;
}

/** Satisfy all four live gates for a db: passing security run, 14-day paper record, verified wallet, authorization. */
export function meetGates(db: Db, address: string): void {
  recordSecurityCheck(db, { total: 12, failed: 0, details: { suite: 'test' } });
  const fifteenDaysAgo = new Date(Date.now() - 15 * 86_400_000).toISOString();
  const stmt = db.prepare(
    `INSERT INTO trades (token_mint, side, mode, executed_at, price, amount_usd, token_amount, fees_usd)
     VALUES ('So11111111111111111111111111111111111111112', 'buy', 'paper', ?, 0.001, 25, 25000, 0.02)`,
  );
  for (let i = 0; i < 12; i += 1) stmt.run(fifteenDaysAgo);
  db.prepare('UPDATE wallets SET verified_at = ? WHERE address = ?').run(fifteenDaysAgo, address);
  authorizeLive(db, { walletAddress: address, phrase: LIVE_AUTHORIZATION_PHRASE });
}

export { USDC_MINT };

/** Offline Jupiter price source: SOL at $200, tokens unpriced unless a test says otherwise. */
export function testPriceSource(tokenPrices: Record<string, number> = {}) {
  return {
    async prices(mints: string[]) {
      const out = new Map();
      for (const mint of mints) {
        if (tokenPrices[mint]) out.set(mint, { mint, priceUsd: tokenPrices[mint], source: 'jupiter' as const, at: new Date().toISOString() });
      }
      return out;
    },
    solPriceUsd: testSolPrice,
  };
}
