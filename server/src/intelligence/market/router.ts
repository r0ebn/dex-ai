import {
  CAPABILITY_PRIORITY,
  FRESHNESS_MS,
  ProviderError,
  emptySourced,
  isValidMint,
  sourcedAt,
  type Capability,
  type FailureCode,
  type MarketProvider,
  type MarketSnapshot,
  type PoolInfo,
  type ProviderFailure,
  type Sourced,
  type TokenIntelligence,
} from './types.js';
import { aggregatePools, toPoolInfo, type GeckoClient } from './geckoterminal.js';
import type { JupiterClient } from './jupiter.js';

/**
 * Capability router.
 *
 * The rule it enforces: one capability, one provider, in the order CAPABILITY_PRIORITY states.
 * A provider is skipped when its circuit is open, when its quota is spent, or when it is not
 * configured — and the reason is recorded, because "no price" must never look like "price is zero".
 *
 * Recovery follows the existing policy: a breaker opens after `failureThreshold` consecutive
 * failures, stays open for a cooldown, then lets a single probe through. A success closes it.
 * A quota exhaustion is not a circuit failure: it is timed against the provider's own reset, and
 * the provider is not called again until that reset passes.
 */

export interface RouterDeps {
  now?: () => number;
  jupiter?: JupiterClient | null;
  gecko?: GeckoClient | null;
  failureThreshold?: number;
  cooldownMs?: number;
}

interface BreakerState {
  consecutiveFailures: number;
  openUntil: number;
  halfOpenInFlight: boolean;
  lastError: string | null;
  lastErrorCode: FailureCode | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  lastAnswerAt: string | null;
  lastAnswerSource: MarketProvider | null;
  lastSwitchReason: string | null;
}

export interface ProviderStatusView {
  provider: MarketProvider;
  configured: boolean;
  available: boolean;
  reason: string | null;
  circuit: 'closed' | 'open' | 'half-open';
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  lastErrorCode: FailureCode | null;
  quota: { ok: boolean; reason: string | null; used: number | null; limit: number | null } | null;
}

export interface CapabilityView {
  capability: Capability;
  chain: MarketProvider[];
  /** Provider that answered last, or null when nothing has answered yet. */
  active: MarketProvider | null;
  /** Next provider the router would try if `active` fails. */
  fallback: MarketProvider | null;
  reason: string | null;
  lastSuccessAt: string | null;
  dataAgeSeconds: number | null;
  stale: boolean;
}

export interface RouterDescription {
  capabilities: CapabilityView[];
  providers: ProviderStatusView[];
  policy: { failureThreshold: number; cooldownMs: number };
}

interface ResolveResult<T> {
  value: Sourced<T>;
  failures: ProviderFailure[];
}

type TokenRow = Awaited<ReturnType<JupiterClient['tokens']>>[number];

const CAPABILITY_FRESHNESS = (capability: Capability): number => {
  switch (capability) {
    case 'price':
      return FRESHNESS_MS.price;
    case 'liquidity':
      return FRESHNESS_MS.liquidity;
    case 'volume':
      return FRESHNESS_MS.volume;
    default:
      return FRESHNESS_MS.metadata;
  }
};

function failureOf(provider: MarketProvider, capability: Capability, err: unknown, code: FailureCode, message: string): ProviderFailure {
  if (err instanceof ProviderError) return { provider, capability, code: err.code, message: err.message };
  return { provider, capability, code, message };
}

export function createMarketRouter(deps: RouterDeps = {}) {
  const now = deps.now ?? Date.now;
  const failureThreshold = deps.failureThreshold ?? 3;
  const cooldownMs = deps.cooldownMs ?? 60_000;
  const jupiter = deps.jupiter ?? null;
  const gecko = deps.gecko ?? null;

  /** Breakers are per provider and capability, so a dead OHLCV endpoint does not disable prices. */
  const breakers = new Map<string, BreakerState>();
  const quotaBlocks = new Map<MarketProvider, number>();

  const key = (provider: MarketProvider, capability: Capability) => `${provider}:${capability}`;

  function breaker(provider: MarketProvider, capability: Capability): BreakerState {
    const k = key(provider, capability);
    let state = breakers.get(k);
    if (!state) {
      state = {
        consecutiveFailures: 0,
        openUntil: 0,
        halfOpenInFlight: false,
        lastError: null,
        lastErrorCode: null,
        lastFailureAt: null,
        lastSuccessAt: null,
        lastAnswerAt: null,
        lastAnswerSource: null,
        lastSwitchReason: null,
      };
      breakers.set(k, state);
    }
    return state;
  }

  function circuitState(state: BreakerState): 'closed' | 'open' | 'half-open' {
    if (state.openUntil === 0) return 'closed';
    return now() < state.openUntil ? 'open' : 'half-open';
  }

  /** Why a provider cannot be called at all right now, or null when it can. */
  function blockedReason(provider: MarketProvider, capability: Capability): string | null {
    if (provider === 'jupiter' && !jupiter) return 'Jupiter client is disabled';
    if (provider === 'geckoterminal' && !gecko) return 'GeckoTerminal client is not configured';
    const quotaUntil = quotaBlocks.get(provider) ?? 0;
    if (quotaUntil > now()) {
      return `${provider === 'jupiter' ? 'Jupiter' : 'GeckoTerminal'} quota window open for another ${Math.ceil((quotaUntil - now()) / 1000)}s`;
    }
    const state = breaker(provider, capability);
    if (circuitState(state) === 'open') {
      return `circuit open after ${state.consecutiveFailures} failures; retry in ${Math.ceil((state.openUntil - now()) / 1000)}s`;
    }
    return null;
  }

  function noteFailure(provider: MarketProvider, capability: Capability, err: unknown): ProviderFailure {
    const state = breaker(provider, capability);
    const isProviderError = err instanceof ProviderError;
    const code: FailureCode = isProviderError ? err.code : 'network';
    const message = err instanceof Error ? err.message : String(err);
    state.lastError = message;
    state.lastErrorCode = code;
    state.lastFailureAt = new Date(now()).toISOString();
    // A quota window is timed by the provider's reset, not by the failure counter.
    if (isProviderError && err.code === 'quota_exhausted' && err.retryAfterMs) {
      quotaBlocks.set(provider, now() + err.retryAfterMs);
    } else if (isProviderError && err.code === 'rate_limited' && err.retryAfterMs) {
      quotaBlocks.set(provider, now() + err.retryAfterMs);
    }
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= failureThreshold) state.openUntil = now() + cooldownMs;
    return failureOf(provider, capability, err, code, message);
  }

  function noteSuccess(provider: MarketProvider, capability: Capability): void {
    const state = breaker(provider, capability);
    state.consecutiveFailures = 0;
    state.openUntil = 0;
    state.halfOpenInFlight = false;
    state.lastSuccessAt = new Date(now()).toISOString();
    state.lastAnswerAt = state.lastSuccessAt;
    state.lastAnswerSource = provider;
    quotaBlocks.delete(provider);
  }

  function noteSwitch(provider: MarketProvider, capability: Capability, from: MarketProvider | null, reason: string): void {
    const state = breaker(provider, capability);
    state.lastSwitchReason = from ? `fell back from ${from}: ${reason}` : reason;
  }

  /** Runs one capability down its chain and returns the first answer with its provenance. */
  async function resolve<T>(
    capability: Capability,
    mint: string,
    adapters: Partial<Record<MarketProvider, (mint: string) => Promise<{ value: T | null; at: Date | null }>>>,
  ): Promise<ResolveResult<T>> {
    const chain = CAPABILITY_PRIORITY[capability];
    const failures: ProviderFailure[] = [];
    let firstBlocked: { provider: MarketProvider; reason: string } | null = null;

    for (let i = 0; i < chain.length; i += 1) {
      const provider = chain[i] as MarketProvider;
      const adapter = adapters[provider];
      if (!adapter) {
        failures.push({ provider, capability, code: 'unconfigured', message: `${provider} has no adapter for ${capability}` });
        continue;
      }
      const blocked = blockedReason(provider, capability);
      if (blocked) {
        failures.push({ provider, capability, code: 'circuit_open', message: blocked });
        firstBlocked = firstBlocked ?? { provider, reason: blocked };
        continue;
      }
      const state = breaker(provider, capability);
      const halfOpen = circuitState(state) === 'half-open';
      if (halfOpen) {
        if (state.halfOpenInFlight) continue;
        state.halfOpenInFlight = true;
      }
      try {
        const answer = await adapter(mint);
        // "Answered with nothing" is not success: a provider with no data for this capability
        // must not become the active source, and must not reset its breaker.
        if (answer.value === null) {
          failures.push({ provider, capability, code: 'missing', message: `${provider} has no ${capability} for this token` });
          firstBlocked = firstBlocked ?? { provider, reason: `no ${capability} data` };
          if (halfOpen) state.halfOpenInFlight = false;
          continue;
        }
        noteSuccess(provider, capability);
        const primary = chain[0] as MarketProvider;
        if (provider !== primary) noteSwitch(provider, capability, primary, firstBlocked?.reason ?? 'primary returned no data');
        return {
          value: sourcedAt(answer.value, provider, answer.at, CAPABILITY_FRESHNESS(capability), new Date(now())),
          failures,
        };
      } catch (err) {
        if (halfOpen) state.halfOpenInFlight = false;
        const failure = noteFailure(provider, capability, err);
        failures.push(failure);
        firstBlocked = firstBlocked ?? { provider, reason: failure.message };
      }
    }
    return { value: emptySourced<T>(), failures };
  }

  /** One Jupiter token call per snapshot serves metadata, liquidity, volume and intelligence. */
  async function withJupiterToken<T>(
    mint: string,
    memo: Map<string, Promise<TokenRow | null>>,
    use: (row: TokenRow | null) => T | null,
    at: Date,
  ): Promise<{ value: T | null; at: Date | null }> {
    if (!jupiter) return { value: null, at: null };
    let pending = memo.get(mint);
    if (!pending) {
      // The rejection is stored, not re-wrapped: a second Promise.reject() here would be a promise
      // nobody awaits, and Node ends the process on an unhandled rejection.
      pending = jupiter.tokens([mint]).then((rows) => rows.find((r) => r.mint === mint) ?? null);
      // Mark the shared promise as handled; each awaiter still sees the rejection.
      pending.catch(() => undefined);
      memo.set(mint, pending);
    }
    const row = await pending;
    return { value: use(row), at: row ? new Date(row.at) : null };
  }

  return {
    /** Full snapshot: each field resolved by its own capability chain. */
    async snapshot(mint: string, options: { pools?: boolean } = {}): Promise<MarketSnapshot> {
      const fetchedAt = new Date(now()).toISOString();
      if (!isValidMint(mint)) {
        return {
          mint,
          price: emptySourced<number>(),
          liquidity: emptySourced<number>(),
          volume24h: emptySourced<number>(),
          marketCap: emptySourced<number>(),
          fdv: emptySourced<number>(),
          symbol: emptySourced<string>(),
          name: emptySourced<string>(),
          intelligence: emptySourced<TokenIntelligence>(),
          pools: emptySourced<PoolInfo[]>(),
          failures: [{ provider: 'jupiter', capability: 'metadata', code: 'invalid', message: 'not a valid Solana mint' }],
          fetchedAt,
        };
      }

      const memo = new Map<string, Promise<TokenRow | null>>();
      const geoMemo = new Map<string, ReturnType<GeckoClient['pools']>>();
      const geckoOnce = (): ReturnType<GeckoClient['pools']> => {
        if (!gecko) return Promise.reject(new ProviderError('geckoterminal', 'unconfigured', 'GeckoTerminal is not configured'));
        let pending = geoMemo.get(mint);
        if (!pending) {
          pending = gecko.pools(mint);
          geoMemo.set(mint, pending);
        }
        return pending;
      };
      const geckoAggregate = async () => {
        const pools = await geckoOnce();
        return { pools, agg: aggregatePools(mint, pools) };
      };

      const priceAdapters = {
        jupiter: async () =>
          withJupiterToken(mint, memo, (row) => row?.priceUsd ?? null, new Date(now())).then((r) => ({
            value: r.value,
            at: r.at,
          })),
        geckoterminal: async () => {
          const { agg } = await geckoAggregate();
          return { value: agg?.priceUsd ?? null, at: new Date(now()) };
        },
      };

      const metadataAdapters = {
        jupiter: async () =>
          withJupiterToken(mint, memo, (row) => row?.symbol ?? null, new Date(now())).then((r) => ({ value: r.value, at: r.at })),
        geckoterminal: async () => {
          const { pools } = await geckoAggregate();
          const pool = pools.find((p) => p.baseTokenId === mint);
          // GeckoTerminal names a pool "BASE / QUOTE"; only the base half is this token's symbol,
          // and only when this token really is the base side.
          const symbol = pool ? pool.name.split('/')[0]?.trim() ?? null : null;
          return { value: symbol || null, at: new Date(now()) };
        },
      };

      const liquidityAdapters = {
        geckoterminal: async () => {
          const { agg } = await geckoAggregate();
          return { value: agg?.liquidityUsd ?? null, at: new Date(now()) };
        },
        jupiter: async () =>
          withJupiterToken(mint, memo, (row) => row?.liquidityUsd ?? null, new Date(now())).then((r) => ({ value: r.value, at: r.at })),
      };

      const volumeAdapters = {
        geckoterminal: async () => {
          const { agg } = await geckoAggregate();
          return { value: agg?.volume24hUsd ?? null, at: new Date(now()) };
        },
        jupiter: async () =>
          withJupiterToken(mint, memo, (row) => row?.volume24hUsd ?? null, new Date(now())).then((r) => ({ value: r.value, at: r.at })),
      };

      const intelligenceAdapters = {
        jupiter: async () =>
          withJupiterToken<TokenIntelligence>(
            mint,
            memo,
            (row) =>
              row
                ? {
                    holderCount: row.holderCount,
                    buys24h: row.buys24h,
                    sells24h: row.sells24h,
                    uniqueWallets24h: row.uniqueWallets24h,
                    organicScore: row.organicScore,
                    topHoldersPercent: row.topHoldersPercent,
                    mintAuthorityDisabled: row.mintAuthorityDisabled,
                    freezeAuthorityDisabled: row.freezeAuthorityDisabled,
                  }
                : null,
            new Date(now()),
          ).then((r) => ({ value: r.value, at: r.at })),
        geckoterminal: async () => ({ value: null, at: null }),
      };

      const poolsAdapters = {
        geckoterminal: async () => {
          const { pools } = await geckoAggregate();
          const own = pools.filter((p) => p.baseTokenId === mint || p.quoteTokenId === mint);
          return { value: own.length > 0 ? own.map(toPoolInfo) : null, at: new Date(now()) };
        },
      };

      const [price, symbol, liquidity, volume, intelligence, pools] = await Promise.all([
        resolve('price', mint, priceAdapters),
        resolve('metadata', mint, metadataAdapters),
        resolve('liquidity', mint, liquidityAdapters),
        resolve('volume', mint, volumeAdapters),
        resolve('intelligence', mint, intelligenceAdapters),
        // The pool list costs a GeckoTerminal call that nothing else needs, so it is opt-in.
        options.pools
          ? resolve('pools', mint, poolsAdapters)
          : Promise.resolve({ value: emptySourced<PoolInfo[]>(), failures: [] as ProviderFailure[] }),
      ]);

      const jrowPending = memo.get(mint);
      const jrow = jrowPending ? await jrowPending.catch(() => null) : null;
      const marketCap = jrow?.marketCapUsd ?? null;
      const fdv = jrow?.fdvUsd ?? null;
      const marketCapSource: MarketProvider | null = jrow?.marketCapUsd != null ? 'jupiter' : null;

      return {
        mint,
        price: price.value,
        liquidity: liquidity.value,
        volume24h: volume.value,
        marketCap: sourcedAt(marketCap, marketCapSource ?? 'jupiter', null, FRESHNESS_MS.metadata, new Date(now())),
        fdv: sourcedAt(fdv, marketCapSource ?? 'jupiter', null, FRESHNESS_MS.metadata, new Date(now())),
        symbol: symbol.value,
        name: sourcedAt(
          jrow?.name ?? null,
          jrow?.name != null ? 'jupiter' : 'geckoterminal',
          null,
          FRESHNESS_MS.metadata,
          new Date(now()),
        ),
        intelligence: intelligence.value,
        pools: pools.value,
        failures: [...price.failures, ...symbol.failures, ...liquidity.failures, ...volume.failures, ...intelligence.failures, ...pools.failures],
        fetchedAt,
      };
    },

    /** Resolve one capability only; used by tests and by callers that need a single number. */
    async resolve<T>(capability: Capability, mint: string, adapters: Partial<Record<MarketProvider, (mint: string) => Promise<{ value: T | null; at: Date | null }>>>): Promise<ResolveResult<T>> {
      return resolve(capability, mint, adapters);
    },

    describe(): RouterDescription {
      const capabilities: CapabilityView[] = (Object.keys(CAPABILITY_PRIORITY) as Capability[]).map((capability) => {
        const chain = [...CAPABILITY_PRIORITY[capability]];
        // The last message recorded for any provider in this chain is the switch reason.
        const states = chain.map((p) => breaker(p, capability));
        const answered = states
          .map((s, i) => ({ s, provider: chain[i] as MarketProvider }))
          .filter((x) => x.s.lastAnswerAt !== null)
          .sort((a, b) => (a.s.lastAnswerAt ?? '').localeCompare(b.s.lastAnswerAt ?? ''));
        const lastAnswered = answered[answered.length - 1] ?? null;
        const active = lastAnswered?.provider ?? null;
        const idx = active ? chain.indexOf(active) : -1;
        const fallback = idx >= 0 && idx + 1 < chain.length ? (chain[idx + 1] as MarketProvider) : idx === -1 ? (chain[0] as MarketProvider) : null;
        const ageMs = lastAnswered?.s.lastAnswerAt ? now() - Date.parse(lastAnswered.s.lastAnswerAt) : null;
        return {
          capability,
          chain,
          active,
          fallback,
          reason: lastAnswered?.s.lastSwitchReason ?? null,
          lastSuccessAt: lastAnswered?.s.lastAnswerAt ?? null,
          dataAgeSeconds: ageMs === null ? null : Math.max(0, Math.round(ageMs / 1000)),
          stale: ageMs === null ? false : ageMs > CAPABILITY_FRESHNESS(capability),
        };
      });

      const providers: ProviderStatusView[] = (['jupiter', 'geckoterminal'] as MarketProvider[]).map((provider) => {
        const states = [...breakers.entries()].filter(([k]) => k.startsWith(`${provider}:`)).map(([, s]) => s);
        const quotaUntil = quotaBlocks.get(provider) ?? 0;
        const last = states.sort((a, b) => (a.lastFailureAt ?? '').localeCompare(b.lastFailureAt ?? '')).pop() ?? null;
        const openUntil = Math.max(0, ...states.map((s) => s.openUntil));
        const circuit = openUntil === 0 ? 'closed' : now() < openUntil ? 'open' : 'half-open';
        const configured = provider === 'jupiter' ? jupiter !== null : gecko !== null;
        const reason =
          provider === 'jupiter' && !jupiter
            ? 'Jupiter client is disabled'
            : quotaUntil > now()
              ? `rate limit window open for ${Math.ceil((quotaUntil - now()) / 1000)}s`
              : null;
        return {
          provider,
          configured,
          available: configured && circuit === 'closed' && reason === null,
          reason,
          circuit,
          consecutiveFailures: Math.max(0, ...states.map((s) => s.consecutiveFailures)),
          lastSuccessAt: states.map((s) => s.lastSuccessAt).filter((v): v is string => Boolean(v)).sort().pop() ?? null,
          lastFailureAt: last?.lastFailureAt ?? null,
          lastError: last?.lastError ?? null,
          lastErrorCode: last?.lastErrorCode ?? null,
          quota: quotaUntil > now() ? { ok: false, reason: 'rate-limit window', used: null, limit: null } : null,
        };
      });

      return { capabilities, providers, policy: { failureThreshold, cooldownMs } };
    },
  };
}

export type MarketRouter = ReturnType<typeof createMarketRouter>;
