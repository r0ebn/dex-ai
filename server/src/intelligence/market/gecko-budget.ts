import { RateLimiter } from '../../market-data/http.js';

/**
 * GeckoTerminal's public API is keyless, so the rate limit it enforces is per source address, not
 * per caller: every client in this process shares one budget, and so does everything else that
 * egresses from the same host. Two independent limiters (Chart Intelligence and the market router)
 * used to allow up to twice the configured rate and produced a 429 on roughly half of the scan
 * requests.
 *
 * One process-wide budget — a single token bucket plus one shared 429 cooldown — keeps the whole
 * process inside the configured rate, and stops a known-exhausted provider from being hammered by
 * whichever caller happens to come next.
 */
export interface GeckoBudget {
  /** Resolves when a slot is free; throws RateLimitedError instead of waiting past the deadline. */
  acquire(deadlineMs?: number): Promise<void>;
  /** Milliseconds until the current shared cooldown ends (0 when not cooling down). */
  blockedForMs(): number;
  /** Estimated wait for the next free slot, cooldown included, without waiting. */
  waitEstimateMs(): number;
  /** Records a 429 for the whole process. */
  trip(waitMs: number): void;
  /** Current rate the bucket permits, requests per minute. */
  rpm(): number;
}

export class RateLimitedError extends Error {
  readonly waitMs: number;
  constructor(waitMs: number) {
    super(`GeckoTerminal cooling down for ${Math.ceil(waitMs / 1000)}s`);
    this.name = 'RateLimitedError';
    this.waitMs = waitMs;
  }
}

/** Timer and clock granularity: a cooldown this close to expiry is treated as already over. */
const COOLDOWN_EPSILON_MS = 25;

/**
 * Back-to-back calls one scan may make before it has to wait for a refill. A chart analysis fans
 * out to six timeframes and a retry after a 429 spends a second slot, so a bucket of one refuses
 * the second half of every fan-out (and even its own retry) although the per-minute rate is fine.
 */
const DEFAULT_BURST = 3;

export function createGeckoBudget(opts: {
  rpm: number;
  /** A keyless shared pool penalises bursts: a small batch, never the whole minute at once. */
  burst?: number;
  now?: () => number;
}): GeckoBudget {
  const now = opts.now ?? Date.now;
  const burst = Math.max(1, Math.min(opts.rpm, opts.burst ?? DEFAULT_BURST));
  const limiter = new RateLimiter(opts.rpm, burst);
  let cooldownUntil = 0;

  return {
    async acquire(deadlineMs = 15_000) {
      const blocked = cooldownUntil - now();
      if (blocked > COOLDOWN_EPSILON_MS) throw new RateLimitedError(blocked);
      // Waiting inside a scan is a latency cost paid by every caller behind it: refuse rather than
      // queue when the slot is further away than the caller is willing to wait.
      const estimate = limiter.waitMsForNext();
      if (estimate > deadlineMs) throw new RateLimitedError(Math.max(estimate, blocked));
      await limiter.acquire();
      // A cooldown may have started while this call waited for its slot.
      const after = cooldownUntil - now();
      if (after > COOLDOWN_EPSILON_MS) throw new RateLimitedError(after);
    },
    blockedForMs() {
      return Math.max(0, cooldownUntil - now());
    },
    waitEstimateMs() {
      return Math.max(Math.max(0, cooldownUntil - now()), limiter.waitMsForNext());
    },
    trip(waitMs) {
      cooldownUntil = Math.max(cooldownUntil, now() + Math.max(0, waitMs));
    },
    rpm() {
      return opts.rpm;
    },
  };
}

const shared = new Map<string, GeckoBudget>();

/** One budget per endpoint, created on first use and shared by every client in the process. */
export function getSharedGeckoBudget(baseUrl: string, rpm: number): GeckoBudget {
  const key = `${baseUrl}|${rpm}`;
  let budget = shared.get(key);
  if (!budget) {
    budget = createGeckoBudget({ rpm });
    shared.set(key, budget);
  }
  return budget;
}

/** Test hook: drops every shared budget so a suite starts from a clean bucket. */
export function resetSharedGeckoBudgets(): void {
  shared.clear();
}
