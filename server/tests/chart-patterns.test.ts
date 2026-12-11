import { describe, expect, it } from 'vitest';
import { aggregateCandles, bucketStart, completedOnly } from '../src/chart/timeframes.js';
import { assessQuality, isValidCandle, sanitize } from '../src/chart/ohlcv.js';
import { detectCandlestickPatterns } from '../src/chart/candles.js';
import { analyzeStructure, detectZones, findSwings, nearestZones } from '../src/chart/structure.js';
import { detectChartPatterns } from '../src/chart/patterns.js';
import { volumeIntelligence, manipulationCheck } from '../src/chart/volume.js';
import { analyzeMultiTimeframe, buildFrames } from '../src/chart/mtf.js';
import { classify, scoreChart, buildSetup } from '../src/chart/signal.js';
import { compareVisual } from '../src/chart/visual.js';
import { renderChartSvg } from '../src/chart/render.js';
import { computeIndicators } from '../src/chart/indicators.js';
import type { Candle, ChartAnalysis, DataQuality, Timeframe, Zone } from '../src/chart/types.js';

const T0 = 1_700_000_100; // aligned to a 1m/5m/15m and 300s boundary

// Zig-zag with confirmed swings (two bars either side): highs 12 -> 13.5 (HH), lows 10.5 -> 11.8 (HL).
const UPTREND_CLOSES = [10, 11, 12, 11.5, 11, 10.5, 11, 12, 13.5, 13, 12.5, 11.8, 12.5, 13.5, 15, 16];
// Mirror image: highs 15.5 -> 14.2 (LH), lows 14 -> 12.5 (LL).
const DOWNTREND_CLOSES = [16, 15, 14, 14.5, 15, 15.5, 15, 14, 12.5, 13, 13.5, 14.2, 13.5, 12, 10.5, 10];

function candles(closes: number[], opts: { spread?: number; volume?: number | number[]; tfSeconds?: number } = {}): Candle[] {
  const tf = opts.tfSeconds ?? 60;
  const spread = opts.spread ?? 0.5;
  return closes.map((close, i) => ({
    time: T0 + i * tf,
    open: i === 0 ? close : closes[i - 1]!,
    high: close + spread,
    low: close - spread,
    close,
    volume: Array.isArray(opts.volume) ? opts.volume[i]! : (opts.volume ?? 100),
  }));
}

function flatQuality(tf: Timeframe = '1h'): DataQuality {
  return { timeframe: tf, count: 200, expected: 200, missing: [], duplicates: 0, outliers: [], staleSeconds: 0, stale: false, completeness: 1, usable: true, notes: [] };
}

describe('timeframe bucketing and aggregation', () => {
  it('floors each timestamp to its bucket open', () => {
    expect(bucketStart(3_601, '1h')).toBe(3600);
    expect(bucketStart(14_401, '4h')).toBe(14_400);
    expect(bucketStart(10_799, '4h')).toBe(0);
    expect(bucketStart(86_399, '1d')).toBe(0);
    expect(bucketStart(901, '15m')).toBe(900);
  });

  it('excludes the in-progress candle so indicators never see a partial bar', () => {
    const now = 1_700_000_000_000; // epoch ms
    const series = [
      { time: now / 1000 - 180 },
      { time: now / 1000 - 120 },
      { time: now / 1000 - 60 },
      { time: now / 1000 }, // current, still forming
    ];
    // now is not on a minute boundary, so the bar closing at `now` is still in progress.
    const done = completedOnly(series, '1m', now);
    expect(done).toHaveLength(2);
  });

  it('aggregates 1m candles into 5m with correct OHLCV', () => {
    const minute = candles([10, 11, 12, 9, 13, 14], { spread: 1, volume: 10 });
    const five = aggregateCandles(minute, '5m');
    expect(five).toHaveLength(2);
    const first = five[0]!;
    expect(first.open).toBe(10);
    expect(first.high).toBe(14); // max close 13 + spread 1 across the bucket
    expect(first.low).toBe(8);
    expect(first.close).toBe(13);
    expect(first.volume).toBe(50);
  });
});

describe('OHLCV validation', () => {
  it('rejects impossible candles instead of repairing them', () => {
    expect(isValidCandle({ time: 60, open: 10, high: 9, low: 8, close: 10, volume: 1 })).toBe(false);
    expect(isValidCandle({ time: 60, open: 10, high: 11, low: 12, close: 10, volume: 1 })).toBe(false);
    expect(isValidCandle({ time: 60, open: 10, high: 11, low: 9, close: 10.5, volume: -1 })).toBe(false);
    expect(isValidCandle({ time: 60, open: 10, high: 11, low: 9, close: 10.5, volume: 1 })).toBe(true);
  });

  it('deduplicates by bucket and sorts oldest-first', () => {
    const raw: Candle[] = [
      { time: 120, open: 10, high: 11, low: 9, close: 10, volume: 1 },
      { time: 60, open: 9, high: 10, low: 8, close: 9, volume: 1 },
      { time: 61, open: 10, high: 12, low: 9, close: 11, volume: 2 }, // same 1m bucket as 60
    ];
    const { candles: clean, duplicatesDropped } = sanitize(raw, '1m');
    expect(clean.map((c) => c.time)).toEqual([60, 120]);
    expect(clean[0]!.close).toBe(11);
    expect(duplicatesDropped).toBe(1);
  });

  it('counts missing buckets and marks the series unusable past the tolerance', () => {
    const present = candles([10, 11, 12, 13], { tfSeconds: 3600 });
    const gapped = [present[0]!, present[1]!, { ...present[3]!, time: present[1]!.time + 3 * 3600 }];
    const nowMs = (present[3]!.time + 4 * 3600) * 1000;
    const quality = assessQuality(gapped, '1h', { nowMs });
    expect(quality.missing.length).toBe(2);
    expect(quality.completeness).toBeCloseTo(3 / 5, 5);
    expect(quality.usable).toBe(false);
  });

  it('flags stale data when the newest completed candle is too old', () => {
    const series = candles([10, 11, 12], { tfSeconds: 3600 });
    const nowMs = (series[2]!.time + 10 * 3600) * 1000;
    const quality = assessQuality(series, '1h', { nowMs });
    expect(quality.stale).toBe(true);
    expect(quality.usable).toBe(false);
  });

  it('flags a large jump as an outlier but keeps the candle', () => {
    const series = candles([10, 10.1, 10.2, 40, 40.2], { tfSeconds: 3600, spread: 0.05 });
    const quality = assessQuality(series, '1h', { nowMs: (series[4]!.time + 3600) * 1000 });
    expect(quality.outliers).toEqual([series[3]!.time]);
    expect(quality.count).toBe(5);
  });

  it('reports an empty series as unusable rather than inventing data', () => {
    const quality = assessQuality([], '1h', { nowMs: Date.now() });
    expect(quality.usable).toBe(false);
    expect(quality.count).toBe(0);
  });
});

describe('candlestick patterns', () => {
  const last = (closes: Candle[]) => closes[closes.length - 1]!;

  it('detects a bullish engulfing on the last two bars', () => {
    const series = candles([10, 10.2, 10.1, 9.6, 10.4], { spread: 0.05 });
    // Make the last bar engulf the previous red bar.
    series[3] = { ...series[3]!, open: 10.15, close: 9.7, high: 10.2, low: 9.65 };
    series[4] = { ...series[4]!, open: 9.65, close: 10.3, high: 10.35, low: 9.6 };
    const hits = detectCandlestickPatterns(series, '1m');
    const engulf = hits.find((h) => h.name === 'Bullish Engulfing');
    expect(engulf).toBeDefined();
    expect(engulf!.bias).toBe('bullish');
    expect(engulf!.timeframe).toBe('1m');
    expect(engulf!.detectedAt).toBe(last(series).time);
    expect(engulf!.invalidation).toContain('Close below');
  });

  it('detects a doji when the body is a tiny share of the range', () => {
    const series = candles([10, 10.1, 10.2, 10.3], { spread: 0.05 });
    series[3] = { ...series[3]!, open: 10.3, close: 10.301, high: 10.5, low: 10.1 };
    expect(detectCandlestickPatterns(series, '5m').some((h) => h.name === 'Doji')).toBe(true);
  });

  it('detects a hammer from a long lower wick', () => {
    const series = candles([10, 10.1, 10.2, 10.3], { spread: 0.05 });
    series[3] = { ...series[3]!, open: 10.3, close: 10.32, high: 10.36, low: 10.0 };
    const hits = detectCandlestickPatterns(series, '15m');
    expect(hits.some((h) => h.name === 'Hammer')).toBe(true);
  });

  it('detects a shooting star from a long upper wick', () => {
    const series = candles([10, 10.1, 10.2, 10.3], { spread: 0.05 });
    series[3] = { ...series[3]!, open: 10.32, close: 10.3, high: 10.6, low: 10.28 };
    const hits = detectCandlestickPatterns(series, '1h');
    expect(hits.some((h) => h.name === 'Shooting Star')).toBe(true);
  });

  it('never labels a pattern as a prediction: every hit has a confirmation and an invalidation', () => {
    const series = candles([10, 10.2, 10.1, 9.6, 10.4], { spread: 0.05 });
    for (const hit of detectCandlestickPatterns(series, '1h')) {
      expect(hit.confirmation.length).toBeGreaterThan(0);
      expect(hit.invalidation.length).toBeGreaterThan(0);
      expect(hit.confidence).toBeLessThanOrEqual(0.95);
    }
  });
});

describe('market structure', () => {
  it('finds swing highs and lows without repainting', () => {
    const closes = [1, 2, 3, 4, 5, 4, 3, 2, 1, 2, 3, 4, 5, 6, 5, 4, 3];
    const series = candles(closes, { spread: 0.1 });
    const swings = findSwings(series, { leftRight: 1 });
    expect(swings.some((s) => s.kind === 'high')).toBe(true);
    expect(swings.some((s) => s.kind === 'low')).toBe(true);
    // Deterministic: same input, same output.
    expect(findSwings(series, { leftRight: 1 })).toEqual(swings);
  });

  it('reads an uptrend from HH/HL and a downtrend from LH/LL', () => {
    const up = candles(UPTREND_CLOSES, { spread: 0.05 });
    expect(analyzeStructure(up, '1h').trend).toBe('uptrend');
    const down = candles(DOWNTREND_CLOSES, { spread: 0.05 });
    expect(analyzeStructure(down, '1h').trend).toBe('downtrend');
  });

  it('records a CHoCH when price closes against the prevailing structure', () => {
    const series = candles([...UPTREND_CLOSES, 9], { spread: 0.05 });
    const state = analyzeStructure(series, '1h');
    expect(state.trend).toBe('uptrend');
    expect(state.choch?.bias).toBe('bearish');
  });

  it('detects a liquidity sweep when a wick pierces a swing and closes back inside', () => {
    const base = [...UPTREND_CLOSES, 13.2];
    const series = candles(base, { spread: 0.05 });
    series[series.length - 1] = { ...series[series.length - 1]!, high: 20, close: 13.2 };
    const state = analyzeStructure(series, '1h');
    const lastHigh = state.swings.filter((s) => s.kind === 'high').pop()!;
    expect(state.liquiditySweep).not.toBeNull();
    expect(state.liquiditySweep!.bias).toBe('bearish');
    expect(state.liquiditySweep!.level).toBe(lastHigh.price);
  });
});

describe('support and resistance zones', () => {
  it('returns price bands (not single prices) with a touch count', () => {
    const series = candles(UPTREND_CLOSES, { spread: 0.05 });
    const zones = detectZones(series, '1h');
    expect(zones.length).toBeGreaterThan(0);
    for (const z of zones) {
      expect(z.high).toBeGreaterThan(z.low);
      expect(z.touches).toBeGreaterThanOrEqual(1);
      expect(z.timeframe).toBe('1h');
    }
  });

  it('nearestZones picks the closest live band above and below price', () => {
    const zones: Zone[] = [
      { kind: 'support', low: 90, high: 92, touches: 2, strength: 50, timeframe: '1h', lastTouchAt: 1, invalidated: false, volumeRatio: 1 },
      { kind: 'support', low: 95, high: 96, touches: 3, strength: 60, timeframe: '1h', lastTouchAt: 2, invalidated: false, volumeRatio: 1 },
      { kind: 'resistance', low: 105, high: 107, touches: 4, strength: 70, timeframe: '1h', lastTouchAt: 3, invalidated: false, volumeRatio: 1 },
      { kind: 'resistance', low: 100, high: 101, touches: 2, strength: 40, timeframe: '1h', lastTouchAt: 4, invalidated: true, volumeRatio: 1 },
    ];
    const { support, resistance } = nearestZones(zones, 100);
    expect(support!.high).toBe(96);
    expect(resistance!.low).toBe(105);
  });
});

describe('chart patterns', () => {
  it('reports double top as developing before the neckline breaks and confirmed after', () => {
    // Two peaks around 120 with a trough near 110, then a close under the trough.
    const closes = [...new Array(12).fill(100), 110, 120, 112, 110, 118, 120, 114, 111, 108];
    const series = candles(closes, { spread: 0.1 });
    const patterns = detectChartPatterns(series, '1h');
    const dt = patterns.find((p) => p.name === 'Double Top');
    expect(dt).toBeDefined();
    expect(dt!.bias).toBe('bearish');
    expect(dt!.state).toBe('confirmed');
    expect(dt!.invalidation).toContain('Close back above');
  });

  it('distinguishes confirmed from developing patterns', () => {
    const closes = [...new Array(13).fill(100), 110, 120, 112, 110, 118, 120, 115, 116];
    const patterns = detectChartPatterns(candles(closes, { spread: 0.1 }), '1h');
    const dt = patterns.find((p) => p.name === 'Double Top');
    expect(dt!.state).toBe('developing');
  });

  it('finds a bull flag after a sharp impulse and a tight drift', () => {
    const impulse = [100, 104, 109, 113, 118];
    const drift = [117, 117.5, 116.8, 117.2, 116.5, 117];
    const closes = [...new Array(10).fill(100), ...impulse, ...drift];
    const volume = [...new Array(10).fill(100), 100, 100, 100, 100, 100, 60, 55, 58, 54, 56, 52];
    const series = candles(closes, { spread: 0.2, volume });
    const patterns = detectChartPatterns(series, '15m');
    expect(patterns.some((p) => p.name === 'Bull Flag')).toBe(true);
  });

  it('produces no pattern when there is not enough history', () => {
    expect(detectChartPatterns(candles([10, 11, 12]), '1h')).toEqual([]);
  });
});

describe('volume and manipulation intelligence', () => {
  it('computes relative volume against the 20-bar average', () => {
    const vols = new Array(25).fill(100);
    vols[24] = 300;
    const series = candles(new Array(25).fill(10).map((v, i) => v + i * 0.01), { volume: vols });
    const vol = volumeIntelligence(series, '1h');
    expect(vol).not.toBeNull();
    expect(vol!.relativeVolume).toBeGreaterThan(2.5);
    expect(vol!.spike).toBe(true);
  });

  it('says inconclusive rather than clean when the sample is too small', () => {
    const check = manipulationCheck({ candles: candles([10, 11, 12]), tf: '1h', liquidityUsd: 100_000, volume24hUsd: 100_000 });
    expect(check.verdict).toBe('inconclusive');
    expect(check.flags).toEqual([]);
  });

  it('flags a failed breakout and thin liquidity with named evidence', () => {
    const closes = [...new Array(28).fill(10), 12, 9.5];
    const series = candles(closes, { volume: 100 });
    const check = manipulationCheck({ candles: series, tf: '1h', liquidityUsd: 5_000, volume24hUsd: 2_000 });
    expect(check.flags).toContain('failed_breakout');
    expect(check.flags).toContain('low_liquidity');
    expect(check.verdict).toBe('warning');
    expect(check.evidence.length).toBeGreaterThan(0);
  });
});

describe('multi-timeframe analysis', () => {
  it('flags CONFLICT when higher timeframes disagree with lower ones', () => {
    const up = candles(new Array(60).fill(10).map((_, i) => 10 + i * 0.2), { tfSeconds: 14_400, volume: 100 });
    const down = candles(new Array(60).fill(10).map((_, i) => 30 - i * 0.2), { tfSeconds: 900, volume: 100 });
    const report = analyzeMultiTimeframe(buildFrames({ '4h': up, '15m': down }));
    expect(report.conflict).toBe(true);
    expect(report.notes.join(' ')).toContain('CONFLICT');
  });

  it('reports high agreement when all timeframes point the same way', () => {
    const up = candles(new Array(80).fill(10).map((_, i) => 10 + i * 0.2), { volume: 100 });
    const up2 = candles(new Array(80).fill(10).map((_, i) => 10 + i * 0.15), { volume: 100 });
    const report = analyzeMultiTimeframe(buildFrames({ '4h': up, '1h': up2, '15m': up }));
    expect(report.agreement).toBeGreaterThan(50);
    expect(report.conflict).toBe(false);
  });
});

describe('classification guards', () => {
  const baseMtf = { agreement: 60, primaryBias: 'bullish' as const, secondaryBias: 'bullish' as const, conflict: false, views: [], notes: [] };
  const clean = { flags: [] as string[], verdict: 'clean' as const, evidence: [], notes: [] };

  it('refuses any BUY without a token security score', () => {
    expect(classify({ score: 95, mtf: baseMtf, manipulation: clean, dataQuality: [flatQuality()], securityScore: null, liquidityScore: 80, confirmedBullishPattern: true })).toBe('REJECT');
  });

  it('refuses any BUY on stale or incomplete data', () => {
    const stale: DataQuality = { ...flatQuality(), stale: true, usable: false };
    expect(classify({ score: 95, mtf: baseMtf, manipulation: clean, dataQuality: [stale], securityScore: 90, liquidityScore: 80, confirmedBullishPattern: true })).toBe('REJECT');
  });

  it('returns CONFLICT instead of forcing a trade when timeframes disagree', () => {
    expect(classify({ score: 95, mtf: { ...baseMtf, conflict: true }, manipulation: clean, dataQuality: [flatQuality()], securityScore: 90, liquidityScore: 80, confirmedBullishPattern: true })).toBe('CONFLICT');
  });

  it('never returns a buy class when the pump signature is present', () => {
    expect(classify({ score: 95, mtf: baseMtf, manipulation: { ...clean, flags: ['pump_and_dump_signature'], verdict: 'warning' }, dataQuality: [flatQuality()], securityScore: 90, liquidityScore: 80, confirmedBullishPattern: true })).toBe('REJECT');
  });

  it('maps scores onto the five classifications', () => {
    const cls = (score: number) => classify({ score, mtf: baseMtf, manipulation: clean, dataQuality: [flatQuality()], securityScore: 90, liquidityScore: 80, confirmedBullishPattern: true });
    expect(cls(80)).toBe('STRONG_BUY_CANDIDATE');
    expect(cls(65)).toBe('BUY_CANDIDATE');
    expect(cls(50)).toBe('WATCH');
    expect(cls(20)).toBe('REJECT');
  });
});

describe('setup geometry', () => {
  const zones: Zone[] = [
    { kind: 'support', low: 92, high: 93, touches: 3, strength: 70, timeframe: '1h', lastTouchAt: 1, invalidated: false, volumeRatio: 1 },
    { kind: 'resistance', low: 108, high: 109, touches: 3, strength: 70, timeframe: '1h', lastTouchAt: 2, invalidated: false, volumeRatio: 1 },
  ];

  it('builds entry, stop and targets from verified levels only', () => {
    const setup = buildSetup({ price: 100, atr: 2, zones, tf: '1h', patternBreakout: null })!;
    expect(setup.entryHigh).toBeLessThanOrEqual(100);
    expect(setup.entryLow).toBeLessThan(setup.entryHigh);
    expect(setup.stopLoss).toBeLessThan(setup.entryLow);
    expect(setup.targets[0]).toBeGreaterThanOrEqual(108);
    expect(setup.riskReward).toBeGreaterThan(0);
    expect(setup.invalidation).toContain('A completed 1h close below ' + setupString(setup.stopLoss) + ' invalidates the setup.');
  });

  it('returns no setup for a non-positive price', () => {
    expect(buildSetup({ price: 0, atr: 2, zones: [], tf: '1h', patternBreakout: null })).toBeNull();
  });
});

function setupString(n: number): string {
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(6);
}

describe('visual cross-check', () => {
  function analysisFor(candlesInput: Candle[]): ChartAnalysis {
    const indicators = computeIndicators(candlesInput);
    return {
      mint: 'mint',
      symbol: 'TEST',
      pairAddress: 'pair',
      priceUsd: candlesInput[candlesInput.length - 1]!.close,
      analyzedAt: '2026-01-01T00:00:00.000Z',
      dataQuality: [flatQuality()],
      indicators: [
        { name: 'EMA9', value: indicators.ema9[indicators.ema9.length - 1] ?? null, timeframe: '1h', at: 1 },
        { name: 'EMA20', value: indicators.ema20[indicators.ema20.length - 1] ?? null, timeframe: '1h', at: 1 },
        { name: 'EMA50', value: indicators.ema50[indicators.ema50.length - 1] ?? null, timeframe: '1h', at: 1 },
      ],
      candlestickPatterns: [],
      chartPatterns: [],
      structure: [],
      zones: [{ kind: 'support', low: 90, high: 92, touches: 2, strength: 50, timeframe: '1h', lastTouchAt: 1, invalidated: false, volumeRatio: 1 }],
      multiTimeframe: { agreement: 50, primaryBias: 'bullish', secondaryBias: 'bullish', conflict: false, views: [], notes: [] },
      volume: null,
      manipulation: { flags: [], verdict: 'clean', evidence: [], notes: [] },
      dimensions: [],
      score: 60,
      classification: 'BUY_CANDIDATE',
      setup: { entryLow: 99, entryHigh: 100, stopLoss: 95, targets: [105, 110], riskReward: 1.2, invalidation: [] },
      reasoning: [],
      invalidation: [],
      visual: null,
      caveats: [],
      version: 'chart-intel-v1',
    };
  }

  it('passes when the rendered chart matches the series', () => {
    const series = candles(new Array(80).fill(10).map((_, i) => 100 + Math.sin(i / 4) * 3), { volume: 100 });
    const analysis = analysisFor(series);
    const svg = renderChartSvg({
      candles: series,
      timeframe: '1h',
      indicators: computeIndicators(series),
      zones: analysis.zones,
      patterns: [],
      setup: analysis.setup,
      symbol: 'TEST',
    });
    const result = compareVisual(analysis, { svg, candles: series, timeframe: '1h' })!;
    expect(result.checked).toBe(true);
    expect(result.disagreements).toEqual([]);
  });

  it('reports a disagreement when the numbers and the picture differ', () => {
    const series = candles(new Array(80).fill(10).map((_, i) => 100 + i * 0.1), { volume: 100 });
    const analysis = analysisFor(series);
    analysis.indicators = analysis.indicators.map((i) => ({ ...i, value: (i.value ?? 0) * 1.5 }));
    const svg = renderChartSvg({
      candles: series,
      timeframe: '1h',
      indicators: computeIndicators(series),
      zones: analysis.zones,
      patterns: [],
      setup: analysis.setup,
      symbol: 'TEST',
    });
    const result = compareVisual(analysis, { svg, candles: series, timeframe: '1h' })!;
    expect(result.disagreements.some((d) => d.includes('EMA9'))).toBe(true);
  });
});

describe('scoring', () => {
  it('renormalises over available dimensions and reports null dimensions instead of scoring them as bearish', () => {
    const series = candles(new Array(120).fill(10).map((_, i) => 10 + i * 0.05), { volume: 100 });
    const indicators = computeIndicators(series);
    const mtf = analyzeMultiTimeframe(buildFrames({ '1h': series }));
    const { dimensions, score } = scoreChart({
      primaryTf: '1h',
      indicators,
      mtf,
      volume: volumeIntelligence(series, '1h'),
      candles: { hits: [], bullish: 0, bearish: 0, net: 0, averageBodyRatio: 1 },
      zones: [],
      manipulation: { flags: [], verdict: 'clean', evidence: [], notes: [] },
      dataQuality: [flatQuality()],
      price: series[series.length - 1]!.close,
      securityScore: null,
      liquidityScore: null,
    });
    expect(score).not.toBeNull();
    expect(dimensions.find((d) => d.name === 'tokenSecurity')!.score).toBeNull();
    // Correlated indicators are collapsed, not double counted: trend/momentum appear once each.
    const names = dimensions.map((d) => d.name);
    expect(names.filter((n) => n === 'trend')).toHaveLength(1);
    expect(names.filter((n) => n === 'momentum')).toHaveLength(1);
  });
});
