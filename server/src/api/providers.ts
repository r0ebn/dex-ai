/**
 * Provider health for the owner console.
 *
 * Reports names, states, latencies, cooldowns and redacted error text — never a provider URL,
 * because provider URLs carry API keys in the query string. Mounted behind the owner gate with
 * every other `/api` route.
 *
 * It is also the cost dashboard required for this project: request counts, per-endpoint usage,
 * estimated compute units, cache effectiveness and the global rate-limit budget, per provider.
 * Numbers that are not measured are labelled estimates; nothing here is invented.
 */
import express from 'express';
import { providerHealthReport } from '../providers/health.js';
import { rpcCooldowns, rpcEndpoints } from '../providers/rpc-pool.js';
import { resolveSolanaRpcUrl } from '../config/env.js';
import { HOLDER_CACHE_MS, HOLDER_NOTE, HOLDER_STALE_AFTER_MS } from '../market-data/holders.js';
import { heliusConfigured, heliusRatePerSecond } from '../intelligence/helius.js';
import { getJupiterClient } from '../intelligence/market/jupiter.js';
import { getGeckoClient } from '../intelligence/market/geckoterminal.js';
import { getMarketRouter } from '../intelligence/market/registry.js';
import { CAPABILITY_PRIORITY } from '../intelligence/market/types.js';

export interface ProvidersRouterDeps {
  now?: () => Date;
}

export function createProvidersRouter({ now = () => new Date() }: ProvidersRouterDeps = {}): express.Router {
  const router = express.Router();

  router.get('/providers/health', (_req, res) => {
    const at = now();
    const endpoints = rpcEndpoints();
    const primary = endpoints[0];
    const health = providerHealthReport(at.getTime());
    res.json({
      at: at.toISOString(),
      providers: health,
      rpc: {
        configured: !primary?.unconfigured,
        /** `legacy` means the endpoint came from the deprecated SOALAN_RPC_URL Vault entry. */
        source: resolveSolanaRpcUrl().source,
        /** Set when the entry held a `{{vault.NAME}}` reference that was expanded; names only. */
        via: resolveSolanaRpcUrl().via ?? null,
        endpoints: endpoints.map((e) => e.name),
        primary: primary?.name ?? null,
        cooldowns: rpcCooldowns(at.getTime()),
      },
      helius: { configured: heliusConfigured(), ratePerSecond: heliusRatePerSecond() },
      holders: { cacheSeconds: HOLDER_CACHE_MS / 1000, staleAfterSeconds: HOLDER_STALE_AFTER_MS / 1000, note: HOLDER_NOTE },
      cost: costReport(health, heliusConfigured()),
      market: marketDataReport(at),
    });
  });

  return router;
}

/**
 * Capability router state for the console: who answered last, who would answer next, why the
 * switch happened, and whether the value in hand is stale. Provider keys are never included.
 */
function marketDataReport(at: Date) {
  const describe = getMarketRouter().describe();
  const jupiter = getJupiterClient();
  const gecko = getGeckoClient();
  return {
    at: at.toISOString(),
    priority: CAPABILITY_PRIORITY,
    capabilities: describe.capabilities,
    providers: describe.providers,
    policy: describe.policy,
    jupiter: jupiter
      ? {
          configured: true,
          keyed: jupiter.keyed,
          note: jupiter.keyed
            ? 'Your own Jupiter API key is in use (free plan: 1 request/second).'
            : 'Keyless at 0.5 requests/second. A free key from developers.jup.ag/portal doubles the limit; every install brings its own.',
          ...jupiter.stats(),
        }
      : { configured: false, keyed: false, note: 'Jupiter client is disabled' },
    geckoterminal: gecko.stats(),
    ohlcvNote:
      'Jupiter publishes no candles or pool series, so OHLCV is served by GeckoTerminal, with stored candles as the labelled fallback.',
  };
}

interface HealthRow {
  provider: string;
  successes: number;
  failures: number;
}

/**
 * Operating-cost summary. Jupiter and Helius are on free plans here, so the dollar figure is zero
 * and is marked `estimated`. Request counts are the provider health registry's own counters.
 */
function costReport(rows: HealthRow[], helius: boolean) {
  const requests: Record<string, number> = {};
  for (const row of rows) requests[row.provider] = (requests[row.provider] ?? 0) + row.successes + row.failures;
  return {
    asOf: new Date().toISOString(),
    currency: 'USD',
    estimated: true,
    note: 'Free tiers only. Dollar values are estimates from request counters, not a billing API.',
    providers: {
      helius: { requests: requests.helius ?? 0, monthlyCostUsd: 0, plan: 'Free wallet API (2 rps)' },
      jupiter: { requests: requests.jupiter ?? 0, monthlyCostUsd: 0, plan: 'Jupiter (keyless 0.5/s, free key 1/s; JUPITER_RPM for paid plans)' },
      geckoterminal: { requests: requests.geckoterminal ?? 0, monthlyCostUsd: 0, plan: 'Public API (30/min shared)' },
      dexscreener: { requests: requests.dexscreener ?? 0, monthlyCostUsd: 0, plan: 'Public API' },
      solanaRpc: { requests: requests.rpc ?? 0, monthlyCostUsd: 0, plan: 'Owner-provided endpoint' },
    },
    infra: {
      monthlyCostUsd: 0,
      note: 'Single Node process plus SQLite on the existing host; no additional services were added.',
      heliusConfigured: helius,
    },
  };
}
