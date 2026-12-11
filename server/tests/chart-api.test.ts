import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { authedApp, makeDb, MINT, PAIR, quietLogger, seedDecisions, configure } from './helpers.js';
import { createApp } from '../src/app.js';
import type { ChartService, CandleBundle } from '../src/chart/service.js';
import { createChartAnnotator } from '../src/api/chart.js';
import { latestAnalysis, saveAnalysis } from '../src/chart/store.js';
import { runScan } from '../src/scanner/scanner.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import type { ChartAnalysis, Candle, Timeframe } from '../src/chart/types.js';
import type { ChartAnnotation } from '../src/scanner/scanner.js';
import { chartGateDecision, normaliseGate } from '../src/scanner/chart-gate.js';
import type { Db } from '../src/db/client.js';

function series(n = 120, tf: Timeframe = '1h'): Candle[] {
  const step = tf === '1d' ? 86_400 : 3600;
  const base = 1_700_000_000;
  return Array.from({ length: n }, (_, i) => {
    const close = 10 + Math.sin(i / 5) * 0.5 + i * 0.01;
    return { time: base + i * step, open: close - 0.02, high: close + 0.1, low: close - 0.1, close, volume: 1000 + i };
  });
}

function fakeAnalysis(classification: ChartAnalysis['classification'] = 'WATCH'): ChartAnalysis {
  return {
    mint: MINT,
    symbol: 'TEST',
    pairAddress: PAIR,
    priceUsd: 10.5,
    analyzedAt: new Date().toISOString(),
    dataQuality: [],
    indicators: [],
    candlestickPatterns: [],
    chartPatterns: [],
    structure: [],
    zones: [],
    multiTimeframe: { agreement: 0, primaryBias: 'neutral', secondaryBias: 'neutral', conflict: false, views: [], notes: [] },
    volume: null,
    manipulation: { flags: [], verdict: 'clean', evidence: [], notes: [] },
    dimensions: [],
    score: 55,
    classification,
    setup: null,
    reasoning: ['Classification WATCH at 55/100.'],
    invalidation: [],
    visual: { checked: true, disagreements: [], notes: [] },
    caveats: ['Analytical output only.'],
    version: 'chart-intel-v1',
  };
}

function fakeService(
  opts: { fail?: boolean; analysis?: ChartAnalysis; candles?: Candle[] } = {},
): ChartService & { calls: number; candleCalls: { tf: Timeframe; allowFetch?: boolean }[]; analyzeOpts: { allowFetch?: boolean; force?: boolean }[] } {
  const bundle: CandleBundle = {
    timeframe: '1h',
    candles: opts.candles ?? series(),
    quality: { timeframe: '1h', count: 120, expected: 120, missing: [], duplicates: 0, outliers: [], staleSeconds: 0, stale: false, completeness: 1, usable: true, notes: [] },
    provider: 'fake',
  };
  const service = {
    calls: 0,
    candleCalls: [] as { tf: Timeframe; allowFetch?: boolean }[],
    analyzeOpts: [] as { allowFetch?: boolean; force?: boolean }[],
    async analyze(_t: unknown, options?: { allowFetch?: boolean; force?: boolean }) {
      service.calls += 1;
      service.analyzeOpts.push(options ?? {});
      if (opts.fail) throw new Error('provider down');
      return opts.analysis ?? fakeAnalysis();
    },
    cached: () => null,
    async candles(_t: unknown, tf: Timeframe, _limit?: number, _now?: number, options?: { allowFetch?: boolean }) {
      service.candleCalls.push({ tf, allowFetch: options?.allowFetch });
      return { ...bundle, timeframe: tf };
    },
    async renderSvg() {
      return '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    },
  };
  return service as unknown as ChartService & {
    calls: number;
    candleCalls: { tf: Timeframe; allowFetch?: boolean }[];
    analyzeOpts: { allowFetch?: boolean; force?: boolean }[];
  };
}

/** A token row with a priced pair, a snapshot and a score, so `resolveTarget` succeeds. */
function seedToken(db: Db, opts: { price?: number; score?: number | null } = {}): void {
  const at = new Date().toISOString();
  db.prepare(
    "INSERT OR REPLACE INTO tokens (mint, symbol, name, chain_id, first_seen_at, last_seen_at, source) VALUES (?, 'TEST', 'Test Token', 'solana', ?, ?, 'test')",
  ).run(MINT, at, at);
  db.prepare(
    `INSERT OR REPLACE INTO token_pairs (pair_address, token_mint, dex_id, quote_mint, quote_symbol, price_usd, liquidity_usd, updated_at)
     VALUES (?, ?, 'raydium', 'USDC', 'USDC', ?, 120000, ?)`,
  ).run(PAIR, MINT, opts.price ?? 10.5, at);
  db.prepare(
    'INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, vol_h24_usd) VALUES (?, ?, ?, ?, 120000, 500000)',
  ).run(PAIR, MINT, at, opts.price ?? 10.5);
  if (opts.score !== null) {
    db.prepare(
      `INSERT INTO token_scores (token_mint, pair_address, scored_at, total_score, band, coverage, risk_level, components_json, reasons_json)
       VALUES (?, ?, ?, ?, 'B', 0.92, 'low', '{}', '[]')`,
    ).run(MINT, PAIR, at, opts.score ?? 78);
  }
}

describe('chart API — optional owner gate', () => {
  it('rejects an unauthenticated read with 401', async () => {
    const db = makeDb();
    seedToken(db);
    // Built without the credential-injecting wrapper: this is the missing-auth case.
    const app = createApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService(), ownerAuth: true });
    await request(app).get(`/api/chart/${MINT}`).expect(401);
    await request(app).post(`/api/chart/${MINT}/analyze`).expect(401);
  });

  it('serves the analysis, candles and their quality to the owner', async () => {
    const db = makeDb();
    seedToken(db);
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService() });
    const res = await request(app).get(`/api/chart/${MINT}?tf=1h`).expect(200);
    expect(res.body.analysis.classification).toBe('WATCH');
    expect(res.body.candles.timeframe).toBe('1h');
    expect(res.body.candles.series.length).toBeGreaterThan(0);
    expect(res.body.candles.quality.usable).toBe(true);
  });

  it('serves a stored analysis without a live candle fetch, and fetches only on refresh', async () => {
    const db = makeDb();
    seedToken(db);
    const chart = fakeService();
    saveAnalysis(db, fakeAnalysis());
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart });

    await request(app).get(`/api/chart/${MINT}?tf=1h`).expect(200);
    expect(chart.calls).toBe(0);
    expect(chart.candleCalls[0]).toEqual({ tf: '1h', allowFetch: false });

    await request(app).get(`/api/chart/${MINT}?tf=1h&refresh=1`).expect(200);
    expect(chart.candleCalls.at(-1)).toEqual({ tf: '1h', allowFetch: true });
  });

  it('computes a first analysis from stored candles instead of waiting on a live fan-out', async () => {
    const db = makeDb();
    seedToken(db);
    db.prepare(
      `INSERT INTO candles (pair_address, token_mint, timeframe, bucket_start, open, high, low, close, volume_usd, source, fetched_at)
       VALUES (?, ?, '1h', 1, 1, 1, 1, 1, 1, 'geckoterminal', '2026-01-01T00:00:00.000Z')`,
    ).run(PAIR, MINT);
    const chart = fakeService();
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart });

    await request(app).get(`/api/chart/${MINT}?tf=1h`).expect(200);
    expect(chart.analyzeOpts[0]).toEqual({ force: true, allowFetch: false });

    await request(app).get(`/api/chart/${MINT}?tf=1h&refresh=1`).expect(200);
    expect(chart.analyzeOpts.at(-1)).toEqual({ force: true, allowFetch: true });
  });

  it('refuses a non-base58 mint with 400 and an unscanned token with 404', async () => {
    const db = makeDb();
    seedToken(db);
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService() });
    await request(app).get('/api/chart/not-a-mint').expect(400);
    const other = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
    await request(app).get(`/api/chart/${other}`).expect(404);
  });

  it('answers 502 instead of inventing an analysis when the provider fails', async () => {
    const db = makeDb();
    seedToken(db);
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService({ fail: true }) });
    const res = await request(app).get(`/api/chart/${MINT}?refresh=1`).expect(502);
    expect(res.body.error).toBe('upstream_failure');
  });

  it('runs the walk-forward study and stores it', async () => {
    const db = makeDb();
    seedToken(db);
    const candles = series(240, '15m');
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService({ candles }) });
    const res = await request(app).post(`/api/chart/${MINT}/study`).send({ timeframe: '15m', bars: 200 }).expect(200);
    expect(res.body.study.baseline).toBeDefined();
    expect(res.body.study.chartFiltered).toBeDefined();
    expect(res.body.study.notes.join(' ')).toContain('not out-of-sample');
    const row = db.prepare('SELECT COUNT(*) AS n FROM chart_studies').get() as { n: number };
    expect(row.n).toBe(1);
  });

  it('rejects an out-of-range study request', async () => {
    const db = makeDb();
    seedToken(db);
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService() });
    await request(app).post(`/api/chart/${MINT}/study`).send({ bars: 5000 }).expect(400);
  });

  it('keeps the chart gate values validated on the settings endpoint', async () => {
    const db = makeDb();
    const app = authedApp({ db, market: fakeMarket(), logger: quietLogger, chart: fakeService() });
    await request(app).patch('/api/settings').send({ chart_gate: 'nonsense' }).expect(400);
    const ok = await request(app).patch('/api/settings').send({ chart_gate: 'block' }).expect(200);
    expect(ok.body.settings.chart_gate).toBe('block');
  });
});

describe('chart annotator', () => {
  it('reuses a fresh stored analysis instead of refetching', async () => {
    const db = makeDb();
    seedToken(db);
    saveAnalysis(db, fakeAnalysis('BUY_CANDIDATE'));
    const service = fakeService();
    const annotator = createChartAnnotator(service, db, quietLogger);
    const annotation = await annotator.annotate(MINT);
    expect(annotation!.classification).toBe('BUY_CANDIDATE');
    expect(service.calls).toBe(0);
  });

  it('re-analyses when the stored analysis is older than three minutes', async () => {
    const db = makeDb();
    seedToken(db);
    const stale = { ...fakeAnalysis('REJECT'), analyzedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
    saveAnalysis(db, stale);
    const service = fakeService({ analysis: fakeAnalysis('WATCH') });
    const annotator = createChartAnnotator(service, db, quietLogger);
    const annotation = await annotator.annotate(MINT);
    expect(service.calls).toBe(1);
    expect(annotation!.classification).toBe('WATCH');
  });
});

function fakeMarket(): DexScreenerClient {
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
    stats() {
      return { cachedEntries: 0, rateLimitAvailable: 100 };
    },
  } as unknown as DexScreenerClient;
}

describe('chart gate decision', () => {
  const ann = (classification: ChartAnnotation['classification'], disagreements: string[] = []): ChartAnnotation => ({
    classification,
    score: 50,
    conflict: classification === 'CONFLICT',
    disagreements,
    summary: `${classification} summary`,
  });

  it('never blocks in off or annotate mode, whatever the chart says', () => {
    for (const gate of ['off', 'annotate'] as const) {
      for (const c of ['STRONG_BUY_CANDIDATE', 'BUY_CANDIDATE', 'WATCH', 'CONFLICT', 'REJECT'] as const) {
        expect(chartGateDecision(gate, ann(c))).toEqual({ block: false, reason: null });
      }
    }
  });

  it('blocks a REJECT or CONFLICT only in block mode', () => {
    expect(chartGateDecision('block', ann('REJECT')).block).toBe(true);
    expect(chartGateDecision('block', ann('CONFLICT')).block).toBe(true);
    expect(chartGateDecision('block', ann('WATCH')).block).toBe(false);
    expect(chartGateDecision('block', ann('BUY_CANDIDATE')).block).toBe(false);
    expect(chartGateDecision('block', ann('STRONG_BUY_CANDIDATE')).block).toBe(false);
  });

  it('names the classification and the disagreement in the block reason', () => {
    const decision = chartGateDecision('block', ann('CONFLICT', ['EMA9 drawn at 10 but computed at 12']));
    expect(decision.reason).toContain('chart gate CONFLICT');
    expect(decision.reason).toContain('EMA9 drawn at 10 but computed at 12');
  });

  it('treats a missing annotation as no opinion', () => {
    expect(chartGateDecision('block', null)).toEqual({ block: false, reason: null });
  });

  it('normalises unknown gate values to annotate (fails safe, never blocks)', () => {
    expect(normaliseGate('block')).toBe('block');
    expect(normaliseGate('off')).toBe('off');
    expect(normaliseGate('nonsense')).toBe('annotate');
    expect(normaliseGate(undefined)).toBe('annotate');
  });
});

describe('scanner chart gate', () => {
  function scannedDb(): Db {
    const db = makeDb({ system_paused: false });
    seedDecisions(db, 30);
    return db;
  }

  async function scan(gate: 'off' | 'annotate' | 'block', classification: ChartAnnotation['classification']) {
    const db = scannedDb();
    configure(db, { chart_gate: gate });
    const result = await runScan({
      db,
      market: fakeMarket(),
      logger: quietLogger,
      skipExecution: true,
      securityProvider: async () => null,
      smartMoney: null,
      // Hermetic: no live Birdeye calls from the test suite.
      intel: null,
    prices: null,
      prices: null,
      chart: {
        async annotate() {
          return { classification, score: 20, conflict: classification === 'CONFLICT', disagreements: [], summary: `${classification} summary` };
        },
      },
    });
    return { result, db };
  }

  it('off mode does not call the annotator at all', async () => {
    const { result } = await scan('off', 'CONFLICT');
    expect(result.chart).toHaveLength(0);
    expect(result.blocked).toHaveLength(0);
  });

  it('annotate mode records the chart view without touching any decision', async () => {
    const { result } = await scan('annotate', 'REJECT');
    expect(result.chart.length).toBeGreaterThan(0);
    expect(result.chart[0]!.classification).toBe('REJECT');
    expect(result.blocked).toHaveLength(0);
  });

  it('block mode can only reduce the number of BUYs, never add one', async () => {
    const base = await scan('off', 'REJECT');
    const blockedRun = await scan('block', 'REJECT');
    expect(blockedRun.result.decisions.buy).toBeLessThanOrEqual(base.result.decisions.buy);
    // Every blocked entry is a downgrade of an existing approval and says so.
    for (const reason of blockedRun.result.blocked) expect(reason).toMatch(/chart gate (REJECT|CONFLICT)/);
    // No decision row that the gate touched is left as BUY.
    const rows = blockedRun.db.prepare("SELECT action, reasoning FROM ai_decisions WHERE reasoning LIKE 'Chart gate%'").all() as { action: string; reasoning: string }[];
    for (const row of rows) {
      expect(row.action).toBe('WAIT');
      expect(row.reasoning).toContain('does not authorise');
    }
  });
});

describe('store', () => {
  it('persists the latest analysis per mint', async () => {
    const db = makeDb();
    saveAnalysis(db, fakeAnalysis('STRONG_BUY_CANDIDATE'));
    expect(latestAnalysis(db, MINT)!.classification).toBe('STRONG_BUY_CANDIDATE');
  });
});
