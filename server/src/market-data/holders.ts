/**
 * Holder distribution from `getTokenLargestAccounts`.
 *
 * Two things here are deliberate and easy to get wrong:
 *
 * 1. A parsed SPL token account reports `owner` = the token *program* for every account. The
 *    wallet that controls it is `data.parsed.info.owner`. Using the outer `owner` classifies
 *    every holder as "program owned" and reports 0% concentration — a dangerously reassuring
 *    number. The inner owner is the one used here.
 * 2. The top-20 token accounts are not the holder population. One wallet can own several token
 *    accounts, so they are de-duplicated by controlling wallet before concentration is computed,
 *    and the sample is labelled as a sample.
 *
 * When the provider refuses `getTokenLargestAccounts`, the result is `available: false` with the
 * provider's error. It is never an empty list of holders.
 */
import { ProviderCache } from '../providers/health.js';
import { getMintInfo, rpc, type RpcCallOverrides } from './rpc.js';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** Programs whose account owns an AMM pool/vault, not a person. */
export const KNOWN_POOL_PROGRAMS = new Set([
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', // Raydium AMM v4
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', // Raydium CPMM
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', // Orca Whirlpool
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', // Meteora DLMM
  'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', // Meteora DAMM
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', // Pump AMM
  '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', // Lifinity
]);

export type HolderClass = 'wallet' | 'pool' | 'burn' | 'program' | 'unknown';

export interface HolderAccountSample {
  /** Token account address. */
  address: string;
  /** Controlling wallet (the token account's inner owner), or null when unreadable. */
  owner: string | null;
  uiAmount: number;
  pctOfSupply: number | null;
  classification: HolderClass;
  /** Program that owns the controlling account (System Program for a wallet). */
  ownerProgram: string | null;
}

export interface HolderOwnerTotals {
  owner: string;
  uiAmount: number;
  accounts: number;
  pctOfSupply: number | null;
}

export interface HolderDistribution {
  available: boolean;
  /** Exact provider/parse error when the sample could not be produced. */
  reason: string | null;
  /** Slot the sample was read at, when the provider reported one. */
  slot: number | null;
  fetchedAt: string;
  ageSeconds: number;
  stale: boolean;
  supplyUi: number | null;
  accountsSampled: number;
  uniqueOwners: number;
  walletsCounted: number;
  excludedPoolAccounts: number;
  excludedBurnAccounts: number;
  excludedProgramAccounts: number;
  invalidAccounts: number;
  top1Pct: number | null;
  top5Pct: number | null;
  top10Pct: number | null;
  top20Pct: number | null;
  owners: HolderOwnerTotals[];
  note: string;
}

export const HOLDER_NOTE =
  'Concentration is measured over the top 20 token accounts de-duplicated by controlling wallet, pools and burn addresses excluded; this is a sample, not the full holder population.';

export const HOLDER_CACHE_MS = 10 * 60_000;
export const HOLDER_STALE_AFTER_MS = 5 * 60_000;

const cache = new ProviderCache(() => HOLDER_CACHE_MS);

interface LargestAccounts {
  context?: { slot: number };
  value: { address: string; amount: string; uiAmount: number | null }[];
}

interface ParsedTokenAccount {
  data?: { parsed?: { info?: { mint?: string; owner?: string; state?: string; tokenAmount?: { uiAmount?: number | null } } } };
  owner?: string;
  executable?: boolean;
}

interface MultipleAccounts {
  context?: { slot: number };
  value: (ParsedTokenAccount | null)[];
}

export interface HolderSampleInput {
  mint: string;
  supplyUi: number | null;
  slot: number | null;
  fetchedAt: number;
  /** Raw `getTokenLargestAccounts` values. */
  largest: { address: string; uiAmount: number | null }[];
  /** Parsed token accounts, same order and length as `largest`. */
  tokenAccounts: (ParsedTokenAccount | null)[];
  /** Owner account info keyed by controlling wallet, for classification. */
  ownerAccounts: Map<string, { owner: string | null; executable: boolean } | null>;
}

function emptyDistribution(reason: string | null, extra: Partial<HolderDistribution> = {}): HolderDistribution {
  return {
    available: false,
    reason,
    slot: extra.slot ?? null,
    fetchedAt: extra.fetchedAt ?? new Date().toISOString(),
    ageSeconds: 0,
    stale: false,
    supplyUi: extra.supplyUi ?? null,
    accountsSampled: extra.accountsSampled ?? 0,
    uniqueOwners: 0,
    walletsCounted: 0,
    excludedPoolAccounts: 0,
    excludedBurnAccounts: 0,
    excludedProgramAccounts: 0,
    invalidAccounts: 0,
    top1Pct: null,
    top5Pct: null,
    top10Pct: null,
    top20Pct: null,
    owners: [],
    note: HOLDER_NOTE,
  };
}

function classify(owner: string, ownerProgram: string | null, executable: boolean | undefined): HolderClass {
  if (owner === SYSTEM_PROGRAM) return 'burn'; // the incinerator address holds burned supply
  if (executable) return 'program';
  if (ownerProgram === SYSTEM_PROGRAM) return 'wallet';
  if (ownerProgram && KNOWN_POOL_PROGRAMS.has(ownerProgram)) return 'pool';
  if (!ownerProgram) return 'unknown';
  return 'program';
}

/** Pure: turn raw RPC values into a distribution. No network, so the edge cases are testable. */
export function classifyHolderAccounts(input: HolderSampleInput): HolderDistribution {
  const { supplyUi } = input;
  if (supplyUi === null || !(supplyUi > 0)) {
    return emptyDistribution('token supply unavailable', {
      slot: input.slot,
      fetchedAt: new Date(input.fetchedAt).toISOString(),
      accountsSampled: input.largest.length,
    });
  }
  if (input.largest.length === 0) {
    return emptyDistribution('provider returned no token accounts', {
      slot: input.slot,
      fetchedAt: new Date(input.fetchedAt).toISOString(),
      supplyUi,
    });
  }

  const samples: HolderAccountSample[] = [];
  let invalid = 0;
  input.largest.forEach((account, i) => {
    const parsed = input.tokenAccounts[i];
    const info = parsed?.data?.parsed?.info;
    const owner = typeof info?.owner === 'string' ? info.owner : null;
    const program = parsed?.owner ?? null;
    // A token account for a different mint, or an unreadable one, tells us nothing about this token.
    if (!info || info.mint !== input.mint || !owner || ![TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(program ?? '')) {
      invalid += 1;
      return;
    }
    const ownerInfo = input.ownerAccounts.get(owner) ?? null;
    samples.push({
      address: account.address,
      owner,
      uiAmount: account.uiAmount ?? info.tokenAmount?.uiAmount ?? 0,
      pctOfSupply: ((account.uiAmount ?? 0) / supplyUi) * 100,
      classification: classify(owner, ownerInfo?.owner ?? null, ownerInfo?.executable),
      ownerProgram: ownerInfo?.owner ?? null,
    });
  });

  const byOwner = new Map<string, HolderOwnerTotals>();
  let pool = 0;
  let burn = 0;
  let program = 0;
  for (const s of samples) {
    if (s.classification === 'pool') {
      pool += 1;
      continue;
    }
    if (s.classification === 'burn') {
      burn += 1;
      continue;
    }
    if (s.classification !== 'wallet') {
      program += 1;
      continue;
    }
    const owner = s.owner!;
    const existing = byOwner.get(owner);
    if (existing) {
      existing.uiAmount += s.uiAmount;
      existing.accounts += 1;
      existing.pctOfSupply = (existing.uiAmount / supplyUi) * 100;
    } else {
      byOwner.set(owner, {
        owner,
        uiAmount: s.uiAmount,
        accounts: 1,
        pctOfSupply: (s.uiAmount / supplyUi) * 100,
      });
    }
  }

  const owners = [...byOwner.values()].sort((a, b) => b.uiAmount - a.uiAmount);
  const sumTop = (n: number) => owners.slice(0, n).reduce((acc, o) => acc + o.uiAmount, 0);
  const pct = (n: number) => (owners.length ? (sumTop(n) / supplyUi) * 100 : null);

  const fetchedAt = new Date(input.fetchedAt).toISOString();
  return {
    available: owners.length > 0,
    reason: owners.length > 0 ? null : 'no wallet-controlled holders in the sampled accounts',
    slot: input.slot,
    fetchedAt,
    ageSeconds: 0,
    stale: false,
    supplyUi,
    accountsSampled: input.largest.length,
    uniqueOwners: owners.length,
    walletsCounted: owners.length,
    excludedPoolAccounts: pool,
    excludedBurnAccounts: burn,
    excludedProgramAccounts: program,
    invalidAccounts: invalid,
    top1Pct: pct(1),
    top5Pct: pct(5),
    top10Pct: pct(10),
    top20Pct: pct(20),
    owners,
    note: HOLDER_NOTE,
  };
}

export function freshnessOf(dist: HolderDistribution, now = Date.now(), staleAfterMs = HOLDER_STALE_AFTER_MS): HolderDistribution {
  const ageMs = Math.max(0, now - Date.parse(dist.fetchedAt));
  return { ...dist, ageSeconds: Math.round(ageMs / 1000), stale: ageMs > staleAfterMs };
}

export function clearHolderCache(): void {
  cache.clear();
}

export interface HolderOverrides extends RpcCallOverrides {
  /** Injectable clock (tests). */
  now?: () => number;
}

/**
 * Top holder accounts → controlling wallets → de-duplicated concentration.
 * Throws nothing: a provider failure is returned as `available: false` carrying the reason.
 */
export async function getHolderDistribution(mint: string, overrides: HolderOverrides = {}): Promise<HolderDistribution> {
  const now = overrides.now ?? (() => Date.now());
  const hit = await cache.load<HolderDistribution>(
    `holders:${mint}`,
    async () => {
      const fetchedAt = now();
      let supplyUi: number | null = null;
      let supplySlot: number | null = null;
      try {
        const info = await getMintInfo(mint, overrides);
        supplyUi = info.supplyUi;
        supplySlot = info.slot;
      } catch (err) {
        return emptyDistribution(`mint unreadable: ${err instanceof Error ? err.message : String(err)}`, {
          fetchedAt: new Date(fetchedAt).toISOString(),
        });
      }

      let largest: LargestAccounts;
      try {
        largest = await rpc<LargestAccounts>('getTokenLargestAccounts', [mint], overrides);
      } catch (err) {
        return emptyDistribution(err instanceof Error ? err.message : String(err), {
          slot: supplySlot,
          supplyUi,
          fetchedAt: new Date(fetchedAt).toISOString(),
        });
      }

      const top = (largest.value ?? []).slice(0, 20);
      if (top.length === 0) {
        return emptyDistribution('provider returned no token accounts', {
          slot: largest.context?.slot ?? supplySlot,
          supplyUi,
          fetchedAt: new Date(fetchedAt).toISOString(),
        });
      }

      let tokenAccounts: (ParsedTokenAccount | null)[] = top.map(() => null);
      try {
        const accounts = await rpc<MultipleAccounts>(
          'getMultipleAccounts',
          [top.map((t) => t.address), { encoding: 'jsonParsed' }],
          overrides,
        );
        tokenAccounts = accounts.value ?? tokenAccounts;
      } catch (err) {
        // Without the token accounts we cannot find the wallets; guessing would be worse.
        return emptyDistribution(`token accounts unreadable: ${err instanceof Error ? err.message : String(err)}`, {
          slot: largest.context?.slot ?? supplySlot,
          supplyUi,
          accountsSampled: top.length,
          fetchedAt: new Date(fetchedAt).toISOString(),
        });
      }

      const owners = [
        ...new Set(
          tokenAccounts
            .map((v) => v?.data?.parsed?.info?.owner)
            .filter((o): o is string => typeof o === 'string'),
        ),
      ];

      const ownerAccounts = new Map<string, { owner: string | null; executable: boolean } | null>();
      for (const owner of owners) ownerAccounts.set(owner, null);
      if (owners.length) {
        try {
          const accounts = await rpc<MultipleAccounts>('getMultipleAccounts', [owners, { encoding: 'jsonParsed' }], overrides);
          owners.forEach((owner, i) => {
            const acc = accounts.value?.[i];
            ownerAccounts.set(owner, acc ? { owner: acc.owner ?? null, executable: acc.executable === true } : null);
          });
        } catch {
          // Keep the nulls: holders still count, classification falls back to 'unknown' (excluded,
          // never counted as a verified wallet concentration).
        }
      }

      const dist = classifyHolderAccounts({
        mint,
        supplyUi,
        slot: largest.context?.slot ?? supplySlot,
        fetchedAt,
        largest: top.map((t) => ({ address: t.address, uiAmount: t.uiAmount ?? null })),
        tokenAccounts,
        ownerAccounts,
      });
      return { ...dist, ageSeconds: 0, stale: false };
    },
    HOLDER_STALE_AFTER_MS,
  );

  return freshnessOf(hit.value, now());
}
