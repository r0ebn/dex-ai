/**
 * Solana JSON-RPC client. Read-only: mint authority, supply, accounts, signatures.
 * It cannot sign and holds no keys.
 *
 * Transport lives in `providers/rpc-pool.ts`: the owner-configured endpoint first, a verified
 * fallback second. A method that a provider refuses (429, 5xx, method not found) produces a
 * typed error, never an empty result — the scanner records holder data as missing instead of
 * reading it as safe.
 */
import { ProviderCache } from '../providers/health.js';
import { RpcError, rpcCall, rpcCooldowns } from '../providers/rpc-pool.js';

export { RpcError, rpcCooldowns };

const cache = new ProviderCache(() => 10 * 60_000);

export interface RpcCallOverrides {
  timeoutMs?: number;
  attempts?: number;
  fetchImpl?: typeof fetch;
  endpoints?: import('../providers/rpc-pool.js').RpcEndpoint[];
}

export async function rpc<T>(method: string, params: unknown[], timeoutMsOrOptions: number | RpcCallOverrides = 15_000): Promise<T> {
  const opts: RpcCallOverrides = typeof timeoutMsOrOptions === 'number' ? { timeoutMs: timeoutMsOrOptions } : timeoutMsOrOptions;
  return rpcCall<T>(method, params, opts);
}

interface ParsedAccountInfo {
  context: { slot: number };
  value: {
    data: { parsed?: { info?: Record<string, unknown> }; program?: string };
    executable?: boolean;
    owner?: string;
  } | null;
}

export interface MintInfo {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  decimals: number | null;
  supplyRaw: string | null;
  supplyUi: number | null;
  /** Slot the account was read at, when the provider reported one. */
  slot: number | null;
}

/** Supply from `getTokenSupply`, used only when the mint account itself carries no supply. */
export async function getTokenSupply(mint: string, overrides: RpcCallOverrides = {}): Promise<{ supplyRaw: string | null; decimals: number | null; supplyUi: number | null; slot: number | null }> {
  const res = await rpc<{ context: { slot: number }; value: { amount: string; decimals: number; uiAmount: number | null } }>(
    'getTokenSupply',
    [mint],
    overrides,
  );
  const value = res?.value;
  if (!value || typeof value.amount !== 'string') {
    return { supplyRaw: null, decimals: null, supplyUi: null, slot: res?.context?.slot ?? null };
  }
  const supplyUi = typeof value.uiAmount === 'number' ? value.uiAmount : Number(value.amount) / 10 ** value.decimals;
  return {
    supplyRaw: value.amount,
    decimals: value.decimals,
    supplyUi: Number.isFinite(supplyUi) ? supplyUi : null,
    slot: res?.context?.slot ?? null,
  };
}

export async function getMintInfo(mint: string, overrides: RpcCallOverrides = {}): Promise<MintInfo> {
  return cache.load(`mint:${mint}`, async () => {
    const res = await rpc<ParsedAccountInfo>('getAccountInfo', [mint, { encoding: 'jsonParsed' }], overrides);
    const info = res.value?.data?.parsed?.info as
      | { mintAuthority?: string | null; freezeAuthority?: string | null; decimals?: number; supply?: string }
      | undefined;
    if (!info) throw new RpcError('mint account not found or not a mint');
    const decimals = typeof info.decimals === 'number' ? info.decimals : null;
    const supplyRaw = typeof info.supply === 'string' ? info.supply : null;
    const supplyUi = supplyRaw && decimals !== null ? Number(supplyRaw) / 10 ** decimals : null;
    return {
      mintAuthority: info.mintAuthority ?? null,
      freezeAuthority: info.freezeAuthority ?? null,
      decimals,
      supplyRaw,
      supplyUi: supplyUi !== null && Number.isFinite(supplyUi) ? supplyUi : null,
      slot: res.context?.slot ?? null,
    };
  }).then((hit) => hit.value);
}

export async function getHealth(): Promise<string> {
  const res = await rpc<{ value: string } | string>('getHealth', []);
  return typeof res === 'string' ? res : (res as { value: string }).value;
}

export function clearRpcCache(): void {
  cache.clear();
}
