import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { isTimeframe } from '../chart/timeframes.js';
import { createChartService, resolveTarget, type ChartService, type ChartTarget } from '../chart/service.js';
import { latestAnalysis, recentAnalyses } from '../chart/store.js';
import { runStudy, DEFAULT_COSTS, DEFAULT_STUDY } from '../chart/study.js';
import type { ChartAnnotation } from '../scanner/scanner.js';

/**
 * Chart Intelligence endpoints. Mounted inside the owner-authenticated router, so every route here
 * inherits the session + CSRF gate. Nothing here executes a trade.
 */

export interface ChartApiDeps {
  db: Db;
  logger: Logger;
  chart: ChartService;
}

const mintSchema = z.string().min(32).max(44).regex(/^[1-9A-HJ-NP-Za-km-z]+$/, 'not a base58 mint address');

export function createChartRouter({ db, logger, chart }: ChartApiDeps): express.Router {
  const router = express.Router();

  const target = (mint: string): ChartTarget | null => resolveTarget(db, mint);

  router.get('/chart/tokens', (_req: Request, res: Response) => {
    const rows = db
      .prepare(
        `SELECT t.mint, t.symbol, t.name, p.pair_address AS pairAddress, p.price_usd AS priceUsd,
                (SELECT max(ca.analyzed_at) FROM chart_analyses ca WHERE ca.token_mint = t.mint) AS analyzedAt
         FROM tokens t
         JOIN token_pairs p ON p.token_mint = t.mint
         GROUP BY t.mint
         ORDER BY (analyzedAt IS NULL) ASC, t.last_seen_at DESC LIMIT 50`,
      )
      .all() as {
      mint: string;
      symbol: string | null;
      name: string | null;
      pairAddress: string;
      priceUsd: number;
      analyzedAt: string | null;
    }[];
    res.json({ tokens: rows, timeframes: ['1m', '5m', '15m', '1h', '4h', '1d'] });
  });

  router.get('/chart/signals', (req: Request, res: Response) => {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));
    const items = recentAnalyses(db, limit).map((a) => ({
      mint: a.mint,
      symbol: a.symbol,
      classification: a.classification,
      score: a.score,
      analyzedAt: a.analyzedAt,
      priceUsd: a.priceUsd,
      conflict: a.multiTimeframe.conflict,
      agreement: a.multiTimeframe.agreement,
      setup: a.setup,
    }));
    res.json({ signals: items });
  });

  router.get('/chart/:mint', async (req: Request, res: Response) => {
    const parsed = mintSchema.safeParse(req.params.mint);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'mint must be a base58 Solana address' });
      return;
    }
    const tfParam = String(req.query.tf ?? '1h');
    if (!isTimeframe(tfParam)) {
      res.status(400).json({ error: 'bad_request', message: 'tf must be one of 1m, 5m, 15m, 1h, 4h, 1d' });
      return;
    }
    const mint = parsed.data;
    const t = target(mint);
    if (!t) {
      res.status(404).json({ error: 'not_found', message: 'Token has no priced pair yet — run a scan first' });
      return;
    }

    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    let analysis = refresh ? null : latestAnalysis(db, mint);
    // A page view must not sit on the provider's rate limit: compute from stored candles and
    // fetch live only for an explicit refresh, or when the store has nothing for this token.
    const hasStoredCandles = db.prepare('SELECT 1 FROM candles WHERE token_mint = ? LIMIT 1').get(mint) !== undefined;
    const allowFetch = refresh || !hasStoredCandles;
    if (!analysis) {
      try {
        analysis = await chart.analyze(t, { force: true, allowFetch });
      } catch (err) {
        logger.error('chart', 'Chart analysis failed', { mint, error: String(err) });
        res.status(502).json({ error: 'upstream_failure', message: 'OHLCV provider unavailable; no analysis can be produced from missing data' });
        return;
      }
    }

    const bundle = await chart
      .candles(t, tfParam, 200, undefined, { allowFetch: refresh })
      .catch(() => null);
    res.json({
      analysis,
      candles: bundle
        ? { timeframe: bundle.timeframe, provider: bundle.provider, quality: bundle.quality, series: bundle.candles.slice(-160) }
        : null,
    });
  });

  router.post('/chart/:mint/analyze', async (req: Request, res: Response) => {
    const parsed = mintSchema.safeParse(req.params.mint);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'mint must be a base58 Solana address' });
      return;
    }
    const t = target(parsed.data);
    if (!t) {
      res.status(404).json({ error: 'not_found', message: 'Token has no priced pair yet — run a scan first' });
      return;
    }
    try {
      const analysis = await chart.analyze(t, { force: true });
      res.json({ analysis });
    } catch (err) {
      logger.error('chart', 'Chart analysis failed', { mint: parsed.data, error: String(err) });
      res.status(502).json({ error: 'upstream_failure', message: 'OHLCV provider unavailable; no analysis can be produced from missing data' });
    }
  });

  router.get('/chart/:mint/render.svg', async (req: Request, res: Response) => {
    const parsed = mintSchema.safeParse(req.params.mint);
    const tfParam = String(req.query.tf ?? '1h');
    if (!parsed.success || !isTimeframe(tfParam)) {
      res.status(400).json({ error: 'bad_request', message: 'mint and tf are required' });
      return;
    }
    const t = target(parsed.data);
    if (!t) {
      res.status(404).json({ error: 'not_found', message: 'Token has no priced pair yet' });
      return;
    }
    try {
      const svg = await chart.renderSvg(t, tfParam, 120);
      res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
    } catch (err) {
      logger.error('chart', 'Chart render failed', { mint: parsed.data, error: String(err) });
      res.status(502).json({ error: 'upstream_failure', message: 'OHLCV provider unavailable' });
    }
  });

  const studySchema = z.object({
    timeframe: z.string().optional(),
    bars: z.number().int().min(100).max(500).optional(),
  });

  router.post('/chart/:mint/study', async (req: Request, res: Response) => {
    const parsed = mintSchema.safeParse(req.params.mint);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'mint must be a base58 Solana address' });
      return;
    }
    const body = studySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: 'bad_request', message: 'bars must be an integer between 100 and 500' });
      return;
    }
    const tfParam = body.data.timeframe ?? '15m';
    if (!isTimeframe(tfParam)) {
      res.status(400).json({ error: 'bad_request', message: 'unsupported timeframe' });
      return;
    }
    const t = target(parsed.data);
    if (!t) {
      res.status(404).json({ error: 'not_found', message: 'Token has no priced pair yet' });
      return;
    }
    try {
      const bundle = await chart.candles(t, tfParam, body.data.bars ?? 300);
      const result = runStudy(bundle.candles, tfParam, DEFAULT_STUDY, DEFAULT_COSTS);
      db.prepare(
        'INSERT INTO chart_studies (created_at, token_mint, symbol, timeframe, bars, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(new Date().toISOString(), t.mint, t.symbol, tfParam, bundle.candles.length, JSON.stringify(result));
      res.json({ study: result, quality: bundle.quality });
    } catch (err) {
      logger.error('chart', 'Chart study failed', { mint: parsed.data, error: String(err) });
      res.status(502).json({ error: 'upstream_failure', message: 'OHLCV provider unavailable' });
    }
  });

  return router;
}

/**
 * Adapter used by the scanner. It returns only the annotation fields the scanner needs, and never
 * throws: a failed analysis leaves the decision exactly as the Strategy Engine left it.
 */
export function createChartAnnotator(chart: ChartService, db: Db, logger: Logger): { annotate(mint: string): Promise<ChartAnnotation | null> } {
  return {
    async annotate(mint: string): Promise<ChartAnnotation | null> {
      const cachedAnalysis = latestAnalysis(db, mint);
      if (cachedAnalysis) {
        const ageMs = Date.now() - Date.parse(cachedAnalysis.analyzedAt);
        if (ageMs < 3 * 60 * 1000) return toAnnotation(cachedAnalysis, Math.round(ageMs / 1000));
      }
      const t = resolveTarget(db, mint);
      if (!t) return null;
      try {
        const analysis = await chart.analyze(t);
        return toAnnotation(analysis);
      } catch (err) {
        logger.warn('chart', 'Chart annotation unavailable for this token', { mint, error: String(err) });
        return null;
      }
    },
  };
}

function toAnnotation(
  analysis: {
    classification: ChartAnnotation['classification'];
    score: number | null;
    multiTimeframe: { conflict: boolean };
    visual: { disagreements: string[] } | null;
    reasoning: string[];
    marketData?: { live: boolean; primaryAgeSeconds: number | null; summary: string };
  },
  ageSeconds = 0,
): ChartAnnotation {
  const first = analysis.reasoning.find((r) => r.startsWith('Classification')) ?? '';
  const dataAge = (analysis.marketData?.primaryAgeSeconds ?? 0) + ageSeconds;
  const live = (analysis.marketData?.live ?? false) && ageSeconds < 60;
  return {
    classification: analysis.classification,
    score: analysis.score,
    conflict: analysis.multiTimeframe.conflict || (analysis.visual?.disagreements.length ?? 0) > 0,
    disagreements: analysis.visual?.disagreements ?? [],
    // The freshness is part of the text, so a decision log can never read stale chart data as live.
    summary: `${first.replace(/^Classification\s+/, '')} (chart data ${live ? 'live' : 'not live'}, ${dataAge}s old)`
      .slice(0, 200),
    liveData: live,
    dataAgeSeconds: dataAge,
  };
}

export { createChartService };
