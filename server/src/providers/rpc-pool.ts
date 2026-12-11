/**
 * Solana JSON-RPC pool. Read-only: it can fetch accounts, supplies, signatures and holder
 * lists, but it holds no keys and cannot sign.
 *
 * Endpoint order: the owner-configured `SOLANA_RPC_URL` (Alchemy) first, then a Helius RPC
 * endpoint if one is configured, and only then the free public endpoint. A fallback is used
 * **only** for methods that have been verified against that provider; `getTokenLargestAccounts`
 * is not on the default fallback list because it is the method the public endpoint rate-limits,
 * and a fallback that is known to fail just burns the retry budget. Override with
 * `SOLANA_RPC_FALLBACK_METHODS` (comma separated) once a method is proven on the fallback.
 *
 * Every request is rate limited, cached, de-duplicated and observed. A failure is returned as a
 * typed error — never as an empty result, because an empty holder list reads as "safe".
 */
import { RateLimiter } from '../market-data/http.js';
import { ProviderCache, recordFailure, recordSuccess } from './health.js';
import {
  LEGACY_SOLANA_RPC_URL_KEY,
  resolveSolanaRpcUrl,
  resolveHeliusRpcUrl,
  resolveHeliusApiKey,
  SOLANA_RPC_URL_KEY,
  type EnvSource,
} from '../config/env.js';

export class RpcError extends Error {
  constructor(
    message: string,
    readonly rateLimited = false,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface RpcEndpoint {
  name: string;
  url: string;
  limiter: RateLimiter;
  /** True for the free public endpoint used only because `SOLANA_RPC_URL` is missing. */
  unconfigured?: boolean;
}

/** Methods proven to work on a second provider; a fallback is not used for anything else. */
export const DEFAULT_FALLBACK_METHODS = [
  'getAccountInfo',
  'getMultipleAccounts',
  'getTokenSupply',
  'getSignaturesForAddress',
  'getTransaction',
  'getHealth',
] as const;

export function fallbackAllowed(method: string): boolean {
  const raw = process.env.SOLANA_RPC_FALLBACK_METHODS;
  if (raw !== undefined) {
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
    return list.includes(method);
  }
  return (DEFAULT_FALLBACK_METHODS as readonly string[]).includes(method);
}

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/** Limiters are per endpoint URL, so their token buckets survive between calls. */
const limiters = new Map<string, RateLimiter>();
let warnedAboutPublicPrimary = false;
let warnedAboutLegacyPrimary = false;
function limiterFor(name: string, url: string, perMinute: number, burst: number): RateLimiter {
  const key = `${name}|${url}|${perMinute}|${burst}`;
  let limiter = limiters.get(key);
  if (!limiter) {
    limiter = new RateLimiter(perMinute, burst);
    limiters.set(key, limiter);
  }
  return limiter;
}

/** Endpoints are built per call so tests can change the environment without a restart. */
export function rpcEndpoints(): RpcEndpoint[] {
  const setting = resolveSolanaRpcUrl();
  const configured = setting.url;
  const endpoints: RpcEndpoint[] = [];
  if (configured) {
    if (setting.source === 'legacy' && !warnedAboutLegacyPrimary) {
      warnedAboutLegacyPrimary = true;
      // The endpoint itself is unchanged; only the variable name is wrong. Never log the URL.
      console.warn(
        `rpc-pool: ${LEGACY_SOLANA_RPC_URL_KEY} is deprecated — to use ${SOLANA_RPC_URL_KEY} instead, save that entry with the value {{vault.${LEGACY_SOLANA_RPC_URL_KEY}}} (the Vault UI cannot rename an entry). The configured endpoint is in use either way.`,
      );
    }
    const name = /alchemy/i.test(configured) ? 'alchemy' : 'solana-rpc';
    const perMinute = positiveInt(process.env.SOLANA_RPC_RATE_LIMIT, 240);
    endpoints.push({ name, url: configured, limiter: limiterFor(name, configured, perMinute, 6) });
  } else {
    const name = 'public-rpc';
    const perMinute = positiveInt(process.env.SOLANA_RPC_RATE_LIMIT, 60);
    if (!warnedAboutPublicPrimary) {
      warnedAboutPublicPrimary = true;
      // Never a silent substitution: the console and the logs both say the configured endpoint is missing.
      console.warn(
        'rpc-pool: SOLANA_RPC_URL is not configured — using the free public endpoint. getTokenLargestAccounts is rate-limited there, so holder concentration comes from the keyless RugCheck report instead (cached per mint, labelled in the record). An own RPC is a freshness upgrade, not a requirement.',
      );
    }
    endpoints.push({
      name,
      url: 'https://api.mainnet-beta.solana.com',
      limiter: limiterFor(name, 'https://api.mainnet-beta.solana.com', perMinute, 2),
      unconfigured: true,
    });
  }

  const heliusKey = resolveHeliusApiKey();
  const heliusUrl = resolveHeliusRpcUrl() || (heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}` : null);
  if (heliusUrl && heliusUrl !== configured) {
    const perMinute = positiveInt(process.env.HELIUS_RPC_RATE_LIMIT, 120);
    endpoints.push({ name: 'helius-rpc', url: heliusUrl, limiter: limiterFor('helius-rpc', heliusUrl, perMinute, 4) });
  }
  return endpoints;
}

/** Method-level cooldowns, keyed `endpoint:method`. Reported by name only. */
const cooldowns = new Map<string, number>();
const COOLDOWN_MAX_MS = 5 * 60_000;
const RETRY_AFTER_CAP_MS = 20_000;

const cache = new ProviderCache(() => 60_000);
let inFlightCalls = 0;
const MAX_CONCURRENT = 3;

async function acquireCallSlot(): Promise<void> {
  while (inFlightCalls >= MAX_CONCURRENT) await new Promise((r) => setTimeout(r, 25));
  inFlightCalls += 1;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return null;
}

/** Cooldowns that are still running, per method, for status reporting. */
export function rpcCooldowns(now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, until] of cooldowns) {
    if (until > now) out[key.slice(key.indexOf(':') + 1)] = Math.ceil((until - now) / 1000);
  }
  return out;
}

const seenMethods = new Set<string>();


interface RpcEnvelope<T> {
  jsonrpc?: string;
  id?: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

let nextId = 1;

export interface RpcCallOptions {
  timeoutMs?: number;
  attempts?: number;
  /** Cache the result for this long. Omit to skip caching. */
  cacheTtlMs?: number;
  /** Inject for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable clock/sleep for tests. */
  now?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
  /** Endpoint override, for tests. */
  endpoints?: RpcEndpoint[];
}

interface AttemptOutcome<T> {
  ok: boolean;
  result?: T;
  retryAfterMs?: number;
  error?: RpcError;
  fatal?: boolean;
}

async function attempt<T>(
  endpoint: RpcEndpoint,
  method: string,
  params: unknown[],
  opts: Required<Pick<RpcCallOptions, 'timeoutMs' | 'attempts'>> & RpcCallOptions,
): Promise<AttemptOutcome<T>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleeper = opts.sleepImpl ?? sleep;
  let lastError: RpcError | undefined;
  let retryAfterMs: number | undefined;

  for (let tries = 0; tries < opts.attempts; tries += 1) {
    await endpoint.limiter.acquire();
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    try {
      const res = await fetchImpl(endpoint.url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      });
      const body = (await res.json().catch(() => null)) as RpcEnvelope<T> | null;

      if (res.status === 429) {
        retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), opts.now?.() ?? Date.now()) ?? 1_000;
        lastError = new RpcError(`${endpoint.name} rate limited ${method} (Retry-After ${Math.round(retryAfterMs / 1000)}s)`, true, 429);
        recordFailure(endpoint.name, method, lastError);
        if (retryAfterMs > RETRY_AFTER_CAP_MS) {
          // Honour the provider instead of retrying early: cool the method down and move on.
          const cooldown = Math.min(Math.max(retryAfterMs, 30_000), COOLDOWN_MAX_MS);
          cooldowns.set(`${endpoint.name}:${method}`, Date.now() + cooldown);
          return { ok: false, error: lastError, retryAfterMs, fatal: true };
        }
        await sleeper(retryAfterMs);
        continue;
      }

      if (res.status >= 500) {
        lastError = new RpcError(`${endpoint.name} ${method}: HTTP ${res.status}`, false, res.status);
        recordFailure(endpoint.name, method, lastError);
        if (tries < opts.attempts - 1) await sleeper(300 * 2 ** tries);
        continue;
      }

      if (!res.ok) {
        lastError = new RpcError(`${endpoint.name} ${method}: HTTP ${res.status}`, false, res.status);
        recordFailure(endpoint.name, method, lastError);
        return { ok: false, error: lastError, fatal: true };
      }

      if (body?.error) {
        const code = body.error.code;
        lastError = new RpcError(`${endpoint.name} ${method}: ${body.error.message}`, code === 429, res.status);
        recordFailure(endpoint.name, method, lastError);
        // -32601 method not found / -32602 invalid params will not fix themselves.
        const fatal = code === -32601 || code === -32602;
        if (!fatal && tries < opts.attempts - 1) await sleeper(300 * 2 ** tries);
        if (fatal) return { ok: false, error: lastError, fatal: true };
        continue;
      }

      if (body?.result === undefined) {
        lastError = new RpcError(`${endpoint.name} ${method}: empty result`);
        recordFailure(endpoint.name, method, lastError);
        return { ok: false, error: lastError, fatal: true };
      }

      recordSuccess(endpoint.name, method, Date.now() - started, opts.now?.() ?? Date.now());
      return { ok: true, result: body.result };
    } catch (err) {
      lastError =
        err instanceof RpcError
          ? err
          : new RpcError(`${endpoint.name} ${method}: ${err instanceof Error ? err.message : String(err)}`);
      recordFailure(endpoint.name, method, lastError);
      if (tries < opts.attempts - 1) await sleeper(300 * 2 ** tries);
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: lastError, retryAfterMs };
}

async function callOnce<T>(method: string, params: unknown[], opts: RpcCallOptions): Promise<T> {
  const endpoints = opts.endpoints ?? rpcEndpoints();
  const attempts = opts.attempts ?? 2;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  let lastError: RpcError | undefined;
  let rateLimitedSomewhere = false;
  const withheldFallbacks: string[] = [];

  for (const endpoint of endpoints) {
    const cooldownKey = `${endpoint.name}:${method}`;
    if (cooldowns.has(cooldownKey) && cooldowns.get(cooldownKey)! > Date.now()) {
      lastError = new RpcError(`${endpoint.name} ${method} is cooling down after a rate limit`, true, 429);
      rateLimitedSomewhere = true;
      continue;
    }
    if (endpoint.name !== endpoints[0]!.name && !fallbackAllowed(method)) {
      withheldFallbacks.push(endpoint.name);
      continue;
    }

    await acquireCallSlot();
    try {
      const outcome = await attempt<T>(endpoint, method, params, { ...opts, attempts, timeoutMs });
      if (outcome.ok) return outcome.result as T;
      lastError = outcome.error ?? new RpcError(`${endpoint.name} ${method}: unknown failure`);
      if (outcome.retryAfterMs !== undefined) rateLimitedSomewhere = true;
      if (outcome.retryAfterMs !== undefined) cooldowns.set(cooldownKey, Date.now() + Math.min(Math.max(outcome.retryAfterMs, 30_000), COOLDOWN_MAX_MS));
    } finally {
      inFlightCalls = Math.max(0, inFlightCalls - 1);
    }
  }

  if (withheldFallbacks.length > 0) {
    const reason = `no fallback for ${method}: it is not on SOLANA_RPC_FALLBACK_METHODS for ${withheldFallbacks.join(', ')}`;
    throw lastError ? new RpcError(`${lastError.message}; ${reason}`, lastError.rateLimited, lastError.status) : new RpcError(reason, rateLimitedSomewhere);
  }
  throw lastError ?? new RpcError(`${method}: no RPC endpoint available`, rateLimitedSomewhere);
}

export async function rpcCall<T>(method: string, params: unknown[], opts: RpcCallOptions = {}): Promise<T> {
  seenMethods.add(method);
  if (!opts.cacheTtlMs) return callOnce<T>(method, params, opts);

  const key = `${method}:${JSON.stringify(params)}`;
  const hit = await cache.load(key, () => callOnce<T>(method, params, opts), opts.cacheTtlMs);
  return hit.value;
}

export function clearRpcPool(): void {
  cache.clear();
  cooldowns.clear();
  seenMethods.clear();
  warnedAboutPublicPrimary = false;
  warnedAboutLegacyPrimary = false;
}
