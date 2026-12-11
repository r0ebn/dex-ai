/**
 * X narrative layer via Monid (DEX AI 2.0). Recorded, never a gate — the first
 * week of data decides whether chatter predicts anything at all.
 *
 * Narrow by design: only score-lane candidates that passed every gate (never
 * P6, whose window is 150 seconds), the contract address is searched first
 * because a ticker collides with a hundred other coins, one call per
 * candidate, cached per mint, and a hard daily budget counted in the database.
 * Without MONID_API_KEY the layer is simply off and says so in the record.
 *
 * Transport is Monid's documented run endpoint (`POST /v1/run` with provider,
 * endpoint, input; bearer key). The default provider/endpoint is the free X
 * search verified on 10 Dec 2026, whose honest limit is known: it is not
 * real-time and fresh posts can be missing, which is exactly why this layer
 * only records. MONID_X_PROVIDER / MONID_X_ENDPOINT point it at a paid search
 * (for example a TikHub twitter search) without a code change. The live
 * response shape of either has not been verified from the trading machine, so
 * parsing walks the payload defensively and reports what it could not read.
 */
import type { Db } from '../db/client.js';
import { resolveEnvValue } from '../config/env.js';
import { asArray, asNum, asRecord, asStr, dayStartIso, fetchGuardJson, readGuardCache, recordUsage, usageSince, writeGuardCache } from './guard-common.js';

export const MONID_PROVIDER = 'monid';
const CACHE_TTL_MS = 24 * 3_600_000;

export interface NarrativeVerdict {
  state: 'recorded' | 'unavailable';
  query: string | null;
  mentions: number | null;
  uniqueAuthors: number | null;
  totalViews: number | null;
  bigAccounts: number | null;
  /** Many small accounts saying near-identical things at once. */
  stagedFlag: boolean;
  reasons: string[];
  checkedAt: string;
}

const unavailable = (reason: string, now: Date): NarrativeVerdict => ({
  state: 'unavailable',
  query: null,
  mentions: null,
  uniqueAuthors: null,
  totalViews: null,
  bigAccounts: null,
  stagedFlag: false,
  reasons: [reason],
  checkedAt: now.toISOString(),
});

/** Posts may sit at the top level or under result/data/output/items; find the first array of objects. */
function findPosts(raw: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 4) return [];
  if (Array.isArray(raw)) {
    const objects = raw.filter((v) => v && typeof v === 'object') as Record<string, unknown>[];
    return objects.length ? objects : [];
  }
  const record = asRecord(raw);
  for (const key of ['result', 'data', 'output', 'items', 'posts', 'tweets', 'results']) {
    if (key in record) {
      const found = findPosts(record[key], depth + 1);
      if (found.length) return found;
    }
  }
  return [];
}

export function parseNarrative(raw: unknown, query: string, now = new Date()): NarrativeVerdict {
  const posts = findPosts(raw);
  if (posts.length === 0) {
    return {
      state: 'recorded',
      query,
      mentions: 0,
      uniqueAuthors: 0,
      totalViews: 0,
      bigAccounts: 0,
      stagedFlag: false,
      reasons: ['no posts could be read from the response (it may genuinely be quiet, or the response shape is not recognised yet)'],
      checkedAt: now.toISOString(),
    };
  }
  const authorOf = (p: Record<string, unknown>): string | null =>
    asStr(p.author) ?? asStr(p.username) ?? asStr(p.user) ?? asStr(asRecord(p.author).username) ?? asStr(asRecord(p.user).screen_name);
  const textOf = (p: Record<string, unknown>): string => (asStr(p.text) ?? asStr(p.full_text) ?? asStr(p.content) ?? '').toLowerCase();
  const followersOf = (p: Record<string, unknown>): number | null =>
    asNum(p.followers) ?? asNum(p.followerCount) ?? asNum(asRecord(p.author).followers) ?? asNum(asRecord(p.user).followers_count);

  const authors = new Set(posts.map(authorOf).filter((a): a is string => a !== null));
  const views = posts.reduce((s, p) => s + (asNum(p.views) ?? asNum(p.viewCount) ?? asNum(p.impressions) ?? 0), 0);
  const big = posts.filter((p) => (followersOf(p) ?? 0) >= 50_000).length;
  // Staged chatter: several posts whose first eight words are identical.
  const openings = new Map<string, number>();
  for (const post of posts) {
    const opening = textOf(post).split(/\s+/).filter(Boolean).slice(0, 8).join(' ');
    if (opening) openings.set(opening, (openings.get(opening) ?? 0) + 1);
  }
  const stagedFlag = [...openings.values()].some((count) => count >= 3);
  return {
    state: 'recorded',
    query,
    mentions: posts.length,
    uniqueAuthors: authors.size,
    totalViews: views,
    bigAccounts: big,
    stagedFlag,
    reasons: stagedFlag ? ['several accounts wrote exactly the same opening: staged chatter suspected'] : [],
    checkedAt: now.toISOString(),
  };
}

export interface NarrativeClient {
  readonly configured: boolean;
  look(mint: string, symbol: string | null): Promise<NarrativeVerdict>;
}

export function createNarrativeClient(opts: {
  db: Db;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  dailyBudget?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}): NarrativeClient {
  const now = opts.now ?? (() => new Date());
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey !== undefined ? opts.apiKey : resolveEnvValue('MONID_API_KEY', env).value;
  const budget = opts.dailyBudget ?? Number(env.MONID_DAILY_BUDGET ?? 20);
  const provider = env.MONID_X_PROVIDER?.trim() || 'sft';
  const endpoint = env.MONID_X_ENDPOINT?.trim() || '/free/x/search';

  return {
    configured: Boolean(apiKey),
    async look(mint, _symbol) {
      if (!apiKey) return unavailable('MONID_API_KEY is empty; the narrative layer is gracefully off', now());
      const cached = readGuardCache<NarrativeVerdict>(opts.db, MONID_PROVIDER, mint, CACHE_TTL_MS, now());
      if (cached) return cached;
      if (usageSince(opts.db, MONID_PROVIDER, dayStartIso(now())) >= budget) {
        return unavailable(`the daily Monid budget (${budget} calls) is used up`, now());
      }
      // Contract address first and only: one call per candidate is the budget rule,
      // and a $TICKER search would mostly measure other coins with the same name.
      const query = mint;
      try {
        const raw = await fetchGuardJson('https://api.monid.ai/v1/run', {
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: { provider, endpoint, input: { body: { query, limit: 10 } } },
          timeoutMs: 30_000,
        });
        const verdict = parseNarrative(raw, query, now());
        recordUsage(opts.db, MONID_PROVIDER, true, `${provider}${endpoint}`, now());
        writeGuardCache(opts.db, MONID_PROVIDER, mint, verdict, now());
        return verdict;
      } catch (err) {
        recordUsage(opts.db, MONID_PROVIDER, false, err instanceof Error ? err.message : 'failed', now());
        return unavailable('the Monid call failed; no narrative recorded for this candidate', now());
      }
    },
  };
}
