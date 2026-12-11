/**
 * Wallet intelligence from real Helius transfer history.
 *
 * The rule this module enforces: a wallet holding a lot of a token is not evidence of edge.
 * Evidence is what the wallet did — net accumulation or distribution, over how long, how often.
 * Anything that cannot be computed from transfer data (realised PnL, win rate) is reported as
 * unavailable, and an unavailable component contributes nothing to the score.
 */
import { ProviderCache } from '../providers/health.js';
import { getHolderDistribution } from '../market-data/holders.js';
import type { SmartMoneySignal } from '../scanner/scoring.js';
import { ProviderUnavailableError, heliusConfigured, walletTransfers, type HeliusTransfer } from './helius.js';

export interface WalletActivity {
  owner: string;
  transfers: number;
  buys: number;
  sells: number;
  netTokens: number;
  firstActivityAt: string | null;
  lastActivityAt: string | null;
  holdingHours: number | null;
  tradesPerDay: number | null;
  accumulating: boolean;
  distributing: boolean;
}

export interface SmartMoneyAnalysis {
  available: boolean;
  reason: string | null;
  signal: SmartMoneySignal | null;
  walletsRequested: number;
  walletsAnalyzed: number;
  accumulating: number;
  distributing: number;
  inactive: number;
  detail: string;
  /** Metrics that transfer data cannot answer; they are never treated as positive. */
  unavailable: string[];
  wallets: WalletActivity[];
}

export const SMART_MONEY_UNAVAILABLE = [
  'realized PnL (needs a trustworthy price at every trade)',
  'win rate (needs closed round trips with priced entries and exits)',
  'holder population beyond the top 20 token accounts',
] as const;

export const SMART_MONEY_MAX_WALLETS = 5;
export const SMART_MONEY_MIN_ACTIVE = 2;

/** Pure scoring over already-fetched transfers, so the boundaries are testable without HTTP. */
export function analyzeTransfers(
  owners: string[],
  transfersByOwner: Map<string, HeliusTransfer[]>,
  nowMs: number,
): SmartMoneyAnalysis {
  const wallets: WalletActivity[] = owners.map((owner) => {
    const transfers = (transfersByOwner.get(owner) ?? []).slice().sort((a, b) => a.timestamp - b.timestamp);
    let buys = 0;
    let sells = 0;
    let netTokens = 0;
    for (const t of transfers) {
      if (t.direction === 'in') {
        buys += 1;
        netTokens += t.amount;
      } else {
        sells += 1;
        netTokens -= t.amount;
      }
    }
    const first = transfers[0]?.timestamp ?? null;
    const last = transfers[transfers.length - 1]?.timestamp ?? null;
    const spanHours = first !== null && last !== null ? Math.max(0, last - first) / 3_600 : 0;
    return {
      owner,
      transfers: transfers.length,
      buys,
      sells,
      netTokens,
      firstActivityAt: first !== null ? new Date(first * 1000).toISOString() : null,
      lastActivityAt: last !== null ? new Date(last * 1000).toISOString() : null,
      holdingHours: first !== null ? Math.round((Math.max(nowMs / 1000, last ?? first) - first) / 36) / 100 : null,
      tradesPerDay: transfers.length && spanHours > 0 ? Math.round((transfers.length / (spanHours / 24)) * 10) / 10 : null,
      accumulating: netTokens > 0 && buys > 0,
      distributing: netTokens < 0 && sells > 0,
    };
  });

  const active = wallets.filter((w) => w.transfers > 0);
  const accumulating = active.filter((w) => w.accumulating).length;
  const distributing = active.filter((w) => w.distributing).length;

  const base: SmartMoneyAnalysis = {
    available: false,
    reason: null,
    signal: null,
    walletsRequested: owners.length,
    walletsAnalyzed: wallets.length,
    accumulating,
    distributing,
    inactive: wallets.length - active.length,
    detail: '',
    unavailable: [...SMART_MONEY_UNAVAILABLE],
    wallets,
  };

  if (owners.length === 0) {
    return { ...base, reason: 'no holder wallets to analyse' };
  }
  if (active.length === 0) {
    return { ...base, reason: 'no transfer history for the sampled holder wallets' };
  }
  if (active.length < SMART_MONEY_MIN_ACTIVE) {
    return { ...base, reason: `only ${active.length} holder wallet has transfer history (need ${SMART_MONEY_MIN_ACTIVE})` };
  }

  // Net flow across active wallets decides the signal; a big balance by itself moves nothing.
  const score = Math.min(100, Math.max(0, 50 + (50 * (accumulating - distributing)) / active.length));
  const detail = `${active.length} holder wallets traded this token: ${accumulating} accumulating, ${distributing} distributing${base.inactive ? `, ${base.inactive} inactive` : ''}`;

  return {
    ...base,
    available: true,
    signal: { score: Math.round(score * 10) / 10, wallets: active.length, detail },
    detail,
  };
}

const cache = new ProviderCache(() => 5 * 60_000);

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SmartMoneyOptions {
  now?: () => number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  maxWallets?: number;
}

/** Fetch transfer history for each wallet and analyse it. Failure → available:false, never a score. */
export async function analyzeSmartMoney(mint: string, owners: string[], opts: SmartMoneyOptions = {}): Promise<SmartMoneyAnalysis> {
  const now = opts.now ?? (() => Date.now());
  const selected = owners.slice(0, opts.maxWallets ?? SMART_MONEY_MAX_WALLETS);
  if (!heliusConfigured()) {
    return {
      available: false,
      reason: 'HELIUS_API_KEY is not configured',
      signal: null,
      walletsRequested: selected.length,
      walletsAnalyzed: 0,
      accumulating: 0,
      distributing: 0,
      inactive: 0,
      detail: '',
      unavailable: [...SMART_MONEY_UNAVAILABLE],
      wallets: [],
    };
  }

  const transfersByOwner = new Map<string, HeliusTransfer[]>();
  try {
    for (const owner of selected) {
      transfersByOwner.set(
        owner,
        await walletTransfers(owner, {
          mint,
          limit: 100,
          timeoutMs: opts.timeoutMs,
          fetchImpl: opts.fetchImpl,
          sleepImpl: opts.sleepImpl ?? sleep,
          now: opts.now,
        }),
      );
    }
  } catch (err) {
    const reason = err instanceof ProviderUnavailableError || err instanceof Error ? err.message : String(err);
    return {
      available: false,
      reason: `helius wallet history unavailable: ${reason}`,
      signal: null,
      walletsRequested: selected.length,
      walletsAnalyzed: transfersByOwner.size,
      accumulating: 0,
      distributing: 0,
      inactive: 0,
      detail: '',
      unavailable: [...SMART_MONEY_UNAVAILABLE],
      wallets: [],
    };
  }

  return analyzeTransfers(selected, transfersByOwner, now());
}

export interface SmartMoneyProvider {
  (mint: string): Promise<SmartMoneySignal | null>;
}

export interface SmartMoneyProviderOptions {
  /** Extra wallet candidates from another source, if one ever exists again. Merged, never doubled. */
  extraWallets?: (mint: string) => Promise<string[]>;
  maxWallets?: number;
  /** Cache key prefix: two providers with different candidates must not share entries. */
  cacheKeyPrefix?: string;
}

/**
 * Round-robin merge of two candidate lists, de-duplicated by wallet. Interleaving rather than
 * concatenating is deliberate: holders alone can fill every slot, which would make the extra
 * source decorative. One wallet appears once, however many sources named it.
 */
export function mergeWalletCandidates(primary: string[], secondary: string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const max = Math.max(primary.length, secondary.length);
  for (let i = 0; i < max && out.length < limit; i += 1) {
    for (const list of [primary, secondary]) {
      const wallet = list[i];
      if (!wallet || seen.has(wallet)) continue;
      seen.add(wallet);
      out.push(wallet);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * Scanner-facing provider: holder wallets (+ optional extra active wallets) → transfer history →
 * signal. Returns null (missing, not neutral) whenever the evidence is not there.
 */
export function createSmartMoneyProvider(opts: SmartMoneyProviderOptions = {}): SmartMoneyProvider {
  const prefix = opts.cacheKeyPrefix ?? (opts.extraWallets ? 'smart+extra' : 'smart');
  const limit = opts.maxWallets ?? SMART_MONEY_MAX_WALLETS;
  return async (mint) => {
    if (!heliusConfigured()) return null;
    try {
      const hit = await cache.load(`${prefix}:${mint}`, async () => {
        const holders = await getHolderDistribution(mint);
        const holderOwners = holders.available ? holders.owners.map((o) => o.owner) : [];
        let extra: string[] = [];
        if (opts.extraWallets) {
          try {
            extra = await opts.extraWallets(mint);
          } catch {
            // A failed candidate source is not evidence: the holder sample still decides.
            extra = [];
          }
        }
        const owners = extra.length > 0 ? mergeWalletCandidates(holderOwners, extra, limit) : holderOwners.slice(0, limit);
        if (owners.length === 0) return null;
        const analysis = await analyzeSmartMoney(mint, owners, { maxWallets: limit });
        return analysis.available ? analysis.signal : null;
      });
      return hit.value;
    } catch {
      return null;
    }
  };
}

export const defaultSmartMoneyProvider: SmartMoneyProvider = createSmartMoneyProvider();

export function clearSmartMoneyCache(): void {
  cache.clear();
}
