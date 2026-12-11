/**
 * RugCheck client (DEX AI 2.0). Public read API, no key, about one request per
 * second, verdict cached per mint in the database. Rules follow the verified
 * rugcheck skill (Sesi 004): documented score bands (normalised ~21 / ~40,
 * higher = more risk), the bonding-curve traps (curve top-1 is not a holder,
 * LP rules only after graduation), and RugCheck as a negative filter only — a
 * clean report never adds score, it merely fails to refuse.
 *
 * Failure behaviour for the score lanes is explicit, never silent: a 404 or a
 * network failure falls back to the on-chain mint/freeze facts the scanner
 * already read through the RPC pool, and the decision records which path
 * decided. No report and no verified fallback means the candidate is refused.
 */
import type { Db } from '../db/client.js';
import type { SecurityFacts } from '../risk-engine/risk.js';
import { asArray, asNum, asRecord, asStr, fetchGuardJson, GuardHttpError, readGuardCache, recordUsage, writeGuardCache } from './guard-common.js';

export const RUGCHECK_PROVIDER = 'rugcheck';
const CACHE_TTL_MS = 6 * 3_600_000;
const MIN_GAP_MS = 1_000;

export type GuardState = 'clean' | 'dirty' | 'fallback_clean' | 'unknown';

export interface RugCheckVerdict {
  state: GuardState;
  source: 'rugcheck' | 'rpc_fallback' | 'none';
  scoreNormalised: number | null;
  band: 'good' | 'warning' | 'danger' | null;
  lpLockedPct: number | null;
  top10NonProgramPct: number | null;
  risks: { name: string; level: string }[];
  reasons: string[];
  checkedAt: string;
}

export function rugBand(scoreNormalised: number | null): RugCheckVerdict['band'] {
  if (scoreNormalised === null) return null;
  if (scoreNormalised > 40) return 'danger';
  if (scoreNormalised >= 21) return 'warning';
  return 'good';
}

/** Pure report assessment, so every hard flag can be unit-tested with a fixture. */
export function assessRugReport(raw: unknown, now = new Date()): RugCheckVerdict {
  const d = asRecord(raw);
  const scoreNormalised = asNum(d.score_normalised);
  const band = rugBand(scoreNormalised);
  const risks = asArray(d.risks).map((r) => {
    const risk = asRecord(r);
    return { name: asStr(risk.name) ?? 'unnamed risk', level: (asStr(risk.level) ?? 'warn').toLowerCase() };
  });
  const reasons: string[] = [];
  let dirty = false;
  const hard = (reason: string) => {
    dirty = true;
    reasons.push(reason);
  };

  if (d.rugged === true) hard('flagged as rugged by RugCheck');
  if (band === 'danger') hard(`RugCheck score ${scoreNormalised} in the danger band (>40)`);
  for (const risk of risks.filter((r) => r.level === 'danger')) hard(`danger risk: ${risk.name}`);
  if (asStr(d.mintAuthority)) hard('the mint authority is still alive');
  if (asStr(d.freezeAuthority)) hard('the freeze authority is still alive');

  // Holders: never sum raw top-10. Program accounts (AMM pools, the bonding
  // curve, lockers) are not holders; a newborn whose supply sits in the curve
  // reads as concentration unknown, not 100%.
  const known = asRecord(d.knownAccounts);
  const isProgram = (address: string | null): boolean => {
    if (!address) return false;
    const type = asStr(asRecord(known[address]).type)?.toUpperCase();
    return type === 'AMM' || type === 'LOCKER';
  };
  const holders = asArray(d.topHolders)
    .map((h) => asRecord(h))
    .filter((h) => !isProgram(asStr(h.owner)) && !isProgram(asStr(h.address)));
  const top10 = holders.length
    ? Math.round(holders.slice(0, 10).reduce((s, h) => s + (asNum(h.pct) ?? 0), 0) * 100) / 100
    : null;
  if (top10 !== null && top10 > 50) hard(`the 10 largest non-program holders hold ${top10}% of the supply`);

  // LP rules apply only to the primary non-curve market; a bonding curve has no LP yet.
  const markets = asArray(d.markets).map((m) => asRecord(m));
  const primary = markets.find((m) => (asStr(m.marketType) ?? '') !== 'pump_fun') ?? null;
  const lp = primary ? asRecord(primary.lp) : {};
  const lpLockedPct = primary ? asNum(lp.lpLockedPct) : null;
  if (primary && lpLockedPct !== null && lpLockedPct <= 0 && lp.lpBurn !== true && (asNum(lp.lpBurn) ?? 0) <= 0) {
    hard('the primary market LP is neither locked nor burned');
  } else if (primary && lpLockedPct !== null && lpLockedPct < 90) {
    reasons.push(`LP is only ${lpLockedPct}% locked (a note, not a rejection)`);
  }

  const transferFeePct = asNum(asRecord(d.transferFee).pct);
  if (transferFeePct !== null && transferFeePct > 10) hard(`a ${transferFeePct}% transfer fee`);
  const supply = asNum(asRecord(d.token).supply);
  const creatorBalance = asNum(d.creatorBalance);
  if (supply && supply > 0 && creatorBalance !== null && (creatorBalance / supply) * 100 > 5) {
    hard(`the creator still holds ${((creatorBalance / supply) * 100).toFixed(1)}% of the supply`);
  }
  if (!dirty && band === 'warning') reasons.push(`warning band (${scoreNormalised}); the risks were read and there is no hard flag`);

  return {
    state: dirty ? 'dirty' : 'clean',
    source: 'rugcheck',
    scoreNormalised,
    band,
    lpLockedPct,
    top10NonProgramPct: top10,
    risks,
    reasons,
    checkedAt: now.toISOString(),
  };
}

/** On-chain fallback: verified renounced authorities, or nothing. */
export function fallbackVerdict(security: SecurityFacts | null, why: string, now = new Date()): RugCheckVerdict {
  const base = {
    scoreNormalised: null,
    band: null,
    lpLockedPct: null,
    top10NonProgramPct: security?.top10HolderPct ?? null,
    risks: [] as { name: string; level: string }[],
    checkedAt: now.toISOString(),
  } as const;
  if (security?.verified && !security.mintAuthority && !security.freezeAuthority) {
    return {
      ...base,
      state: 'fallback_clean',
      source: 'rpc_fallback',
      reasons: [`RugCheck unavailable (${why}); the mint and freeze authorities are verified dead through RPC`],
    };
  }
  if (security?.verified && (security.mintAuthority || security.freezeAuthority)) {
    return {
      ...base,
      state: 'dirty',
      source: 'rpc_fallback',
      reasons: [`RugCheck unavailable (${why}); RPC shows an authority still alive`],
    };
  }
  return {
    ...base,
    state: 'unknown',
    source: 'none',
    reasons: [`RugCheck unavailable (${why}) and the on-chain facts are unverified`],
  };
}

export interface RugCheckClient {
  check(mint: string, security: SecurityFacts | null): Promise<RugCheckVerdict>;
}

export function createRugCheckClient(opts: {
  db: Db;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => Date;
  /** Tests set 0; production keeps about one request per second. */
  minGapMs?: number;
}): RugCheckClient {
  const now = opts.now ?? (() => new Date());
  const baseUrl = (opts.baseUrl ?? 'https://api.rugcheck.xyz').replace(/\/$/, '');
  const minGap = opts.minGapMs ?? MIN_GAP_MS;
  let queue: Promise<unknown> = Promise.resolve();
  let lastCallAt = 0;

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      const wait = lastCallAt + minGap - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastCallAt = Date.now();
      return work();
    });
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    async check(mint, security) {
      const cached = readGuardCache<RugCheckVerdict>(opts.db, RUGCHECK_PROVIDER, mint, CACHE_TTL_MS, now());
      if (cached) return cached;
      return serial(async () => {
        // A queued twin may have filled the cache while this call waited.
        const again = readGuardCache<RugCheckVerdict>(opts.db, RUGCHECK_PROVIDER, mint, CACHE_TTL_MS, now());
        if (again) return again;
        try {
          const raw = await fetchGuardJson(`${baseUrl}/v1/tokens/${encodeURIComponent(mint)}/report`, {
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
            timeoutMs: 10_000,
          });
          const verdict = assessRugReport(raw, now());
          recordUsage(opts.db, RUGCHECK_PROVIDER, true, verdict.state, now());
          writeGuardCache(opts.db, RUGCHECK_PROVIDER, mint, verdict, now());
          return verdict;
        } catch (err) {
          const why = err instanceof GuardHttpError ? `HTTP ${err.status}` : 'the network failed';
          recordUsage(opts.db, RUGCHECK_PROVIDER, false, why, now());
          // Failures are not cached: the next cycle may get a real report.
          return fallbackVerdict(security, why, now());
        }
      });
    },
  };
}
