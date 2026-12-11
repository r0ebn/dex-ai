import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../src/market-data/http.js';
import {
  classifyHolderAccounts,
  freshnessOf,
  type HolderSampleInput,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  clearHolderCache,
} from '../src/market-data/holders.js';
import { clearProviderHealth, providerHealthReport } from '../src/providers/health.js';
import { RpcError, clearRpcPool, parseRetryAfter, rpcCall, rpcEndpoints, type RpcEndpoint } from '../src/providers/rpc-pool.js';
import { clearHeliusCache, heliusRatePerSecond, heliusWallet, ProviderUnavailableError, validateBalanceAtQuery, walletBalanceAt, walletTransfers } from '../src/intelligence/helius.js';
import { analyzeSmartMoney, analyzeTransfers, clearSmartMoneyCache } from '../src/intelligence/smart-money.js';
import { createProvidersRouter } from '../src/api/providers.js';
import { scoreToken } from '../src/scanner/scoring.js';
import type { NormalizedPair } from '../src/market-data/normalize.js';
import type { SecurityFacts } from '../src/risk-engine/risk.js';

const MINT = 'So11111111111111111111111111111111111111112';
const WALLET_A = 'Aaa1111111111111111111111111111111111111111';
const WALLET_B = 'Bbb2222222222222222222222222222222222222222';
const POOL = 'Poo133333333333333333333333333333333333333';
const POOL_PROGRAM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';

const endpoint = (name: string, url = `https://${name}.test/rpc`): RpcEndpoint => ({
  name,
  url,
  limiter: new RateLimiter(60_000, 60_000),
});

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

interface Call {
  url: string;
  body: { method?: string; params?: unknown[]; id?: number } | undefined;
  headers: Record<string, string>;
}

/** A fetch stub that records calls and answers from a queue of responses. */
function stubFetch(handler: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env = { ...savedEnv };
  delete process.env.SOLANA_RPC_URL;
  delete process.env.SOALAN_RPC_URL;
  delete process.env.HELIUS_API_KEY;
  delete process.env.HELIUS_RPC_URL;
  delete process.env.SOLANA_RPC_FALLBACK_METHODS;
  clearRpcPool();
  clearHolderCache();
  clearHeliusCache();
  clearSmartMoneyCache();
  clearProviderHealth();
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('Solana RPC pool', () => {
  it('uses the configured primary endpoint and records success', async () => {
    process.env.SOLANA_RPC_URL = 'https://solana-mainnet.g.alchemy.com/v2/test-key';
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({ jsonrpc: '2.0', id: 1, result: { context: { slot: 7 }, value: 'ok' } }));

    const result = await rpcCall('getTokenLargestAccounts', [MINT], { fetchImpl, endpoints: [endpoint('alchemy')] });

    expect(result).toEqual({ context: { slot: 7 }, value: 'ok' });
    expect(calls).toHaveLength(1);
    expect(rpcEndpoints()[0]?.name).toBe('alchemy');
    const alchemy = providerHealthReport().find((p) => p.provider === 'alchemy' && p.operation === 'getTokenLargestAccounts');
    expect(alchemy?.state).toBe('ok');
    expect(alchemy?.successes).toBe(1);
  });

  it('honours Retry-After on 429 instead of retrying early', async () => {
    const { fetchImpl, calls } = stubFetch((_call, i) =>
      i === 0
        ? jsonResponse({ error: 'slow down' }, 429, { 'retry-after': '1' })
        : jsonResponse({ jsonrpc: '2.0', id: 2, result: { ok: true } }),
    );

    const started = Date.now();
    const result = await rpcCall<{ ok: boolean }>('getAccountInfo', [MINT], {
      fetchImpl,
      attempts: 2,
      endpoints: [endpoint('alchemy')],
    });
    const elapsed = Date.now() - started;

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(elapsed).toBeGreaterThanOrEqual(950);
  });

  it('cools the method down when Retry-After is beyond the retry budget, and stops calling', async () => {
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({ error: 'limited' }, 429, { 'retry-after': '120' }));

    await expect(
      rpcCall('getTokenLargestAccounts', [MINT], { fetchImpl, attempts: 2, endpoints: [endpoint('alchemy')] }),
    ).rejects.toBeInstanceOf(RpcError);
    expect(calls).toHaveLength(1); // no early retry

    await expect(
      rpcCall('getTokenLargestAccounts', [MINT], { fetchImpl, attempts: 2, endpoints: [endpoint('alchemy')] }),
    ).rejects.toMatchObject({ rateLimited: true });
    expect(calls).toHaveLength(1); // still cooling down: no new request
  });

  it('does not fall back to Helius RPC for getTokenLargestAccounts (unverified there)', async () => {
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({ error: 'limited' }, 429, { 'retry-after': '120' }));

    await expect(
      rpcCall('getTokenLargestAccounts', [MINT], {
        fetchImpl,
        attempts: 1,
        endpoints: [endpoint('alchemy'), endpoint('helius-rpc')],
      }),
    ).rejects.toBeInstanceOf(RpcError);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('alchemy');
  });

  it('falls back to Helius RPC only for a verified method', async () => {
    const { fetchImpl, calls } = stubFetch((call) =>
      call.url.includes('alchemy')
        ? jsonResponse({ error: 'limited' }, 429, { 'retry-after': '120' })
        : jsonResponse({ jsonrpc: '2.0', id: 2, result: { value: 'fallback' } }),
    );

    const result = await rpcCall<{ value: string }>('getAccountInfo', [MINT], {
      fetchImpl,
      attempts: 1,
      endpoints: [endpoint('alchemy'), endpoint('helius-rpc')],
    });

    expect(result).toEqual({ value: 'fallback' });
    expect(calls.map((c) => c.url)).toEqual(['https://alchemy.test/rpc', 'https://helius-rpc.test/rpc']);
  });

  it('returns to Alchemy after its cooldown expires', async () => {
    vi.useFakeTimers();
    try {
      let alchemyCalls = 0;
      const { fetchImpl, calls } = stubFetch((call) => {
        if (call.url.includes('alchemy')) {
          alchemyCalls += 1;
          if (alchemyCalls === 1) {
            return jsonResponse({ error: 'limited' }, 429, { 'retry-after': '120' });
          }
          return jsonResponse({ jsonrpc: '2.0', id: 3, result: { value: 'alchemy-recovered' } });
        }
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: { value: 'helius-fallback' } });
      });

      const opts = {
        fetchImpl,
        attempts: 1,
        endpoints: [endpoint('alchemy'), endpoint('helius-rpc')],
      };

      const fallback = await rpcCall<{ value: string }>('getAccountInfo', [MINT], opts);
      expect(fallback.value).toBe('helius-fallback');

      await vi.advanceTimersByTimeAsync(120_001);

      const recovered = await rpcCall<{ value: string }>('getAccountInfo', [MINT], opts);
      expect(recovered.value).toBe('alchemy-recovered');
      expect(calls.map((call) => call.url)).toEqual([
        'https://alchemy.test/rpc',
        'https://helius-rpc.test/rpc',
        'https://alchemy.test/rpc',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a JSON-RPC method-not-found as fatal instead of retrying it', async () => {
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }));

    await expect(
      rpcCall('getTokenLargestAccounts', [MINT], { fetchImpl, attempts: 3, endpoints: [endpoint('alchemy')] }),
    ).rejects.toMatchObject({ message: expect.stringContaining('Method not found') as unknown as string });
    expect(calls).toHaveLength(1);
  });

  it('names the method it refused to fall back for instead of failing silently', async () => {
    const { fetchImpl } = stubFetch(() => jsonResponse({ error: 'limited' }, 429, { 'retry-after': '120' }));

    await expect(
      rpcCall('getTokenLargestAccounts', [MINT], {
        fetchImpl,
        attempts: 1,
        endpoints: [endpoint('alchemy'), endpoint('helius-rpc')],
      }),
    ).rejects.toThrow(/no fallback for getTokenLargestAccounts.*helius-rpc/);
  });

  it('marks the public endpoint as unconfigured rather than substituting it silently', () => {
    const [primary] = rpcEndpoints();
    expect(primary?.name).toBe('public-rpc');
    expect(primary?.unconfigured).toBe(true);
  });

  it('de-duplicates identical concurrent requests (single flight)', async () => {
    const { fetchImpl, calls } = stubFetch(
      () => new Promise<Response>((resolve) => setTimeout(() => resolve(jsonResponse({ jsonrpc: '2.0', id: 1, result: 1 })), 25)),
    );

    const [a, b] = await Promise.all([
      rpcCall('getAccountInfo', ['x'], { fetchImpl, cacheTtlMs: 5_000, endpoints: [endpoint('alchemy')] }),
      rpcCall('getAccountInfo', ['x'], { fetchImpl, cacheTtlMs: 5_000, endpoints: [endpoint('alchemy')] }),
    ]);

    expect([a, b]).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
  });

  it('caches a cached method within its TTL', async () => {
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({ jsonrpc: '2.0', id: 1, result: 2 }));
    const opts = { fetchImpl, cacheTtlMs: 5_000, endpoints: [endpoint('alchemy')] };
    await rpcCall('getTokenSupply', [MINT], opts);
    await rpcCall('getTokenSupply', [MINT], opts);
    expect(calls).toHaveLength(1);
  });

  it('times out a hanging provider and reports a typed error', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;

    await expect(
      rpcCall('getAccountInfo', [MINT], { fetchImpl, attempts: 1, timeoutMs: 40, endpoints: [endpoint('alchemy')] }),
    ).rejects.toBeInstanceOf(RpcError);
  });

  it('parses Retry-After in seconds and HTTP-date form', () => {
    expect(parseRetryAfter('7')).toBe(7000);
    const date = new Date(Date.now() + 4_000).toUTCString();
    expect(parseRetryAfter(date)).toBeGreaterThan(2_000);
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe('Holder distribution', () => {
  const account = (owner: string, mint = MINT, uiAmount = 1) => ({
    data: { parsed: { info: { mint, owner, state: 'initialized', tokenAmount: { uiAmount } } } },
    owner: TOKEN_PROGRAM,
    executable: false,
  });

  const baseInput = (over: Partial<HolderSampleInput> = {}): HolderSampleInput => ({
    mint: MINT,
    supplyUi: 1_000,
    slot: 42,
    fetchedAt: Date.now(),
    largest: [],
    tokenAccounts: [],
    ownerAccounts: new Map(),
    ...over,
  });

  it('de-duplicates token accounts belonging to the same wallet owner', () => {
    const ownerAccounts = new Map([
      [WALLET_A, { owner: SYSTEM_PROGRAM, executable: false }],
    ]);
    const dist = classifyHolderAccounts(
      baseInput({
        largest: [
          { address: 'ta1', uiAmount: 100 },
          { address: 'ta2', uiAmount: 50 },
        ],
        tokenAccounts: [account(WALLET_A), account(WALLET_A)],
        ownerAccounts,
      }),
    );

    expect(dist.uniqueOwners).toBe(1);
    expect(dist.owners[0]).toMatchObject({ owner: WALLET_A, uiAmount: 150, accounts: 2 });
    expect(dist.top10Pct).toBeCloseTo(15, 5);
  });

  it('excludes pools, the burn address and program accounts from concentration', () => {
    const ownerAccounts = new Map([
      [WALLET_A, { owner: SYSTEM_PROGRAM, executable: false }],
      [WALLET_B, { owner: SYSTEM_PROGRAM, executable: false }],
      [POOL, { owner: POOL_PROGRAM, executable: false }],
      [SYSTEM_PROGRAM, { owner: 'NativeLoader1111111111111111111111111111111', executable: true }],
    ]);
    const dist = classifyHolderAccounts(
      baseInput({
        largest: [
          { address: 'ta-pool', uiAmount: 600 },
          { address: 'ta-burn', uiAmount: 200 },
          { address: 'ta-a', uiAmount: 100 },
          { address: 'ta-b', uiAmount: 40 },
        ],
        tokenAccounts: [account(POOL), account(SYSTEM_PROGRAM), account(WALLET_A), account(WALLET_B)],
        ownerAccounts,
      }),
    );

    expect(dist.excludedPoolAccounts).toBe(1);
    expect(dist.excludedBurnAccounts).toBe(1);
    expect(dist.uniqueOwners).toBe(2);
    expect(dist.owners.map((o) => o.owner)).toEqual([WALLET_A, WALLET_B]);
    expect(dist.top1Pct).toBeCloseTo(10, 5);
    expect(dist.top10Pct).toBeCloseTo(14, 5);
  });

  it('reports missing token supply instead of inventing a percentage', () => {
    const dist = classifyHolderAccounts(
      baseInput({ supplyUi: null, largest: [{ address: 'ta1', uiAmount: 10 }], tokenAccounts: [account(WALLET_A)] }),
    );
    expect(dist.available).toBe(false);
    expect(dist.reason).toBe('token supply unavailable');
    expect(dist.top10Pct).toBeNull();
  });

  it('counts an unreadable or wrong-mint token account as invalid and never as a holder', () => {
    const dist = classifyHolderAccounts(
      baseInput({
        largest: [
          { address: 'ta1', uiAmount: 10 },
          { address: 'ta2', uiAmount: 10 },
        ],
        tokenAccounts: [
          { data: { parsed: { info: { mint: 'other-mint', owner: WALLET_A } } }, owner: TOKEN_PROGRAM },
          null,
        ],
        ownerAccounts: new Map([[WALLET_A, { owner: SYSTEM_PROGRAM, executable: false }]]),
      }),
    );

    expect(dist.invalidAccounts).toBe(2);
    expect(dist.available).toBe(false);
    expect(dist.owners).toHaveLength(0);
  });

  it('labels a sample older than the freshness window as stale', () => {
    const fresh = freshnessOf(
      { ...classifyHolderAccounts(baseInput({ largest: [], supplyUi: 1_000 })), fetchedAt: new Date().toISOString() },
      Date.now(),
    );
    const old = freshnessOf(
      { ...classifyHolderAccounts(baseInput({ largest: [], supplyUi: 1_000 })), fetchedAt: new Date(Date.now() - 10 * 60_000).toISOString() },
      Date.now(),
    );
    expect(fresh.stale).toBe(false);
    expect(old.stale).toBe(true);
    expect(old.ageSeconds).toBeGreaterThanOrEqual(599);
  });
});

describe('Helius wallet API', () => {
  const transfersPage = (...rows: { direction: 'in' | 'out'; amount: number; timestamp: number; signature: string }[]) => ({
    data: rows.map((r) => ({ ...r, mint: MINT, symbol: 'SOL', counterparty: WALLET_B })),
  });

  it('sends the key in a header and never in the URL', async () => {
    process.env.HELIUS_API_KEY = 'secret-key-value';
    const { fetchImpl, calls } = stubFetch(() => jsonResponse(transfersPage()));

    await heliusWallet(WALLET_A, 'transfers', { limit: 5 }, { fetchImpl });

    expect(calls[0]?.url).not.toContain('secret-key-value');
    expect(calls[0]?.url).toContain('/v1/wallet/');
    expect(calls[0]?.headers['x-api-key']).toBe('secret-key-value');
  });

  it('refuses without a key instead of returning an empty page', async () => {
    await expect(heliusWallet(WALLET_A, 'balances', {}, { fetchImpl: stubFetch(() => jsonResponse({})).fetchImpl })).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  it('retries a 429 after Retry-After and returns the page', async () => {
    process.env.HELIUS_API_KEY = 'k';
    const { fetchImpl, calls } = stubFetch((_c, i) =>
      i === 0 ? jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '1' }) : jsonResponse(transfersPage()),
    );

    const rows = await walletTransfers(WALLET_A, { fetchImpl, attempts: 2, now: () => Date.now() });
    expect(rows).toHaveLength(0);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 5));
    expect(providerHealthReport().some((p) => p.provider === 'helius-wallet')).toBe(true);
  });

  it('reports a rejected key as a provider error without leaking it', async () => {
    process.env.HELIUS_API_KEY = 'secret-key-value';
    const { fetchImpl } = stubFetch(() => jsonResponse({ error: 'unauthorized' }, 401));

    await expect(heliusWallet(WALLET_A, 'history', {}, { fetchImpl, attempts: 1 })).rejects.toThrow(/401/);
    const report = providerHealthReport();
    expect(JSON.stringify(report)).not.toContain('secret-key-value');
  });

  it('filters transfers to the requested mint', async () => {
    process.env.HELIUS_API_KEY = 'k';
    const { fetchImpl } = stubFetch(() =>
      jsonResponse({
        data: [
          { signature: 's1', timestamp: 1_700_000_000, direction: 'in', amount: 10, mint: MINT },
          { signature: 's2', timestamp: 1_700_000_100, direction: 'in', amount: 99, mint: 'other' },
        ],
      }),
    );

    const rows = await walletTransfers(WALLET_A, { fetchImpl, mint: MINT, limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.signature).toBe('s1');
  });
});

describe('Helius balance-at', () => {
  it('rejects a wallet, mint and time that are all missing before any HTTP call', async () => {
    process.env.HELIUS_API_KEY = 'k';
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({}));

    await expect(walletBalanceAt('', { fetchImpl })).rejects.toMatchObject({
      name: 'HeliusValidationError',
      missing: ['wallet', 'mint', 'time or datetime'],
    });
    expect(calls).toHaveLength(0);
    expect(providerHealthReport()).toHaveLength(0); // a caller error is not a provider failure
  });

  it('rejects a missing mint even when a time is given', async () => {
    const { fetchImpl, calls } = stubFetch(() => jsonResponse({}));
    await expect(walletBalanceAt(WALLET_A, { fetchImpl, time: 1_700_000_000 })).rejects.toMatchObject({ missing: ['mint'] });
    expect(calls).toHaveLength(0);
  });

  it('rejects a missing time and datetime', async () => {
    expect(() => validateBalanceAtQuery(WALLET_A, { mint: MINT })).toThrow(/missing required time or datetime/);
  });

  it('rejects time and datetime together', async () => {
    expect(() => validateBalanceAtQuery(WALLET_A, { mint: MINT, time: 1_700_000_000, datetime: '2025-06-15T00:00:00Z' })).toThrow(
      /exactly one of time or datetime/,
    );
  });

  it('rejects a non-integer time and an unparseable datetime', () => {
    expect(() => validateBalanceAtQuery(WALLET_A, { mint: MINT, time: 1.5 })).toThrow(/positive integer of unix seconds/);
    expect(() => validateBalanceAtQuery(WALLET_A, { mint: MINT, datetime: 'not-a-date' })).toThrow(/not a parseable date\/time/);
  });

  it('sends exactly one validated time parameter and normalises the answer', async () => {
    process.env.HELIUS_API_KEY = 'k';
    const { fetchImpl, calls } = stubFetch(() =>
      jsonResponse({
        wallet: WALLET_A,
        mint: MINT,
        isNative: false,
        balance: 12.5,
        balanceRaw: '12500000000',
        decimals: 9,
        asOf: { slot: 99, blockTime: 1_700_000_000, signature: 'sig' },
      }),
    );

    const result = await walletBalanceAt(WALLET_A, { fetchImpl, mint: MINT, time: 1_700_000_000 });

    const url = new URL(calls[0]!.url);
    expect(url.pathname).toContain(`/v1/wallet/${WALLET_A}/balance-at`);
    expect(url.searchParams.get('mint')).toBe(MINT);
    expect(url.searchParams.get('time')).toBe('1700000000');
    expect(url.searchParams.has('datetime')).toBe(false);
    expect(result.balance).toBe(12.5);
    expect(result.asOf.slot).toBe(99);
  });
});

describe('Helius rate limit configuration', () => {
  it('reads HELIUS_RATE_LIMIT as requests per second, defaulting to the free-plan 2', () => {
    delete process.env.HELIUS_RATE_LIMIT;
    expect(heliusRatePerSecond()).toBe(2);
    process.env.HELIUS_RATE_LIMIT = '2';
    expect(heliusRatePerSecond()).toBe(2);
    process.env.HELIUS_RATE_LIMIT = '5';
    expect(heliusRatePerSecond()).toBe(5);
    process.env.HELIUS_RATE_LIMIT = '0';
    expect(heliusRatePerSecond()).toBe(2);
  });

  it('spaces sequential calls by the configured per-second budget', async () => {
    process.env.HELIUS_API_KEY = 'k';
    process.env.HELIUS_RATE_LIMIT = '2';
    clearHeliusCache();
    const { fetchImpl } = stubFetch(() => jsonResponse({ data: [] }));

    await walletTransfers(WALLET_A, { fetchImpl, attempts: 1 });
    const started = Date.now();
    await walletTransfers(WALLET_B, { fetchImpl, attempts: 1 });

    expect(Date.now() - started).toBeGreaterThanOrEqual(450); // 2/s with a burst of one: 500 ms apart
  });
});

describe('Smart money intelligence', () => {
  const nowMs = 1_700_100_000_000;
  const transfer = (direction: 'in' | 'out', amount: number, timestamp: number): { direction: 'in' | 'out'; amount: number; timestamp: number; signature: string; mint: string; symbol: null; counterparty: null } => ({
    direction,
    amount,
    timestamp,
    signature: `s${timestamp}`,
    mint: MINT,
    symbol: null,
    counterparty: null,
  });

  it('is unavailable without a Helius key — and never a positive signal', async () => {
    const analysis = await analyzeSmartMoney(MINT, [WALLET_A, WALLET_B], { now: () => nowMs });
    expect(analysis.available).toBe(false);
    expect(analysis.signal).toBeNull();
    expect(analysis.reason).toContain('HELIUS_API_KEY');
  });

  it('marks an empty transfer history as unavailable rather than neutral-positive', () => {
    const analysis = analyzeTransfers([WALLET_A, WALLET_B], new Map(), nowMs);
    expect(analysis.available).toBe(false);
    expect(analysis.signal).toBeNull();
    expect(analysis.reason).toContain('no transfer history');
  });

  it('needs at least two active wallets before scoring', () => {
    const analysis = analyzeTransfers([WALLET_A, WALLET_B], new Map([[WALLET_A, [transfer('in', 5, nowMs / 1000 - 3600)]]]), nowMs);
    expect(analysis.available).toBe(false);
    expect(analysis.reason).toContain('need 2');
  });

  it('scores accumulation and distribution from real activity', () => {
    const analysis = analyzeTransfers(
      [WALLET_A, WALLET_B],
      new Map([
        [WALLET_A, [transfer('in', 10, nowMs / 1000 - 7200), transfer('in', 5, nowMs / 1000 - 3600)]],
        [WALLET_B, [transfer('in', 4, nowMs / 1000 - 7000), transfer('out', 9, nowMs / 1000 - 600)]],
      ]),
      nowMs,
    );

    expect(analysis.available).toBe(true);
    expect(analysis.accumulating).toBe(1);
    expect(analysis.distributing).toBe(1);
    expect(analysis.signal?.score).toBe(50);
    expect(analysis.wallets.find((w) => w.owner === WALLET_A)?.netTokens).toBe(15);
    expect(analysis.wallets.find((w) => w.owner === WALLET_B)?.netTokens).toBe(-5);
    expect(analysis.unavailable.join(' ')).toContain('realized PnL');
    expect(analysis.unavailable.join(' ')).toContain('win rate');
  });

  it('turns a provider failure into "unavailable", not a low score', async () => {
    process.env.HELIUS_API_KEY = 'k';
    const { fetchImpl } = stubFetch(() => jsonResponse({ error: 'upstream' }, 500));
    const analysis = await analyzeSmartMoney(MINT, [WALLET_A, WALLET_B], {
      fetchImpl,
      attempts: 1,
      now: () => nowMs,
      sleepImpl: async () => undefined,
    });
    expect(analysis.available).toBe(false);
    expect(analysis.signal).toBeNull();
    expect(analysis.reason).toContain('helius wallet history unavailable');
  });
});

describe('Scoring coverage boundaries', () => {
  const pair = (): NormalizedPair => ({
    pairAddress: 'pair-1',
    tokenMint: MINT,
    symbol: 'TEST',
    name: 'Test',
    dexId: 'raydium',
    quoteMint: 'So11111111111111111111111111111111111111112',
    quoteSymbol: 'SOL',
    priceUsd: 0.01,
    liquidityUsd: 250_000,
    fdvUsd: 1_200_000,
    marketCapUsd: 1_000_000,
    volM5: 12_000,
    volH1: 180_000,
    volH6: 600_000,
    volH24: 900_000,
    chgM5: 2,
    chgH1: 6,
    chgH24: 14,
    buysH1: 80,
    sellsH1: 40,
    pairAgeMinutes: 2_000,
    liquidityChangeH1: null,
    socials: [],
    websites: [],
    imageUrl: null,
    score: 80,
    tradeUsd: 50,
  } as unknown as NormalizedPair);

  const security: SecurityFacts = {
    mintAuthority: null,
    freezeAuthority: null,
    top10HolderPct: 20,
    top1HolderPct: 8,
    verified: true,
  };

  it('reaches full coverage only with real holder and smart-money data', () => {
    const full = scoreToken({ pair: pair(), security, smartMoney: { score: 70, wallets: 3, detail: 'x' } });
    expect(full.coverage).toBeCloseTo(1, 5);
    expect(full.capped).toBe(false);

    const noSmart = scoreToken({ pair: pair(), security, smartMoney: null });
    expect(noSmart.coverage).toBeCloseTo(0.9, 5);
    expect(noSmart.capped).toBe(false);

    const noHolders = scoreToken({ pair: pair(), security: { ...security, top10HolderPct: null }, smartMoney: { score: 70, wallets: 3, detail: 'x' } });
    expect(noHolders.coverage).toBeCloseTo(0.85, 5);
    expect(noHolders.capped).toBe(false);

    const neither = scoreToken({ pair: pair(), security: { ...security, top10HolderPct: null }, smartMoney: null });
    expect(neither.coverage).toBeCloseTo(0.75, 5);
    expect(neither.capped).toBe(true);
    expect(neither.total).toBeLessThanOrEqual(72);
  });

  it('keeps the 85% BUY gate: capped scores stay at or below 72', () => {
    const result = scoreToken({ pair: pair(), security: { ...security, top10HolderPct: null }, smartMoney: null });
    const capReason = result.reasons.join(' ');
    expect(capReason).toContain('capped at 72');
    expect(result.components.find((c) => c.key === 'smartMoney')?.quality).toBe('missing');
  });
});

describe('End-to-end over real HTTP', () => {
  it('turns a JSON-RPC + Helius response set into holder concentration and a smart-money signal', async () => {
    const http = await import('node:http');
    const e2eMint = 'E2eMint111111111111111111111111111111111111';
    const tokenAccounts = [
      { address: 'ta-a1', uiAmount: 120 },
      { address: 'ta-a2', uiAmount: 30 },
      { address: 'ta-pool', uiAmount: 500 },
      { address: 'ta-b', uiAmount: 50 },
    ];
    const server = http.createServer((req, res) => {
      const send = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url?.startsWith('/v1/wallet/')) {
        const wallet = req.url.split('/')[3];
        const ts = 1_700_000_000;
        const rows =
          wallet === WALLET_A
            ? [{ signature: 's1', timestamp: ts, direction: 'in', amount: 10, mint: e2eMint }]
            : [{ signature: 's2', timestamp: ts, direction: 'in', amount: 5, mint: e2eMint }];
        return send({ data: rows, pagination: { hasMore: false } });
      }
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        switch (body.method) {
          case 'getTokenSupply':
            return send({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 99 }, value: { amount: '100000', decimals: 0, uiAmount: 1000 } } });
          case 'getAccountInfo':
            return send({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                context: { slot: 99 },
                value: {
                  data: { parsed: { info: { mintAuthority: null, freezeAuthority: null, decimals: 0, supply: '1000' } } },
                  owner: TOKEN_PROGRAM,
                  executable: false,
                },
              },
            });
          case 'getTokenLargestAccounts':
            return send({
              jsonrpc: '2.0',
              id: body.id,
              result: { context: { slot: 99 }, value: tokenAccounts.map((t) => ({ address: t.address, amount: String(t.uiAmount), uiAmount: t.uiAmount })) },
            });
          case 'getMultipleAccounts': {
            const keys: string[] = body.params[0];
            const value = keys.map((key) => {
              if (key.startsWith('ta-')) {
                const owner = key === 'ta-pool' ? POOL : key === 'ta-b' ? WALLET_B : WALLET_A;
                return {
                  data: { parsed: { info: { mint: e2eMint, owner, state: 'initialized', tokenAmount: { uiAmount: 1 } } } },
                  owner: TOKEN_PROGRAM,
                  executable: false,
                };
              }
              if (key === POOL) return { data: '', owner: POOL_PROGRAM, executable: false };
              return { data: '', owner: SYSTEM_PROGRAM, executable: false };
            });
            return send({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 99 }, value } });
          }
          default:
            return send({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    process.env.SOLANA_RPC_URL = `http://127.0.0.1:${address.port}/rpc`;
    process.env.HELIUS_API_KEY = 'e2e-key';
    process.env.HELIUS_API_BASE_URL = `http://127.0.0.1:${address.port}`;

    try {
      const { getHolderDistribution: liveHolders } = await import('../src/market-data/holders.js');
      const dist = await liveHolders(e2eMint);

      expect(dist.available).toBe(true);
      expect(dist.supplyUi).toBe(1000);
      expect(dist.slot).toBe(99);
      expect(dist.excludedPoolAccounts).toBe(1);
      expect(dist.owners.map((o) => o.owner)).toEqual([WALLET_A, WALLET_B]);
      expect(dist.owners[0]).toMatchObject({ uiAmount: 150, accounts: 2 });
      expect(dist.top10Pct).toBeCloseTo(20, 5);

      const { defaultSmartMoneyProvider } = await import('../src/intelligence/smart-money.js');
      const signal = await defaultSmartMoneyProvider(e2eMint);
      expect(signal).not.toBeNull();
      expect(signal?.wallets).toBe(2);
      expect(signal?.score).toBe(100); // both sampled wallets accumulated
    } finally {
      server.close();
    }
  });
});

describe('Provider health endpoint', () => {  it('reports names and states without any URL or key', async () => {
    process.env.SOLANA_RPC_URL = 'https://solana-mainnet.g.alchemy.com/v2/top-secret-key';
    process.env.HELIUS_API_KEY = 'helius-secret-key';
    const app = express();
    app.use('/api', createProvidersRouter());
    const res = await request(app).get('/api/providers/health').expect(200);
    const text = JSON.stringify(res.body);

    expect(text).not.toContain('top-secret-key');
    expect(text).not.toContain('helius-secret-key');
    expect(text).not.toContain('alchemy.com');
    expect(res.body.rpc.endpoints).toEqual(['alchemy', 'helius-rpc']);
    expect(res.body.rpc.configured).toBe(true);
    expect(res.body.helius.configured).toBe(true);
    expect(res.body.helius.ratePerSecond).toBe(2);
    expect(res.body.holders.note).toContain('not the full holder population');
  });

  it('says the RPC is unconfigured instead of pretending the public endpoint is the primary', async () => {
    const app = express();
    app.use('/api', createProvidersRouter());
    const res = await request(app).get('/api/providers/health').expect(200);

    expect(res.body.rpc.configured).toBe(false);
    expect(res.body.rpc.primary).toBe('public-rpc');
  });
});
