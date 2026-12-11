/**
 * Chart Intelligence Engine — shared types.
 *
 * Every value that reaches a signal carries the timeframe and timestamp it was computed at, so a
 * downstream consumer can never mistake a 1m reading for a 4h one. Candle timestamps are epoch
 * seconds at the bucket open, always UTC.
 */

export const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export interface Candle {
  /** Bucket open, epoch seconds, UTC. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Quote volume in USD. */
  volume: number;
}

export interface TimeframeMeta {
  tf: Timeframe;
  seconds: number;
  /** GeckoTerminal `path` segment for the OHLCV request. */
  unit: 'minute' | 'hour' | 'day';
  aggregate: number;
}

export interface CandleSeries {
  timeframe: Timeframe;
  /** Oldest first. Only completed candles are ever passed to indicators. */
  candles: Candle[];
  provider: string;
  fetchedAt: string;
}

export interface DataQuality {
  timeframe: Timeframe;
  count: number;
  expected: number;
  missing: number[];
  duplicates: number;
  outliers: number[];
  staleSeconds: number | null;
  /** True when the most recent candle close is older than one full bar + the staleness allowance. */
  stale: boolean;
  /** 0..1 share of expected buckets actually present. */
  completeness: number;
  usable: boolean;
  notes: string[];
  /**
   * Where the candles came from: the provider name for a live fetch, `name:stored` when the fetch
   * failed and stored candles were used instead. Absent on analyses written before this field.
   */
  source?: string;
}

export type Bias = 'bullish' | 'bearish' | 'neutral';

export interface IndicatorReading {
  name: string;
  value: number | null;
  timeframe: Timeframe;
  at: number | null;
  /** Optional secondary series, e.g. MACD signal or the upper band. */
  extra?: Record<string, number | null>;
  insufficient?: boolean;
}

export interface PatternHit {
  name: string;
  bias: Bias;
  timeframe: Timeframe;
  detectedAt: number;
  confidence: number;
  /** Price level that confirms the structure. */
  confirmation: string;
  invalidation: string;
  /** Candles covered by the formation, when applicable. */
  bars?: number;
  /** Developing patterns are not tradeable inputs; confirmed ones are. */
  state: 'confirmed' | 'developing';
}

export interface Zone {
  kind: 'support' | 'resistance' | 'supply' | 'demand';
  low: number;
  high: number;
  touches: number;
  strength: number;
  timeframe: Timeframe;
  lastTouchAt: number;
  invalidated: boolean;
  volumeRatio: number | null;
}

export interface SwingPoint {
  time: number;
  price: number;
  kind: 'high' | 'low';
}

export interface StructureState {
  timeframe: Timeframe;
  trend: 'uptrend' | 'downtrend' | 'range';
  sequence: string[];
  swings: SwingPoint[];
  bos: { bias: Bias; time: number; level: number } | null;
  choch: { bias: Bias; time: number; level: number } | null;
  trendStrength: number;
  liquiditySweep: { time: number; level: number; bias: Bias } | null;
}

export interface TimeframeView {
  timeframe: Timeframe;
  trend: 'uptrend' | 'downtrend' | 'range';
  bias: Bias;
  structure: StructureState | null;
  rsi: number | null;
  macdHistogram: number | null;
  emaAlignment: 'bullish' | 'bearish' | 'mixed';
  volumeConfirmation: boolean;
  notes: string[];
}

export interface MultiTimeframeReport {
  agreement: number;
  primaryBias: Bias;
  secondaryBias: Bias;
  conflict: boolean;
  views: TimeframeView[];
  notes: string[];
}

export interface VolumeIntelligence {
  relativeVolume: number | null;
  spike: boolean;
  contraction: boolean;
  obvDirection: 'rising' | 'falling' | 'flat';
  vwap: number | null;
  priceVsVwapPct: number | null;
  divergence: 'bullish' | 'bearish' | null;
  breakoutVolumeConfirmed: boolean | null;
  notes: string[];
}

export interface ManipulationCheck {
  flags: string[];
  verdict: 'clean' | 'warning' | 'inconclusive';
  evidence: string[];
  notes: string[];
}

export type SignalClassification = 'STRONG_BUY_CANDIDATE' | 'BUY_CANDIDATE' | 'WATCH' | 'CONFLICT' | 'REJECT';

export interface ScoreDimension {
  name: string;
  /** 0..100, or null when the inputs were insufficient. */
  score: number | null;
  weight: number;
  detail: string;
}

export interface ChartSetup {
  entryLow: number;
  entryHigh: number;
  stopLoss: number;
  targets: number[];
  riskReward: number;
  invalidation: string[];
}

export interface ChartAnalysis {
  mint: string;
  symbol: string | null;
  pairAddress: string;
  priceUsd: number;
  analyzedAt: string;
  dataQuality: DataQuality[];
  indicators: IndicatorReading[];
  candlestickPatterns: PatternHit[];
  chartPatterns: PatternHit[];
  structure: StructureState[];
  zones: Zone[];
  multiTimeframe: MultiTimeframeReport;
  volume: VolumeIntelligence | null;
  manipulation: ManipulationCheck;
  dimensions: ScoreDimension[];
  score: number | null;
  classification: SignalClassification;
  setup: ChartSetup | null;
  reasoning: string[];
  invalidation: string[];
  /** Populated when visual and quantitative readings disagree. */
  visual: VisualComparison | null;
  /** The engine's caveats — never a promise of profit. */
  caveats: string[];
  version: string;
  /** Freshness of the candles behind this analysis. Absent on analyses written before it existed. */
  marketData?: MarketDataState;
}

export interface MarketDataState {
  /** True only when every timeframe came from a live provider fetch, fresh at analysis time. */
  live: boolean;
  /** Per timeframe: provider name, or `name:stored` when stored candles stood in for a failed fetch. */
  sources: { timeframe: Timeframe; source: string; stale: boolean }[];
  staleTimeframes: Timeframe[];
  storedTimeframes: Timeframe[];
  /** Age in seconds of the newest completed candle of the primary timeframe. */
  primaryAgeSeconds: number | null;
  newestCandleAt: string | null;
  /** One line a human can read, e.g. "live (geckoterminal), newest 1h candle 42s old". */
  summary: string;
}

export interface VisualComparison {
  checked: boolean;
  disagreements: string[];
  notes: string[];
}

export const ENGINE_VERSION = 'chart-intel-v1';
