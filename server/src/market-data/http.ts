/**
 * Outbound HTTP for market data: per-bucket rate limiting, TTL cache, retry with
 * exponential backoff. Nothing here signs, spends or holds secrets — it is read-only.
 */

export class RateLimiter {
  private tokens: number;
  private lastRefill = Date.now();
  private readonly burst: number;

  /**
   * `burst` caps how many calls may leave back to back; the steady rate is still `perMinute`.
   * A provider that counts a short burst as abuse (GeckoTerminal does) needs the smaller burst.
   */
  constructor(private readonly perMinute: number, burst?: number) {
    this.burst = Math.max(1, Math.min(perMinute, Math.floor(burst ?? perMinute)));
    this.tokens = this.burst;
  }

  /** Blocks (asynchronously) until a token is available. */
  async acquire(cost = 1): Promise<void> {
    for (;;) {
      this.refill();
      if (this.tokens >= cost) {
        this.tokens -= cost;
        return;
      }
      const waitMs = Math.ceil(((cost - this.tokens) / this.perMinute) * 60_000);
      await new Promise((r) => setTimeout(r, Math.max(50, Math.min(waitMs, 2_000))));
    }
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.burst, this.tokens + (elapsed / 60_000) * this.perMinute);
    this.lastRefill = now;
  }

  get available(): number {
    this.refill();
    return Math.floor(this.tokens);
  }

  /** How long a caller would wait for the next token, without waiting. */
  waitMsForNext(cost = 1): number {
    this.refill();
    if (this.tokens >= cost) return 0;
    return Math.ceil(((cost - this.tokens) / this.perMinute) * 60_000);
  }
}

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

export class TtlCache {
  private readonly store = new Map<string, CacheEntry>();

  constructor(private readonly maxEntries = 500) {}

  get<T>(key: string): T | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value as T;
  }

  set(key: string, value: unknown, ttlMs: number): void {
    if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next();
      if (!oldest.done) this.store.delete(oldest.value);
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  clear(): void {
    this.store.clear();
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface FetchJsonOptions {
  limiter?: RateLimiter;
  attempts?: number;
  timeoutMs?: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchJson<T>(url: string, opts: FetchJsonOptions = {}): Promise<T> {
  const { limiter, attempts = 3, timeoutMs = 12_000, fetchImpl = fetch } = opts;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (limiter) await limiter.acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'dex-ai-autonomous-trader/0.1' },
      });
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after') ?? '');
        lastError = new HttpError(429, url, 'rate limited');
        // `retry-after: 0` (what the keyless endpoints actually send) is not a wait: retrying
        // immediately spends the next slot on the same exhausted bucket and earns another 429.
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1_000;
        await sleep(Math.min(10_000, waitMs));
        continue;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        lastError = new HttpError(res.status, url, `HTTP ${res.status} ${body.slice(0, 200)}`);
        // 4xx (other than 429) will not fix themselves.
        if (res.status < 500) throw lastError;
        continue;
      }
      const text = await res.text();
      if (!text) throw new HttpError(res.status, url, 'empty body');
      return JSON.parse(text) as T;
    } catch (err) {
      lastError = err as Error;
      if (err instanceof HttpError && err.status < 500 && err.status !== 429) throw err;
      if (attempt < attempts - 1) await sleep(400 * 2 ** attempt + Math.random() * 200);
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error(`request failed: ${url}`);
}
