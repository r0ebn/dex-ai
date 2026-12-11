/**
 * Solana Tracker client (DEX AI 2.0), deliberately thin.
 *
 * Endpoint verified from public documentation on 11 Dec 2026:
 * `GET https://data.solanatracker.io/tokens/{mint}` with an `x-api-key` header,
 * risk included in the token response as `risk: { score, rugged, risks[] }`
 * with score 1..10 where 10 is safest. The exact live payload has NOT been
 * verified from this machine (no key here), so parsing is defensive: unknown
 * shapes read as unavailable, never as clean, and every field we did read is
 * recorded with the decision.
 *
 * Use is narrow by design: only score-lane candidates that already passed every
 * other gate, one cached call per mint, a database-counted monthly budget
 * (free tier 2,500 by default), and a graceful off state when the key is empty
 * or the call fails — the decision records that, nothing crashes, and an
 * outage alone does not veto (RugCheck plus the on-chain facts already did the
 * refusing). A report that IS read and says rugged or very risky does veto.
 */
import type { Db } from '../db/client.js';
import { resolveEnvValue } from '../config/env.js';
import { asArray, asNum, asRecord, asStr, fetchGuardJson, monthStartIso, readGuardCache, recordUsage, usageSince, writeGuardCache } from './guard-common.js';

export const SOLANA_TRACKER_PROVIDER = 'solana_tracker';
const CACHE_TTL_MS = 12 * 3_600_000;
/** At or below this 1..10 safety score (10 = safest) the report vetoes. */
export const ST_VETO_SCORE = 3;

export interface SolanaTrackerVerdict {
  state: 'clean' | 'dirty' | 'unavailable';
  riskScore: number | null;
  rugged: boolean | null;
  risks: string[];
  /** Bundler/sniper/holder figures when the payload carried them, else null. */
  bundlerPct: number | null;
  sniperPct: number | null;
  holders: number | null;
  top10Pct: number | null;
  reasons: string[];
  checkedAt: string;
}

const unavailable = (reason: string, now: Date): SolanaTrackerVerdict => ({
  state: 'unavailable',
  riskScore: null,
  rugged: null,
  risks: [],
  bundlerPct: null,
  sniperPct: null,
  holders: null,
  top10Pct: null,
  reasons: [reason],
  checkedAt: now.toISOString(),
});

/** First numeric value among several plausible field spellings. */
const pick = (record: Record<string, unknown>, keys: string[]): number | null => {
  for (const key of keys) {
    const value = asNum(record[key]);
    if (value !== null) return value;
  }
  return null;
};

export function parseSolanaTracker(raw: unknown, now = new Date()): SolanaTrackerVerdict {
  const d = asRecord(raw);
  const risk = asRecord(d.risk);
  if (Object.keys(risk).length === 0) return unavailable('the Solana Tracker response has no recognised risk block', now);
  const riskScore = asNum(risk.score);
  const rugged = typeof risk.rugged === 'boolean' ? risk.rugged : null;
  const risks = asArray(risk.risks)
    .map((r) => asStr(asRecord(r).name) ?? asStr(r))
    .filter((r): r is string => r !== null);
  const reasons: string[] = [];
  let dirty = false;
  if (rugged === true) {
    dirty = true;
    reasons.push('Solana Tracker flags this token as rugged');
  }
  if (riskScore !== null && riskScore <= ST_VETO_SCORE) {
    dirty = true;
    reasons.push(`Solana Tracker safety score ${riskScore}/10`);
  }
  const pools = asArray(d.pools).map((p) => asRecord(p));
  const pool = pools[0] ?? {};
  return {
    state: dirty ? 'dirty' : 'clean',
    riskScore,
    rugged,
    risks,
    bundlerPct: pick(risk, ['bundlerPercentage', 'bundlersPercentage', 'bundlerPct']) ?? pick(d, ['bundlerPercentage']),
    sniperPct: pick(risk, ['sniperPercentage', 'snipersPercentage', 'sniperPct']) ?? pick(d, ['sniperPercentage']),
    holders: pick(d, ['holders', 'holderCount', 'totalHolders']) ?? pick(pool, ['holders']),
    top10Pct: pick(risk, ['top10', 'top10Percentage', 'top10Pct']),
    reasons,
    checkedAt: now.toISOString(),
  };
}

export interface SolanaTrackerClient {
  readonly configured: boolean;
  check(mint: string): Promise<SolanaTrackerVerdict>;
}

export function createSolanaTrackerClient(opts: {
  db: Db;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  monthlyBudget?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}): SolanaTrackerClient {
  const now = opts.now ?? (() => new Date());
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey !== undefined ? opts.apiKey : resolveEnvValue('SOLANA_TRACKER_API_KEY', env).value;
  const budget = opts.monthlyBudget ?? Number(env.SOLANA_TRACKER_MONTHLY_BUDGET ?? 2_500);
  const baseUrl = (opts.baseUrl ?? 'https://data.solanatracker.io').replace(/\/$/, '');

  return {
    configured: Boolean(apiKey),
    async check(mint) {
      if (!apiKey) return unavailable('SOLANA_TRACKER_API_KEY is empty; this guard is gracefully off', now());
      const cached = readGuardCache<SolanaTrackerVerdict>(opts.db, SOLANA_TRACKER_PROVIDER, mint, CACHE_TTL_MS, now());
      if (cached) return cached;
      if (usageSince(opts.db, SOLANA_TRACKER_PROVIDER, monthStartIso(now())) >= budget) {
        return unavailable(`the monthly Solana Tracker budget (${budget}) is used up`, now());
      }
      try {
        const raw = await fetchGuardJson(`${baseUrl}/tokens/${encodeURIComponent(mint)}`, {
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          headers: { 'x-api-key': apiKey },
          timeoutMs: 10_000,
        });
        const verdict = parseSolanaTracker(raw, now());
        recordUsage(opts.db, SOLANA_TRACKER_PROVIDER, verdict.state !== 'unavailable', verdict.state, now());
        if (verdict.state !== 'unavailable') writeGuardCache(opts.db, SOLANA_TRACKER_PROVIDER, mint, verdict, now());
        return verdict;
      } catch (err) {
        recordUsage(opts.db, SOLANA_TRACKER_PROVIDER, false, err instanceof Error ? err.message : 'failed', now());
        return unavailable('the Solana Tracker call failed; the decision continues without this guard', now());
      }
    },
  };
}
