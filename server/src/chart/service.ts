import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { completedOnly, TIMEFRAME_META } from './timeframes.js';
import { assessQuality, sanitize, type SanitizedSeries } from './ohlcv.js';
import { createCandleStore, latestAnalysis, saveAnalysis, type CandleStore } from './store.js';
import { computeIndicators } from './indicators.js';
import { candlestickSummary, detectChartPatterns } from './patterns.js';
import { analyzeStructure, detectZones, findSwings } from './structure.js';
import { manipulationCheck, volumeIntelligence } from './volume.js';
import { analyzeMultiTimeframe, type TimeframeFrame } from './mtf.js';
import { buildSetup, classify, indicatorReadings, scoreChart } from './signal.js';
import { compareVisual } from './visual.js';
import { renderChartSvg } from './render.js';
import { createOhlcvSource } from './source.js';
import type { OhlcvProvider } from './provider.js';
import {
  ENGINE_VERSION,
  TIMEFRAMES,
  type Candle,
  type ChartAnalysis,
  type DataQuality,
  type MarketDataState,
  type PatternHit,
  type Timeframe,
  type Zone,
} from './types.js';

/**
 * Chart Intelligence service: one entry point that fetches/validates candles, computes every reading
 * once, scores them and persists the result. It never authorises a trade — the existing Strategy
 * Engine and Risk Management still decide.
 */

export interface ChartTarget {
  mint: string;
  symbol: string | null;
  pairAddress: string;
  priceUsd: number;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  securityScore: number | null;
  liquidityScore: number | null;
}

export interface AnalyzeOptions {
  timeframes?: Timeframe[];
  limit?: number;
  now?: number;
  /** Recompute even when a fresh cached analysis exists. */
  force?: boolean;
  maxAgeMs?: number;
  /** When false the analysis reads stored candles only; a live fetch needs an explicit refresh. */
  allowFetch?: boolean;
}

export interface CandleBundle {
  timeframe: Timeframe;
  candles: Candle[];
  quality: DataQuality;
  provider: string;
}

export interface ChartService {
  analyze(target: ChartTarget, opts?: AnalyzeOptions): Promise<ChartAnalysis>;
  cached(mint: string): ChartAnalysis | null;
  candles(target: ChartTarget, tf: Timeframe, limit?: number, now?: number, options?: { allowFetch?: boolean }): Promise<CandleBundle>;
  renderSvg(target: ChartTarget, tf: Timeframe, limit?: number): Promise<string>;
}

const DEFAULT_TIMEFRAMES: Timeframe[] = ['5m', '15m', '1h', '4h', '1d'];
const BARS: Partial<Record<Timeframe, number>> = { '1m': 300, '5m': 288, '15m': 240, '1h': 240, '4h': 240, '1d': 200 };

export function liquidityQuality(liquidityUsd: number | null, volume24hUsd: number | null): number | null {
  if (liquidityUsd === null) return null;
  // Depth matters more than turnover; 250k USD of pool depth is a full score, 10k is close to zero.
  const depth = Math.max(0, Math.min(1, (Math.log10(Math.max(1, liquidityUsd)) - 4) / (Math.log10(250_000) - 4)));
  const turnover = volume24hUsd === null ? 0.6 : Math.max(0, Math.min(1, volume24hUsd / Math.max(1, liquidityUsd) / 2));
  return Math.round((depth * 0.75 + turnover * 0.25) * 100);
}

export interface ServiceDeps {
  db: Db;
  logger: Logger;
  provider?: OhlcvProvider;
  /** Injected clock, so analysis timestamps and staleness are testable. */
  now?: () => number;
}

export function resolveTarget(db: Db, mint: string): ChartTarget | null {
  const row = db
    .prepare(
      `SELECT t.mint, t.symbol,
              (SELECT pair_address FROM token_pairs WHERE token_mint = t.mint ORDER BY updated_at DESC LIMIT 1) AS pairAddress,
              (SELECT price_usd FROM token_pairs WHERE token_mint = t.mint ORDER BY updated_at DESC LIMIT 1) AS priceUsd,
              (SELECT liquidity_usd FROM token_pairs WHERE token_mint = t.mint ORDER BY updated_at DESC LIMIT 1) AS liquidityUsd,
              (SELECT vol_h24_usd FROM market_snapshots WHERE token_mint = t.mint ORDER BY captured_at DESC LIMIT 1) AS volH24Usd,
              (SELECT total_score FROM token_scores WHERE token_mint = t.mint ORDER BY scored_at DESC LIMIT 1) AS score
       FROM tokens t WHERE t.mint = ?`,
    )
    .get(mint) as
    | { mint: string; symbol: string | null; pairAddress: string | null; priceUsd: number | null; liquidityUsd: number | null; volH24Usd: number | null; score: number | null }
    | undefined;
  if (!row || !row.pairAddress || !row.priceUsd || !(row.priceUsd > 0)) return null;
  return {
    mint: row.mint,
    symbol: row.symbol,
    pairAddress: row.pairAddress,
    priceUsd: row.priceUsd,
    liquidityUsd: row.liquidityUsd,
    volume24hUsd: row.volH24Usd,
    securityScore: row.score,
    liquidityScore: liquidityQuality(row.liquidityUsd, row.volH24Usd),
  };
}

export function createChartService(deps: ServiceDeps): ChartService {
  const { db, logger } = deps;
  const provider = deps.provider ?? createOhlcvSource();
  const store = createCandleStore(db, () => new Date(deps.now ? deps.now() : Date.now()));

  async function load(
    target: ChartTarget,
    tf: Timeframe,
    limit: number,
    nowMs: number,
    options: { allowFetch?: boolean } = {},
  ): Promise<CandleBundle> {
    const allowFetch = options.allowFetch ?? true;
    const bars = Math.max(30, Math.min(500, limit));
    let raw: Candle[] = [];
    let source = provider.name;
    let fetchFailed = false;
    if (allowFetch) {
      try {
        const series = await provider.fetchCandles(target.pairAddress, tf, bars);
        raw = series.candles;
        source = series.provider;
        if (raw.length > 0) store.upsert({ pairAddress: target.pairAddress, tokenMint: target.mint, timeframe: tf }, raw, source);
      } catch (err) {
        fetchFailed = true;
        logger.warn('chart', 'OHLCV fetch failed; falling back to stored candles', {
          pair: target.pairAddress,
          timeframe: tf,
          error: String(err),
        });
      }
    }

    // Providers return the in-progress bar; indicators must only ever see completed candles.
    const completed = completedOnly(raw, tf, nowMs);
    let candles = completed;
    if (!allowFetch || fetchFailed || completed.length < 2) {
      const stored = completedOnly(store.read({ pairAddress: target.pairAddress, tokenMint: target.mint, timeframe: tf }, bars), tf, nowMs);
      candles = stored;
      source = `${provider.name}:stored`;
    }

    const { candles: clean } = sanitize(candles, tf);
    const quality = assessQuality(clean, tf, { nowMs, source });
    if (!allowFetch) {
      quality.notes.push('Read from stored candles without a live fetch; re-analyse to refresh from the provider.');
    } else if (fetchFailed) {
      quality.notes.push('Live OHLCV fetch failed for this timeframe; values come from stored candles.');
    }
    const bundle: CandleBundle = { timeframe: tf, candles: clean, quality, provider: source };
    return bundle;
  }

  /**
   * Freshness of the series behind an analysis, stated once so no consumer has to guess: a stored
   * fallback or a stale timeframe can never be read as live data.
   */
  function marketDataState(bundles: CandleBundle[], primaryTf: Timeframe): MarketDataState {
    const sources = bundles.map((b) => ({
      timeframe: b.timeframe,
      source: b.provider,
      stale: b.quality.stale,
    }));
    const stored = bundles.filter((b) => b.provider.endsWith(':stored')).map((b) => b.timeframe);
    const stale = bundles.filter((b) => b.quality.stale).map((b) => b.timeframe);
    const primary = bundles.find((b) => b.timeframe === primaryTf) ?? bundles[0];
    const newest = primary && primary.candles.length ? primary.candles[primary.candles.length - 1]! : null;
    const newestAt = newest ? newest.time + TIMEFRAME_META[primaryTf].seconds : null;
    const ageSeconds = primary ? primary.quality.staleSeconds : null;
    const live = stored.length === 0 && stale.length === 0 && newest !== null;
    const summary = newest
      ? `${live ? 'live' : stored.length ? 'stored fallback' : 'stale'} (${[...new Set(sources.map((s) => s.source))].join(', ')}), newest ${primaryTf} candle closed ${ageSeconds ?? '?'}s ago`
      : stored.length
        ? `stored fallback (${[...new Set(sources.map((s) => s.source))].join(', ')}) — the live fetch failed and no stored candles were usable, so nothing is analysed`
        : 'no candles — nothing to analyse';
    return {
      live,
      sources,
      staleTimeframes: stale,
      storedTimeframes: stored,
      primaryAgeSeconds: ageSeconds,
      newestCandleAt: newestAt ? new Date(newestAt * 1000).toISOString() : null,
      summary,
    };
  }

  function patternsFor(candles: Candle[], tf: Timeframe): PatternHit[] {
    if (candles.length < 20) return [];
    return detectChartPatterns(candles, tf);
  }

  async function analyze(target: ChartTarget, opts: AnalyzeOptions = {}): Promise<ChartAnalysis> {
    const nowMs = opts.now ?? deps.now?.() ?? Date.now();
    const timeframes = opts.timeframes ?? DEFAULT_TIMEFRAMES;
    const limit = opts.limit ?? 240;

    const bundles: CandleBundle[] = [];
    for (const tf of timeframes) {
      bundles.push(await load(target, tf, BARS[tf] ?? limit, nowMs, { allowFetch: opts.allowFetch }));
    }

    const primaryTf: Timeframe = bundles.find((b) => b.timeframe === '1h')?.timeframe ?? bundles[0]!.timeframe;
    const frames: TimeframeFrame[] = bundles
      .filter((b) => b.candles.length >= 15)
      .map((b) => ({ timeframe: b.timeframe, candles: b.candles, indicators: computeIndicators(b.candles) }));

    const primary = bundles.find((b) => b.timeframe === primaryTf) ?? bundles[0]!;
    const primaryCandles = primary.candles;
    const primaryIndicators = computeIndicators(primaryCandles);
    const mtf = analyzeMultiTimeframe(frames);
    const volume = primaryCandles.length >= 21 ? volumeIntelligence(primaryCandles, primaryTf) : null;
    const manipulation = manipulationCheck({ candles: primaryCandles, tf: primaryTf, liquidityUsd: target.liquidityUsd, volume24hUsd: target.volume24hUsd });

    const zones: Zone[] = [];
    const structures = [];
    for (const b of bundles) {
      if (b.candles.length < 25) continue;
      zones.push(...detectZones(b.candles, b.timeframe));
      structures.push(analyzeStructure(b.candles, b.timeframe));
    }

    const candleSummary = candlestickSummary(primaryCandles, primaryTf);
    const allChartPatterns = bundles.flatMap((b) => (b.candles.length >= 20 ? patternsFor(b.candles, b.timeframe) : []));
    const confirmedBullish = allChartPatterns.some((p) => p.state === 'confirmed' && p.bias === 'bullish');

    const price = primaryCandles.length ? primaryCandles[primaryCandles.length - 1]!.close : target.priceUsd;
    const { dimensions, score } = scoreChart({
      primaryTf,
      indicators: primaryIndicators,
      mtf,
      volume,
      candles: candleSummary,
      zones,
      manipulation,
      dataQuality: bundles.map((b) => b.quality),
      price,
      securityScore: target.securityScore,
      liquidityScore: target.liquidityScore,
    });

    const classification = classify({
      score,
      mtf,
      manipulation,
      dataQuality: bundles.map((b) => b.quality),
      securityScore: target.securityScore,
      liquidityScore: target.liquidityScore,
      confirmedBullishPattern: confirmedBullish,
    });

    const atrValue = primaryIndicators.atr[primaryIndicators.atr.length - 1] ?? null;
    const breakout = allChartPatterns.find((p) => p.state === 'confirmed')?.confirmation ?? null;
    const setup = classification === 'REJECT' ? null : buildSetup({ price, atr: atrValue, zones, tf: primaryTf, patternBreakout: null });
    const reasoning = buildReasoning(classification, score, dimensions, mtf, volume, manipulation, candleSummary, confirmedBullish);
    const invalidation = [...(setup?.invalidation ?? []), ...manipulation.evidence];

    const analysis: ChartAnalysis = {
      mint: target.mint,
      symbol: target.symbol,
      pairAddress: target.pairAddress,
      priceUsd: round(price),
      analyzedAt: new Date(nowMs).toISOString(),
      dataQuality: bundles.map((b) => b.quality),
      indicators: indicatorReadings(primaryIndicators, primaryTf, primaryCandles.length ? primaryCandles[primaryCandles.length - 1]!.time : null),
      candlestickPatterns: candleSummary.hits,
      chartPatterns: allChartPatterns,
      structure: structures,
      zones: zones.slice(0, 12),
      multiTimeframe: mtf,
      volume,
      manipulation,
      dimensions,
      score,
      classification,
      setup,
      reasoning,
      invalidation,
      visual: null,
      caveats: [
        'Patterns and indicators describe the past; they are not a prediction of future price.',
        'Chart screenshots are never used as a source of execution prices — the quantitative OHLCV series is authoritative.',
        'This analysis is not execution authorisation: the Strategy Engine and Risk Management still decide.',
        breakout ? `Breakout reference: ${breakout}` : 'No confirmed chart pattern is currently actionable.',
      ],
      version: ENGINE_VERSION,
      marketData: marketDataState(bundles, primaryTf),
    };

    // Visual layer: render the chart we just analysed and re-read it, so a rendering/overlay
    // disagreement is surfaced as CONFLICT instead of being silently trusted.
    try {
      // Compare the chart that was actually drawn with the exact window it was drawn from: the
      // renderer draws the newest 120 bars, so checking it against the whole series reported a
      // bar-count disagreement on every analysis with more than 120 candles. The overlays are the
      // full-series EMAs sliced to that window, so the drawing ends on the values the analysis
      // reports instead of on a re-warmed EMA computed from the window alone.
      const window = primaryCandles.slice(-120);
      const windowIndicators = {
        ...primaryIndicators,
        closes: window.map((c) => c.close),
        ema9: primaryIndicators.ema9.slice(-window.length),
        ema20: primaryIndicators.ema20.slice(-window.length),
        ema50: primaryIndicators.ema50.slice(-window.length),
      };
      const svg = renderChartSvg({
        candles: window,
        timeframe: primaryTf,
        indicators: windowIndicators,
        zones,
        patterns: allChartPatterns.filter((p) => p.timeframe === primaryTf),
        setup: analysis.setup,
        symbol: target.symbol ?? target.mint.slice(0, 6),
      });
      const visual = compareVisual(analysis, { svg, candles: window, timeframe: primaryTf });
      analysis.visual = visual;
      if (visual && visual.disagreements.length > 0 && analysis.classification === 'STRONG_BUY_CANDIDATE') {
        analysis.classification = 'CONFLICT';
        analysis.reasoning.unshift('Downgraded to CONFLICT: the rendered chart disagrees with the quantitative series.');
      }
    } catch (err) {
      analysis.visual = { checked: false, disagreements: [], notes: [`Chart rendering failed: ${String(err)}`.slice(0, 160)] };
    }

    saveAnalysis(db, analysis);
    return analysis;
  }

  return {
    analyze,
    cached(mint: string): ChartAnalysis | null {
      return latestAnalysis(db, mint);
    },
    async candles(target, tf, limit = 240, now = deps.now?.() ?? Date.now(), options?: { allowFetch?: boolean }) {
      return load(target, tf, limit, now, options);
    },
    async renderSvg(target, tf, limit = 120) {
      const bundle = await load(target, tf, limit, deps.now?.() ?? Date.now());
      const analysis = latestAnalysis(db, target.mint);
      const zones = analysis ? analysis.zones : detectZones(bundle.candles, tf);
      return renderChartSvg({
        candles: bundle.candles.slice(-limit),
        timeframe: tf,
        indicators: computeIndicators(bundle.candles),
        zones,
        patterns: analysis ? analysis.chartPatterns.filter((p) => p.timeframe === tf) : [],
        setup: analysis?.setup ?? null,
        symbol: target.symbol ?? target.mint.slice(0, 6),
      });
    },
  };
}

function buildReasoning(
  classification: string,
  score: number | null,
  dimensions: { name: string; score: number | null; detail: string }[],
  mtf: { conflict: boolean; agreement: number; primaryBias: string; secondaryBias: string },
  volume: { relativeVolume: number | null; obvDirection: string; divergence: string | null } | null,
  manipulation: { flags: string[]; verdict: string },
  candles: { hits: { name: string; bias: string }[] },
  confirmedBullish: boolean,
): string[] {
  const out: string[] = [];
  out.push(`Classification ${classification} at ${score === null ? 'n/a' : score}/100.`);
  for (const d of dimensions) {
    if (d.score === null) out.push(`${d.name}: ${d.detail}`);
    else out.push(`${d.name} ${d.score.toFixed(0)}: ${d.detail}`);
  }
  if (mtf.conflict) out.push(`Timeframes conflict (4H/1D ${mtf.primaryBias} vs lower ${mtf.secondaryBias}); no forcing of a trade.`);
  if (volume?.divergence) out.push(`Price/volume divergence detected (${volume.divergence}).`);
  if (candles.hits.length) out.push(`Candlestick: ${candles.hits.map((h) => `${h.name} (${h.bias})`).join(', ')}.`);
  if (confirmedBullish) out.push('At least one confirmed bullish chart pattern supports the setup.');
  if (manipulation.flags.length) out.push(`Manipulation warnings: ${manipulation.flags.join(', ')}.`);
  if (manipulation.verdict === 'inconclusive') out.push('Breakout quality could not be judged: not enough completed candles.');
  return out;
}

function round(n: number): number {
  return n >= 1 ? Math.round(n * 1e6) / 1e6 : Number(n.toPrecision(8));
}

export { TIMEFRAMES, findSwings, createCandleStore };
