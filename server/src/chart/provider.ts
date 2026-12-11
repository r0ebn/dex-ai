import { TtlCache } from '../market-data/http.js';
import { RateLimitedError, createGeckoBudget, getSharedGeckoBudget, type GeckoBudget } from '../intelligence/market/gecko-budget.js';
import { isRetryableStatus } from '../intelligence/market/http-status.js';
import { GECKO_DEFAULT_BASE_URL, GECKO_DEFAULT_RPM } from '../intelligence/market/geckoterminal.js';
import { TIMEFRAME_META } from './timeframes.js';
import { sanitize } from './ohlcv.js';
import type { Candle, CandleSeries, Timeframe } from './types.js';

/**
 * OHLCV provider. GeckoTerminal's public API is the only free source that returns real Solana DEX
 * candle history (DexScreener and Jupiter expose no OHLCV endpoint). It is read-only and keyless,
 * and its rate limit is per source address — so the egress budget is the one shared with the
 * market router (`intelligence/market/gecko-budget.ts`), not a second bucket of our own.
 *
 * Nothing here ever synthesises a candle: a failed or empty response is reported as such.
 */

export interface OhlcvProvider {
  readonly name: string;
  /** Real, provider-sourced candles for one pool and timeframe. Throws on transport failure. */
  fetchCandles(pairAddress: string, tf: Timeframe, limit: number): Promise<CandleSeries>;
}

export interface GeckoOptions {
  baseUrl?: string;
  requestsPerMinute?: number;
  /**
   * Ignored. The process-wide GeckoTerminal budget decides burst (its own small allowance), so a
   * per-provider value could only disagree with the shared limit; the field stays so existing
   * call sites type-check.
   */
  burst?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Base backoff when the provider answers 429/503 without a usable Retry-After. */
  retryDelayMs?: number;
  /** A Retry-After longer than this is obeyed by not retrying at all rather than waiting. */
  maxRetryWaitMs?: number;
  /** Longest this call will queue for a shared-budget slot before the chart falls back. */
  maxQueueWaitMs?: number;
  /** Shared egress budget; defaults to the process-wide one for this endpoint. */
  budget?: GeckoBudget;
}

interface GeckoOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: [number, number, number, number, number, number][];
    };
  };
}

const MAX_LIMIT = 1000;

/**
 * How long a fetched series may be reused. Analysis only reads completed bars, so a 4 h candle
 * cannot change more often than every 4 h: re-asking every 20 s for every timeframe of every token
 * is what exhausted GeckoTerminal's shared keyless budget and produced the 429s. Lower timeframes
 * keep a short TTL because their newest completed bar is minutes old.
 */
export function cacheTtlMs(tf: Timeframe): number {
  const barMs = TIMEFRAME_META[tf].seconds * 1000;
  return Math.round(Math.min(15 * 60_000, Math.max(20_000, barMs / 4)));
}

/** How long a pair+timeframe is left alone after the provider signals its budget is spent. */
const BACKOFF_MS = 60_000;
const BACKOFF_MAX_MS = 10 * 60_000;

/**
 * Retry-After is either delta-seconds or an HTTP-date. `0` is not a usable wait — the keyless
 * endpoint sends it on every 429 — and neither is anything unparseable, so both return null and
 * the caller applies its own backoff instead of retrying into an exhausted bucket.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  if (Number.isFinite(seconds)) return null;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  const wait = at - nowMs;
  return wait > 0 ? wait : null;
}export function createGeckoProvider(opts: GeckoOptions = {}): OhlcvProvider {
  const baseUrl = (opts.baseUrl ?? process.env.GECKO_BASE_URL ?? GECKO_DEFAULT_BASE_URL).replace(/\/$/, '');
  const rpm = opts.requestsPerMinute ?? Number(process.env.GECKO_REQUESTS_PER_MINUTE ?? GECKO_DEFAULT_RPM);
  const rpmValue = Number.isFinite(rpm) && rpm >= 1 ? rpm : GECKO_DEFAULT_RPM;
  // An injected transport is not this host's egress (tests, fixtures), so it gets its own bucket;
  // the real endpoint is rate limited per source address and shares ours.
  const budget = opts.budget ?? (opts.fetchImpl ? createGeckoBudget({ rpm: rpmValue }) : getSharedGeckoBudget(baseUrl, rpmValue));
  const cache = new TtlCache(200);
  const inFlight = new Map<string, Promise<CandleSeries>>();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const maxRetryWaitMs = opts.maxRetryWaitMs ?? 30_000;
  // Budget busy is not a failure to retry: the analysis falls back to stored candles at once.
  const maxQueueWaitMs = opts.maxQueueWaitMs ?? 1_500;

  async function load(pairAddress: string, tf: Timeframe, limit: number): Promise<CandleSeries> {
    const backoffKey = `fail:${tf}:${pairAddress}`;
    if (cache.get<number>(backoffKey) !== undefined) {
      throw new Error(`GeckoTerminal rate limited for ${tf} OHLCV (backing off)`);
    }
    const meta = TIMEFRAME_META[tf];
    const url =
      `${baseUrl}/networks/solana/pools/${encodeURIComponent(pairAddress)}/ohlcv/${meta.unit}` +
      `?aggregate=${meta.aggregate}&limit=${limit}&currency=usd&token=base`;

    let json: GeckoOhlcvResponse | undefined;
    // A chart analysis fans out to six timeframes at once, which trips GeckoTerminal's burst cap
    // (429) on a healthy key-less budget. One bounded retry with the server's own Retry-After is
    // enough to finish the fan-out; a second failure is still reported as a failure.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        // Charts are opportunistic: when the shared budget cannot give a slot quickly, the analysis
        // uses stored candles and says so instead of holding the scan behind a queue.
        await budget.acquire(maxQueueWaitMs);
      } catch (err) {
        if (err instanceof RateLimitedError) {
          cache.set(backoffKey, now(), Math.min(Math.max(err.waitMs, BACKOFF_MS), BACKOFF_MAX_MS));
          throw new Error(`GeckoTerminal rate limited for ${tf} OHLCV (budget spent, ${Math.ceil(err.waitMs / 1000)}s)`);
        }
        throw err;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
        if (res.ok) {
          json = (await res.json()) as GeckoOhlcvResponse;
          break;
        }
        const retryable = isRetryableStatus(res.status);
        if (!retryable) throw new Error(`GeckoTerminal ${res.status} for ${tf} OHLCV`);
        const header = res.headers?.get?.('retry-after') ?? null;
        const waitMs = parseRetryAfter(header, now()) ?? opts.retryDelayMs ?? 2_000;
        const lastAttempt = attempt === 1;
        // The whole process backs off for as long as this call waits, so the other caller (Chart
        // Intelligence or the router) cannot spend the same exhausted budget meanwhile.
        budget.trip(waitMs);
        // The provider names how long to stay away. When that is longer than we are willing to
        // hold this call, do not retry early: back off for the full time it asked for and fail.
        if (lastAttempt || waitMs > maxRetryWaitMs) {
          cache.set(backoffKey, now(), Math.min(Math.max(waitMs, BACKOFF_MS), BACKOFF_MAX_MS));
          // Nothing else should ask again for this pair during the backoff window: the cooldown
          // outlives the call that just failed, unlike the wait this attempt observed.
          budget.trip(Math.min(Math.max(waitMs, BACKOFF_MS), BACKOFF_MAX_MS));
          throw new Error(
            waitMs > maxRetryWaitMs
              ? `GeckoTerminal ${res.status} for ${tf} OHLCV (provider asked to wait ${Math.round(waitMs / 1000)}s; not retrying early)`
              : `GeckoTerminal ${res.status} for ${tf} OHLCV`,
          );
        }
        // Budget is spent: stop the rest of this cycle from re-asking for this pair+timeframe.
        cache.set(backoffKey, now(), Math.max(BACKOFF_MS, waitMs));
        await new Promise((r) => setTimeout(r, waitMs));
      } finally {
        clearTimeout(timeout);
      }
    }
    if (!json) throw new Error(`GeckoTerminal returned no body for ${tf} OHLCV`);
    const list = json.data?.attributes?.ohlcv_list ?? [];
    const raw: Candle[] = list.map(([time, open, high, low, close, volume]) => ({
      time: Number(time),
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      volume: Number(volume),
    }));
    const { candles } = sanitize(raw, tf);
    return { timeframe: tf, candles, provider: 'geckoterminal', fetchedAt: new Date(now()).toISOString() };
  }

  return {
    name: 'geckoterminal',
    async fetchCandles(pairAddress: string, tf: Timeframe, limit: number): Promise<CandleSeries> {
      const capped = Math.max(2, Math.min(MAX_LIMIT, Math.floor(limit)));
      // The entry is keyed by pair+timeframe, holds the largest series fetched and lives for a
      // fraction of one bar (see cacheTtlMs), so a burst of callers cannot spend the rate limit
      // twice on the same request and a later caller asking for fewer bars is served from it.
      const key = `${pairAddress}:${tf}`;
      const hit = cache.get<{ series: CandleSeries; limit: number }>(key);
      if (hit && hit.limit >= capped) return { ...hit.series, candles: hit.series.candles.slice(-capped) };
      // Single-flight: concurrent callers for the same key share one network request.
      const running = inFlight.get(key);
      if (running) return running;
      const task = load(pairAddress, tf, capped)
        .then((series) => {
          cache.set(key, { series, limit: capped }, cacheTtlMs(tf));
          return series;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, task);
      return task;
    },
  };
}

/**
 * Aggregate our own observed price snapshots into coarse candles, for tokens the provider has no
 * history for. Only real observations are used: a bucket with no snapshot simply does not exist,
 * and callers see the gap through the data-quality report.
 */
export function candlesFromSnapshots(
  snapshots: { at: string; priceUsd: number }[],
  tf: Timeframe,
): Candle[] {
  const size = TIMEFRAME_META[tf].seconds;
  const sorted = snapshots
    .map((s) => ({ t: Math.floor(Date.parse(s.at) / 1000), p: s.priceUsd }))
    .filter((s) => Number.isFinite(s.t) && Number.isFinite(s.p) && s.p > 0)
    .sort((a, b) => a.t - b.t);

  const out: Candle[] = [];
  for (const point of sorted) {
    const start = Math.floor(point.t / size) * size;
    const last = out[out.length - 1];
    if (!last || last.time !== start) {
      out.push({ time: start, open: point.p, high: point.p, low: point.p, close: point.p, volume: 0 });
      continue;
    }
    last.high = Math.max(last.high, point.p);
    last.low = Math.min(last.low, point.p);
    last.close = point.p;
  }
  return out;
}
