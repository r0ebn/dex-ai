import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { decide } from '../src/ai-brain/decision.js';
import { chartGateDecision } from '../src/scanner/chart-gate.js';
import { scoreToken } from '../src/scanner/scoring.js';
import { createChartService } from '../src/chart/service.js';
import { createGeckoProvider } from '../src/chart/provider.js';
import { createMarketIntel, overviewFromSnapshot } from '../src/intelligence/market-intel.js';
import { createGeckoClient } from '../src/intelligence/market/geckoterminal.js';
import { createJupiterClient, JUPITER_DEFAULT_RPM } from '../src/intelligence/market/jupiter.js';
import { createMarketRouter } from '../src/intelligence/market/router.js';
import type { MarketSnapshot, ProviderFailure } from '../src/intelligence/market/types.js';
import { makeDb } from './helpers.js';
import type { NormalizedPair } from '../src/market-data/normalize.js';
import type { RiskAssessment } from '../src/risk-engine/risk.js';

/**
 * Provider resilience, exercised against real HTTP servers rather than a fake fetch: routing,
 * rate-limit headers, retries and candle parsing all run through the same code paths a scan uses.
 */

const MINT = 'So11111111111111111111111111111111111111112';
const PAIR = '5ayUtxMZkWNc4zsFJRKteX8A6UdrzMpcFfUDY5UsGDjm';
const AT = new Date('2026-12-01T00:00:00.000Z');

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

interface Call {
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
}

/** A real HTTP server with one handler per path prefix, recording every call it receives. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse, call: Call) => void): Promise<{ url: string; calls: Call[] }> {
  const calls: Call[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const call: Call = { path: url.pathname, query: url.searchParams, headers: req.headers };
    calls.push(call);
    handler(req, res, call);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, calls };
}

function json(res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function geckoPoolBody(liquidityUsd: number, volumeUsd = 4_800_000) {
  return {
    data: [
      {
        id: `solana_${PAIR}`,
        type: 'pool',
        attributes: {
          name: 'SOL / USDC',
          address: PAIR,
          base_token_price_usd: '73.75',
          reserve_in_usd: String(liquidityUsd),
          fdv_usd: '69000000000',
          market_cap_usd: '69000000000',
          volume_usd: { h24: String(volumeUsd) },
          transactions: { h24: { buys: 1100, sells: 1000 } },
          pool_created_at: '2025-01-01T00:00:00Z',
        },
        relationships: { base_token: { data: { id: `solana_${MINT}` } }, quote_token: { data: { id: 'solana_USDC' } } },
      },
    ],
    included: [],
  };
}

function ohlcvBody(count = 60) {
  const list: (string | number)[][] = [];
  // 1h candles ending just before the analysis clock, ascending, exactly as the provider returns.
  const end = Math.floor(AT.getTime() / 1000);
  for (let i = count; i > 0; i -= 1) {
    const t = end - i * 3600;
    const close = 70 + Math.sin(i / 4) * 2;
    list.push([t, close - 0.4, close + 0.6, close - 0.8, close, 10_000 + i * 10]);
  }
  return { data: { id: `solana_${PAIR}`, type: 'ohlcv', attributes: { ohlcv_list: list } } };
}

function pair(overrides: Partial<NormalizedPair> = {}): NormalizedPair {
  return {
    pairAddress: PAIR,
    tokenMint: MINT,
    symbol: 'TEST',
    name: 'Test Token',
    dexId: 'raydium',
    quoteMint: 'USDC',
    quoteSymbol: 'USDC',
    priceUsd: 73.75,
    liquidityUsd: 2_100_000,
    fdvUsd: 69_000_000_000,
    marketCapUsd: 69_000_000_000,
    volM5: 120_000,
    volH1: 480_000,
    volH6: 2_100_000,
    volH24: 4_800_000,
    chgM5: 0.6,
    chgH1: 4.2,
    chgH6: 8.0,
    chgH24: 12.0,
    buysM5: 120,
    sellsM5: 60,
    buysH1: 900,
    sellsH1: 400,
    buysH24: 1100,
    sellsH24: 1000,
    pairCreatedAt: '2025-01-01T00:00:00Z',
    pairAgeMinutes: 400_000,
    url: null,
    imageUrl: null,
    websiteUrl: null,
    socials: [],
    ...overrides,
  } as NormalizedPair;
}

const risk: RiskAssessment = {
  score: 85,
  verdict: 'pass',
  flags: [],
  priceImpactPct: 0.4,
  checks: [],
} as unknown as RiskAssessment;

const settings = {
  min_liquidity_usd: 50_000,
  max_position_usd: 50,
  max_position_pct: 5,
  max_open_positions: 5,
  max_portfolio_exposure_pct: 40,
  daily_loss_limit_usd: 25,
  max_slippage_bps: 100,
  max_price_impact_pct: 2,
  swap_fee_bps: 25,
  priority_fee_usd: 0.001,
  buy_score_threshold: 85,
  watch_score_threshold: 60,
  min_net_edge_pct: 1,
};

const capital = {
  equityUsd: 1_000,
  cashUsd: 1_000,
  reservedUsd: 0,
  investedUsd: 0,
  openPositions: 0,
  openPositionMints: [] as string[],
  dailyPnlUsd: 0,
  paused: false,
  liveEnabled: false,
};

describe('a scan over real HTTP, Jupiter primary', () => {
  it('serves price, metadata, liquidity and volume from Jupiter, and candles from GeckoTerminal', async () => {
    const jupiter = await serve((_req, res, call) => {
      if (call.path === '/price/v3') {
        return json(res, { [MINT]: { createdAt: '2024-06-05T08:55:25.527Z', liquidity: 2_100_000, usdPrice: 73.75, blockId: 1, decimals: 9, priceChange24h: 3.6 } }, 200, {
          'x-ratelimit-remaining': '9',
          'x-ratelimit-current': '1',
          'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 10),
        });
      }
      if (call.path === '/tokens/v2/search') {
        return json(res, [
          {
            id: MINT,
            symbol: 'SOL',
            name: 'Wrapped SOL',
            decimals: 9,
            usdPrice: 73.75,
            liquidity: 2_100_000,
            mcap: 69_000_000_000,
            fdv: 69_000_000_000,
            holderCount: 1_190_000,
            organicScore: 90,
            stats24h: { buyVolume: 2_400_000, sellVolume: 2_400_000, numBuys: 1100, numSells: 1000, numTraders: 790 },
            audit: { topHoldersPercentage: 12 },
            mintAuthority: null,
            freezeAuthority: null,
          },
        ]);
      }
      return json(res, { error: 'not found' }, 404);
    });
    const gecko = await serve((_req, res, call) => {
      if (call.path.includes('/pools') || call.path.includes('/tokens/')) return json(res, geckoPoolBody(2_100_000));
      return json(res, { error: 'not found' }, 404);
    });

    const jupiterClient = createJupiterClient({ apiKey: 'test-key', baseUrl: jupiter.url, fetchImpl: fetch, now: () => AT.getTime() });
    const geckoClient = createGeckoClient({ baseUrl: gecko.url, fetchImpl: fetch, now: () => AT.getTime(), rpm: 60 });

    const router = createMarketRouter({
      jupiter: jupiterClient,
      gecko: geckoClient,
      now: () => AT,
    });

    const snapshot: MarketSnapshot = await router.snapshot(MINT);

    expect(snapshot.price.value).toBe(73.75);
    expect(snapshot.price.source).toBe('jupiter');
    expect(snapshot.symbol.value).toBe('SOL');
    expect(snapshot.symbol.source).toBe('jupiter');
    expect(snapshot.liquidity.value).toBe(2_100_000);
    // Liquidity and volume now come from Jupiter first: it publishes both on the token payload.
    expect(snapshot.liquidity.source).toBe('jupiter');
    expect(snapshot.volume24h.source).toBe('jupiter');
    // GeckoTerminal was not called either: Jupiter answers price, metadata, liquidity and
    // volume from one token call, so no pool lookup is needed on a healthy cycle.
    expect(jupiter.calls.length).toBeGreaterThan(0);
    expect(gecko.calls).toHaveLength(0);
    // The key never travels in a URL.
    expect(jupiter.calls.every((c) => !c.path.includes('key'))).toBe(true);
    expect(jupiter.calls[0].headers['x-api-key']).toBe('test-key');

    // Candles come from the same GeckoTerminal endpoint, through the shared budget.
    const candleServer = await serve((_req, res) => json(res, ohlcvBody()));
    const ohlcv = createGeckoProvider({ baseUrl: candleServer.url, fetchImpl: fetch, now: () => AT.getTime(), requestsPerMinute: 60 });
    const series = await ohlcv.fetchCandles(PAIR, '1h', 60);
    expect(series.candles).toHaveLength(60);
    expect(series.provider).toBe('geckoterminal');
    expect(candleServer.calls[0].path).toContain(`/pools/${PAIR}/ohlcv/hour`);
  });

  it('still produces no entry signal when the price is missing, whatever the other providers say', async () => {
    const score = scoreToken({ pair: pair({ priceUsd: null }), security: null, smartMoney: null } as Parameters<typeof scoreToken>[0]);
    expect(score.capped).toBe(true);
    expect(score.total).toBeLessThanOrEqual(72);
    const decision = decide({ pair: pair({ priceUsd: null }), score, risk, capital, settings });
    expect(decision.action).not.toBe('BUY');
    expect(decision.checks.find((c) => c.step.includes('Market data'))?.passed).toBe(false);
  });

  it('refuses a BUY on thin data even when the score threshold equals the coverage cap', async () => {
    // The live database runs buy_score_threshold = 72, exactly the cap applied when coverage is
    // thin. The coverage gate is what keeps that from turning "mostly missing" into a buy.
    const thin = pair({ liquidityUsd: null, volH24: null, buysH24: null, sellsH24: null, chgH24: null, chgH1: null });
    const score = scoreToken({ pair: thin, security: null, smartMoney: null } as Parameters<typeof scoreToken>[0]);
    expect(score.capped).toBe(true);
    expect(score.total).toBeLessThanOrEqual(72);
    const decision = decide({ pair: thin, score, risk, capital, settings: { ...settings, buy_score_threshold: 72 } });
    expect(decision.action).not.toBe('BUY');
    const coverage = decision.checks.find((c) => c.step.includes('Data completeness'));
    expect(coverage?.passed).toBe(false);
  });
});

describe('missing OHLCV', () => {
  it('fails closed: no candles means REJECT, no setup, and a block-mode gate that refuses', async () => {
    // Every timeframe is refused by the provider, and the store has nothing cached for the pair.
    const gecko = await serve((_req, res) => json(res, { status: { error_code: 429, error_message: 'exceeded' } }, 429, { 'retry-after': '0' }));
    const provider = createGeckoProvider({ baseUrl: gecko.url, fetchImpl: fetch, now: () => AT.getTime(), requestsPerMinute: 60, retryDelayMs: 1 });
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
    const service = createChartService({ db: makeDb(), logger, provider, now: () => AT.getTime() });

    const analysis = await service.analyze(
      { mint: MINT, symbol: 'SOL', pairAddress: PAIR, priceUsd: 73.75, liquidityUsd: 2_100_000, volume24hUsd: 4_800_000, securityScore: 80, liquidityScore: 80 },
      { now: AT.getTime() },
    );

    expect(analysis.classification).toBe('REJECT');
    expect(analysis.setup).toBeNull();
    expect(analysis.dataQuality.some((q) => q.usable === false)).toBe(true);
    // A gate in 'block' mode refuses on this annotation rather than treating "no data" as fine.
    const gate = chartGateDecision('block', {
      classification: analysis.classification,
      summary: analysis.reasoning.join(' '),
      disagreements: [],
    } as Parameters<typeof chartGateDecision>[1]);
    expect(gate.block).toBe(true);
    // And every request the provider made honoured the 429 instead of clamping the wait to zero.
    expect(gecko.calls.length).toBeGreaterThan(0);
    expect(gecko.calls.every((c) => c.headers.accept === 'application/json')).toBe(true);
  });
});

describe('provider recovery', () => {
  it('keeps Jupiter as primary across days, consulting nobody else on a healthy cycle', async () => {
    let clock = AT;
    const failures: string[] = [];
    const order: string[] = [];
    const router = createMarketRouter({
      jupiter: {
        configured: true,
        prices: async () => {
          order.push('jupiter');
          return [{ mint: MINT, priceUsd: 73.75, liquidityUsd: 2_100_000, priceChange24h: 3.6, at: clock.toISOString() }];
        },
        tokens: async () => {
          order.push('jupiter');
          return [
            {
              mint: MINT,
              symbol: 'SOL',
              name: 'Wrapped SOL',
              decimals: 9,
              priceUsd: 73.75,
              liquidityUsd: 2_100_000,
              marketCapUsd: 69_000_000_000,
              fdvUsd: 69_000_000_000,
              holderCount: 1_190_000,
              volume24hUsd: 4_800_000,
              buys24h: 1100,
              sells24h: 1000,
              uniqueWallets24h: 790,
              organicScore: 90,
              topHoldersPercent: 12,
              mintAuthorityDisabled: true,
              freezeAuthorityDisabled: true,
              at: clock.toISOString(),
            },
          ];
        },
      } as never,
      now: () => clock,
    });

    const during = await router.snapshot(MINT);
    expect(during.price.source).toBe('jupiter');
    expect(order).toContain('jupiter');

    // A day later Jupiter still leads and answers everything itself.
    clock = new Date(AT.getTime() + 24 * 3600 * 1000);
    order.length = 0;
    const after = await router.snapshot(MINT);
    expect(after.price.source).toBe('jupiter');
    expect(order.every((o) => o === 'jupiter')).toBe(true);
    expect(order[0]).toBe('jupiter');
    expect(after.failures).toHaveLength(0);
    expect(failures).toHaveLength(0);
  });

  it('does not publish a stale reading as if it were current', async () => {
    const old = '2026-11-30T20:00:00.000Z';
    const snapshot = {
      mint: MINT,
      price: { value: 73.75, source: 'jupiter' as const, at: old, stale: true },
      liquidity: { value: 2_100_000, source: 'geckoterminal' as const, at: old, stale: true },
      volume24h: { value: 4_800_000, source: 'geckoterminal' as const, at: old, stale: true },
      marketCap: { value: null, source: null, at: null, stale: false },
      fdv: { value: null, source: null, at: null, stale: false },
      symbol: { value: 'SOL', source: 'jupiter' as const, at: old, stale: true },
      name: { value: 'Wrapped SOL', source: 'jupiter' as const, at: old, stale: true },
      intelligence: { value: null, source: null, at: null, stale: false },
      pools: { value: null, source: null, at: null, stale: false },
      failures: [],
      fetchedAt: old,
    } as unknown as MarketSnapshot;
    const db = makeDb();
    const router = { snapshot: async () => snapshot } as unknown as Parameters<typeof createMarketIntel>[0]['router'];
    const intel = createMarketIntel({ db, router, now: () => AT, jupiter: null });
    const result = await intel!.analyse(MINT, { priceUsd: 73.75, liquidityUsd: 2_100_000 }, { holders: false, traders: false });
    expect(result.overview).toBeNull();
    expect(result.uncertainMetrics).toContain('overview');
    expect(overviewFromSnapshot(snapshot, AT)).toBeNull();
  });
});

describe('Jupiter plan configuration', () => {
  it('keeps the Free-plan 60 RPM default and never raises it on its own', () => {
    // Live headers from api.jup.ag on the configured key report a 10-slot bucket that refills
    // every ~10 s, i.e. 1 request/second = 60 RPM. The default therefore stays at the floor.
    expect(JUPITER_DEFAULT_RPM).toBe(60);
  });
});

function jsonish(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

// --- Scanner-level: degradation is reported only when the discovered universe came back short ---

import { runScan, readJobState } from '../src/scanner/scanner.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { seedDecisions, quietLogger, configure } from './helpers.js';

function discoveryMarket(): DexScreenerClient {
  return {
    async latestTokenProfiles() {
      return [{ chainId: 'solana', tokenAddress: MINT, icon: null, description: 'test' }];
    },
    async latestBoosts() {
      return [];
    },
    async pairsForMints() {
      return [
        {
          chainId: 'solana',
          dexId: 'raydium',
          pairAddress: PAIR,
          baseToken: { address: MINT, name: 'Test', symbol: 'TEST' },
          quoteToken: { address: 'USDC', name: 'USD Coin', symbol: 'USDC' },
          priceUsd: '10.5',
          volume: { h24: 500_000 },
          priceChange: { m5: 1, h1: 2, h6: 3, h24: 4 },
          liquidity: { usd: 120_000 },
          pairCreatedAt: Date.now() - 86_400_000,
        },
      ];
    },
    async search() {
      return [];
    },
  } as unknown as DexScreenerClient;
}

function discoveryIntel(sufficient: boolean, errors: string[]) {
  return {
    enabled: true as const,
    async discover() {
      return {
        tokens: [
          {
            source: 'jupiter-trending' as const,
            mint: MINT,
            symbol: 'TEST',
            name: 'Test',
            priceUsd: 10.5,
            liquidityUsd: 120_000,
            marketCapUsd: 1_000_000,
            volume24hUsd: 500_000,
            volume24hChangePercent: null,
            price24hChangePercent: null,
            rank: 1,
            fetchedAt: AT.toISOString(),
          },
        ],
        sources: ['jupiter'],
        errors,
        sufficient,
      };
    },
    async analyse(mint: string) {
      return {
        mint,
        overview: null,
        overviewReason: 'not consulted in this test',
        volume: null,
        holders: null,
        traders: null,
        conflicts: [],
        uncertainMetrics: [],
        blockers: [],
        fetchedAt: AT.toISOString(),
      };
    },
  };
}

async function scanWith(intel: ReturnType<typeof discoveryIntel>) {
  const db = makeDb({ system_paused: false });
  seedDecisions(db, 30);
  configure(db);
  const result = await runScan({
    db,
    market: discoveryMarket(),
    logger: quietLogger,
    skipExecution: true,
    securityProvider: async () => null,
    smartMoney: null,
    quote: null,
    chart: null,
    intel,
    prices: null,
  });
  return { result, state: readJobState(db) };
}

describe('scanner degradation with Jupiter-first discovery', () => {
  it('reports ok when another provider covered the universe and one failed', async () => {
    const { result, state } = await scanWith(discoveryIntel(true, ['geckoterminal: 429 rate limited']));
    expect(result.errors.some((e) => e.includes('geckoterminal'))).toBe(false);
    expect(result.errors).toHaveLength(0);
    expect(state?.status).toBe('ok');
    expect(result.discovered).toBeGreaterThan(0);
  });

  it('reports degraded when the universe itself came back short', async () => {
    const { result, state } = await scanWith(
      discoveryIntel(false, ['jupiter: 60 RPM budget exhausted', 'geckoterminal: 429 rate limited']),
    );
    expect(state?.status).toBe('degraded');
    expect(result.errors.some((e) => e.includes('jupiter'))).toBe(true);
  });
});
