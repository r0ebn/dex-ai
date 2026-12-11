/**
 * Solana JSON-RPC transport for live execution: send a signed transaction, poll for its status,
 * fetch the confirmed transaction for on-chain verification, read balances and account data.
 *
 * Read-only market scanning has its own client (market-data/rpc.ts). This one is used only by the
 * live executor and the signer's address-lookup loader, and it never holds a key.
 */
import { resolveSolanaRpcUrl } from '../config/env.js';

export interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner: string | null;
  amount: string;
  decimals: number;
}

export interface SignatureStatus {
  signature: string;
  slot: number;
  confirmations: number | null;
  err: unknown;
  confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
}

export interface TransactionResult {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: unknown;
  feeLamports: number;
  preTokenBalances: TokenBalance[];
  postTokenBalances: TokenBalance[];
  preBalances: number[];
  postBalances: number[];
  /**
   * Every account key the balances above index into: static keys first, then lookup-table
   * writable, then readonly — the order Solana itself reports. Native SOL verification is
   * impossible without this, so it is part of the result, not an afterthought.
   */
  accountKeys: string[];
}

export interface AccountInfo {
  owner: string;
  lamports: number;
  dataBase64: string;
}

export interface SolanaTransport {
  sendTransaction(signedBase64: string): Promise<string>;
  getSignatureStatuses(signatures: string[]): Promise<(SignatureStatus | null)[]>;
  getTransaction(signature: string): Promise<TransactionResult | null>;
  getBalance(address: string): Promise<number>;
  getMultipleAccountsBase64(addresses: string[]): Promise<(string | null)[]>;
  /** One account, or null when it does not exist on chain. */
  getAccountInfo(address: string): Promise<AccountInfo | null>;
  /** Every SPL / Token-2022 balance an owner holds, raw integer strings. Optional so test fakes stay small. */
  getTokenBalances?(owner: string): Promise<{ mint: string; rawAmount: string; decimals: number }[]>;
  lastError(): string | null;
}

export interface SolanaTransportOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  commitment?: 'processed' | 'confirmed' | 'finalized';
}

export class SolanaRpcError extends Error {
  constructor(
    message: string,
    readonly method: string,
  ) {
    super(message);
    this.name = 'SolanaRpcError';
  }
}

interface RpcEnvelope {
  jsonrpc?: string;
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function toTokenBalances(value: unknown): TokenBalance[] {
  if (!Array.isArray(value)) return [];
  const out: TokenBalance[] = [];
  for (const item of value as Record<string, unknown>[]) {
    const ui = item?.uiTokenAmount as Record<string, unknown> | undefined;
    const mint = typeof item?.mint === 'string' ? item.mint : null;
    if (!mint || !ui) continue;
    out.push({
      accountIndex: Number(item.accountIndex ?? -1),
      mint,
      owner: typeof item.owner === 'string' ? item.owner : null,
      amount: String(ui.amount ?? '0'),
      decimals: Number(ui.decimals ?? 0),
    });
  }
  return out;
}

export function createSolanaTransport(opts: SolanaTransportOptions = {}): SolanaTransport {
  const rpcUrl = opts.rpcUrl ?? resolveSolanaRpcUrl().url ?? 'https://api.mainnet-beta.solana.com';
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const commitment = opts.commitment ?? 'confirmed';
  let error: string | null = null;
  let requestId = 0;

  async function call(method: string, params: unknown[]): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const id = ++requestId;
    try {
      const res = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });
      if (!res.ok) throw new SolanaRpcError(`RPC ${method} HTTP ${res.status}`, method);
      const body = (await res.json()) as RpcEnvelope;
      if (body.error) throw new SolanaRpcError(`RPC ${method}: ${body.error.message ?? 'unknown error'}`, method);
      error = null;
      return body.result;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      if (err instanceof SolanaRpcError) throw err;
      throw new SolanaRpcError(error, method);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    lastError: () => error,

    async sendTransaction(signedBase64) {
      const result = await call('sendTransaction', [
        signedBase64,
        { encoding: 'base64', skipPreflight: false, preflightCommitment: commitment, maxRetries: 3 },
      ]);
      if (typeof result !== 'string' || result.length === 0) {
        throw new SolanaRpcError('RPC sendTransaction returned no signature', 'sendTransaction');
      }
      return result;
    },

    async getSignatureStatuses(signatures) {
      const result = (await call('getSignatureStatuses', [signatures, { searchTransactionHistory: true }])) as {
        value?: unknown;
      };
      const values = Array.isArray(result?.value) ? result.value : [];
      return signatures.map((signature, i) => {
        const entry = values[i] as Record<string, unknown> | null | undefined;
        if (!entry) return null;
        return {
          signature,
          slot: Number(entry.slot ?? 0),
          confirmations: entry.confirmations === null ? null : Number(entry.confirmations ?? 0),
          err: entry.err ?? null,
          confirmationStatus: (entry.confirmationStatus ?? null) as SignatureStatus['confirmationStatus'],
        };
      });
    },

    async getTransaction(signature) {
      const result = (await call('getTransaction', [
        signature,
        { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
      ])) as Record<string, unknown> | null;
      if (!result) return null;
      const meta = (result.meta ?? {}) as Record<string, unknown>;
      return {
        signature,
        slot: Number(result.slot ?? 0),
        blockTime: result.blockTime === null || result.blockTime === undefined ? null : Number(result.blockTime),
        err: meta.err ?? null,
        feeLamports: Number(meta.fee ?? 0),
        preTokenBalances: toTokenBalances(meta.preTokenBalances),
        postTokenBalances: toTokenBalances(meta.postTokenBalances),
        preBalances: Array.isArray(meta.preBalances) ? meta.preBalances.map(Number) : [],
        postBalances: Array.isArray(meta.postBalances) ? meta.postBalances.map(Number) : [],
        accountKeys: accountKeysOf(result, meta),
      };
    },

    async getBalance(address) {
      const result = (await call('getBalance', [address, { commitment }])) as { value?: unknown };
      return Number(result?.value ?? 0);
    },

    async getAccountInfo(address) {
      const result = (await call('getAccountInfo', [address, { encoding: 'base64', commitment }])) as {
        value?: { owner?: unknown; lamports?: unknown; data?: unknown } | null;
      };
      const value = result?.value;
      if (!value || typeof value.owner !== 'string' || !Array.isArray(value.data)) return null;
      return { owner: value.owner, lamports: Number(value.lamports ?? 0), dataBase64: String(value.data[0] ?? '') };
    },

    async getTokenBalances(owner) {
      const out: { mint: string; rawAmount: string; decimals: number }[] = [];
      for (const programId of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
        const result = (await call('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed', commitment }])) as { value?: unknown };
        for (const entry of Array.isArray(result?.value) ? result.value : []) {
          const info = (entry as { account?: { data?: { parsed?: { info?: Record<string, unknown> } } } })?.account?.data?.parsed?.info;
          const amount = info?.tokenAmount as { amount?: unknown; decimals?: unknown } | undefined;
          if (typeof info?.mint === 'string' && typeof amount?.amount === 'string') {
            const existing = out.find((b) => b.mint === info.mint);
            if (existing) existing.rawAmount = (BigInt(existing.rawAmount) + BigInt(amount.amount)).toString();
            else out.push({ mint: info.mint, rawAmount: amount.amount, decimals: Number(amount.decimals ?? 0) });
          }
        }
      }
      return out;
    },

    async getMultipleAccountsBase64(addresses) {
      if (addresses.length === 0) return [];
      const result = (await call('getMultipleAccounts', [addresses, { encoding: 'base64', commitment }])) as {
        value?: unknown;
      };
      const values = Array.isArray(result?.value) ? result.value : [];
      return addresses.map((_, i) => {
        const entry = values[i] as { data?: unknown } | null | undefined;
        if (!entry || !Array.isArray(entry.data)) return null;
        return String(entry.data[0] ?? '');
      });
    },
  };
}

/** Static keys + loaded lookup addresses (writable, then readonly), as the RPC reports them. */
export function accountKeysOf(result: Record<string, unknown>, meta: Record<string, unknown>): string[] {
  const tx = (result.transaction ?? {}) as Record<string, unknown>;
  const message = (tx.message ?? {}) as Record<string, unknown>;
  const staticKeys = Array.isArray(message.accountKeys)
    ? (message.accountKeys as unknown[]).map((k) => (typeof k === 'string' ? k : String((k as { pubkey?: unknown })?.pubkey ?? '')))
    : [];
  const loaded = (meta.loadedAddresses ?? {}) as Record<string, unknown>;
  const writable = Array.isArray(loaded.writable) ? loaded.writable.map(String) : [];
  const readonly = Array.isArray(loaded.readonly) ? loaded.readonly.map(String) : [];
  return [...staticKeys, ...writable, ...readonly];
}
