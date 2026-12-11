import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { getSettings } from '../db/seed.js';
import { modelledImpactPct, modelledSlippageBps } from '../execution/paper.js';
import { audit } from '../lib/security.js';

/**
 * Backtesting replays only what this system actually collected: `market_snapshots` rows written
 * by the scanner. It cannot see order-book depth, holder changes or wallet identities, and its
 * verdict says so. Parameters are tuned on the train split, confirmed on validation and only
 * then measured once on the held-out test split.
 */

export interface StrategyParams {
  entryChgH1Pct: number;
  entryChgM5Pct: number;
  minLiquidityUsd: number;
  minVolH1Usd: number;
  buyPressureMin: number;
  takeProfitPct: number;
  stopLossPct: number;
  trailingStopPct: number;
  maxHoldMinutes: number;
  positionUsd: number;
}

export const PARAM_LIMITS: Record<keyof StrategyParams, { min: number; max: number }> = {
  entryChgH1Pct: { min: -50, max: 500 },
  entryChgM5Pct: { min: -50, max: 200 },
  minLiquidityUsd: { min: 0, max: 10_000_000 },
  minVolH1Usd: { min: 0, max: 100_000_000 },
  buyPressureMin: { min: 0, max: 1 },
  takeProfitPct: { min: 1, max: 1000 },
  stopLossPct: { min: 1, max: 100 },
  trailingStopPct: { min: 0, max: 100 },
  maxHoldMinutes: { min: 5, max: 10_080 },
  positionUsd: { min: 1, max: 100_000 },
};

const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

export function resolveParams(raw: Record<string, unknown> | null | undefined, settings: Record<string, unknown>): StrategyParams {
  const r = raw ?? {};
  const capital = num(settings.total_capital_usd, 1000);
  const defaults: StrategyParams = {
    entryChgH1Pct: 5,
    entryChgM5Pct: 1,
    minLiquidityUsd: num(settings.min_liquidity_usd, 25_000),
    minVolH1Usd: 5_000,
    buyPressureMin: 0.5,
    takeProfitPct: num(settings.take_profit_pct, 20),
    stopLossPct: num(settings.stop_loss_pct, 10),
    trailingStopPct: num(settings.trailing_stop_pct, 8),
    maxHoldMinutes: num(settings.max_position_age_minutes, 240),
    positionUsd: Math.min(num(settings.max_position_usd, 75), capital * 0.1),
  };
  const out = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof StrategyParams)[]) {
    const value = num(r[key], defaults[key]);
    const limit = PARAM_LIMITS[key];
    out[key] = Math.min(limit.max, Math.max(limit.min, value));
  }
  return out;
}

interface Row {
  mint: string;
  symbol: string | null;
  at: number;
  price: number;
  liquidity: number | null;
  chgM5: number | null;
  chgH1: number | null;
  volH1: number | null;
  buysH1: number | null;
  sellsH1: number | null;
}

const MAX_SNAPSHOT_ROWS = 80_000;

function loadRows(db: Db): Row[] {
  const raw = db
    .prepare(
      `SELECT s.token_mint, t.symbol, s.captured_at, s.price_usd, s.liquidity_usd, s.chg_m5_pct, s.chg_h1_pct,
              s.vol_h1_usd, s.buys_h1, s.sells_h1
       FROM market_snapshots s
       LEFT JOIN tokens t ON t.mint = s.token_mint
       WHERE s.price_usd IS NOT NULL AND s.price_usd > 0
       ORDER BY s.captured_at ASC, s.id ASC
       LIMIT ?`,
    )
    .all(MAX_SNAPSHOT_ROWS) as {
    token_mint: string;
    symbol: string | null;
    captured_at: string;
    price_usd: number;
    liquidity_usd: number | null;
    chg_m5_pct: number | null;
    chg_h1_pct: number | null;
    vol_h1_usd: number | null;
    buys_h1: number | null;
    sells_h1: number | null;
  }[];
  const rows: Row[] = [];
  for (const r of raw) {
    const at = Date.parse(r.captured_at);
    if (!Number.isFinite(at)) continue;
    rows.push({
      mint: r.token_mint,
      symbol: r.symbol,
      at,
      price: r.price_usd,
      liquidity: r.liquidity_usd,
      chgM5: r.chg_m5_pct,
      chgH1: r.chg_h1_pct,
      volH1: r.vol_h1_usd,
      buysH1: r.buys_h1,
      sellsH1: r.sells_h1,
    });
  }
  return rows;
}

interface OpenPosition {
  mint: string;
  symbol: string | null;
  qty: number;
  sizeUsd: number;
  entryFeeUsd: number;
  entryAt: number;
  entryPrice: number;
  entryLiquidity: number | null;
  highPrice: number;
  lastPrice: number;
}

export interface SimTrade {
  mint: string;
  symbol: string | null;
  entryAt: string;
  exitAt: string;
  entryPrice: number;
  exitPrice: number;
  sizeUsd: number;
  pnlUsd: number;
  pnlPct: number;
  holdMinutes: number;
  reason: string;
}

export interface SimMetrics {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlUsd: number;
  returnPct: number;
  profitFactor: number | null;
  expectancyUsd: number;
  maxDrawdownPct: number;
  avgHoldMinutes: number;
  feesUsd: number;
}

export interface SimResult {
  metrics: SimMetrics;
  trades: SimTrade[];
}

interface CostModel {
  feeBps: number;
  priorityFeeUsd: number;
  maxSlippageBps: number;
  maxOpen: number;
  maxPositionUsd: number;
  capital: number;
}

function costModel(settings: Record<string, unknown>): CostModel {
  return {
    feeBps: num(settings.swap_fee_bps, 25),
    priorityFeeUsd: num(settings.priority_fee_usd, 0.02),
    maxSlippageBps: num(settings.max_slippage_bps, 100),
    maxOpen: Math.max(1, Math.floor(num(settings.max_open_positions, 4))),
    maxPositionUsd: num(settings.max_position_usd, 75),
    capital: num(settings.total_capital_usd, 1000),
  };
}

const round = (n: number, d = 2): number => Math.round(n * 10 ** d) / 10 ** d;

function entryAllowed(row: Row, p: StrategyParams): boolean {
  if (row.price <= 0) return false;
  if (row.chgH1 === null || row.chgH1 < p.entryChgH1Pct) return false;
  if (row.chgM5 !== null && row.chgM5 < p.entryChgM5Pct) return false;
  if (row.liquidity === null || row.liquidity < p.minLiquidityUsd) return false;
  if (row.volH1 !== null && row.volH1 < p.minVolH1Usd) return false;
  if (row.buysH1 !== null && row.sellsH1 !== null) {
    const pressure = (row.buysH1 + 1) / (row.buysH1 + row.sellsH1 + 2);
    if (pressure < p.buyPressureMin) return false;
  }
  return true;
}

function simulate(rows: Row[], p: StrategyParams, costs: CostModel): SimResult {
  let cash = costs.capital;
  const positions = new Map<string, OpenPosition>();
  const trades: SimTrade[] = [];
  let feesUsd = 0;
  let peak = costs.capital;
  let maxDrawdownPct = 0;

  const close = (pos: OpenPosition, price: number, at: number, reason: string): void => {
    const liquidity = pos.entryLiquidity;
    const notional = pos.qty * price;
    const impactPct = modelledImpactPct(notional, liquidity);
    const slippageBps = modelledSlippageBps(impactPct + 0.05, costs.maxSlippageBps);
    const fill = price * (1 - (slippageBps + costs.feeBps) / 10_000 - impactPct / 100);
    const proceeds = pos.qty * fill;
    const feeUsd = (proceeds * costs.feeBps) / 10_000 + costs.priorityFeeUsd;
    cash += proceeds - feeUsd;
    feesUsd += feeUsd;
    const pnlUsd = proceeds - feeUsd - pos.sizeUsd - pos.entryFeeUsd;
    const cost = pos.sizeUsd + pos.entryFeeUsd;
    trades.push({
      mint: pos.mint,
      symbol: pos.symbol,
      entryAt: new Date(pos.entryAt).toISOString(),
      exitAt: new Date(at).toISOString(),
      entryPrice: round(pos.entryPrice, 8),
      exitPrice: round(fill, 8),
      sizeUsd: round(pos.sizeUsd, 2),
      pnlUsd: round(pnlUsd, 4),
      pnlPct: cost > 0 ? round((pnlUsd / cost) * 100, 2) : 0,
      holdMinutes: Math.max(0, Math.round((at - pos.entryAt) / 60_000)),
      reason,
    });
    positions.delete(pos.mint);
  };

  for (const row of rows) {
    const pos = positions.get(row.mint);
    if (pos) {
      pos.lastPrice = row.price;
      if (row.price > pos.highPrice) pos.highPrice = row.price;
      const ageMin = (row.at - pos.entryAt) / 60_000;
      const changePct = ((row.price - pos.entryPrice) / pos.entryPrice) * 100;
      if (changePct >= p.takeProfitPct) close(pos, row.price, row.at, 'take_profit');
      else if (changePct <= -p.stopLossPct) close(pos, row.price, row.at, 'stop_loss');
      else if (p.trailingStopPct > 0 && pos.highPrice > pos.entryPrice && row.price <= pos.highPrice * (1 - p.trailingStopPct / 100))
        close(pos, row.price, row.at, 'trailing_stop');
      else if (ageMin >= p.maxHoldMinutes) close(pos, row.price, row.at, 'max_hold');
    } else if (positions.size < costs.maxOpen && entryAllowed(row, p)) {
      const sizeUsd = Math.min(p.positionUsd, costs.maxPositionUsd, cash);
      if (sizeUsd >= 1) {
        const impactPct = modelledImpactPct(sizeUsd, row.liquidity);
        const slippageBps = modelledSlippageBps(impactPct, costs.maxSlippageBps);
        const fill = row.price * (1 + (slippageBps + costs.feeBps) / 10_000 + impactPct / 100);
        const feeUsd = (sizeUsd * costs.feeBps) / 10_000 + costs.priorityFeeUsd;
        if (cash >= sizeUsd + feeUsd) {
          cash -= sizeUsd + feeUsd;
          feesUsd += feeUsd;
          positions.set(row.mint, {
            mint: row.mint,
            symbol: row.symbol,
            qty: sizeUsd / fill,
            sizeUsd,
            entryFeeUsd: feeUsd,
            entryAt: row.at,
            entryPrice: fill,
            entryLiquidity: row.liquidity,
            highPrice: fill,
            lastPrice: fill,
          });
        }
      }
    }

    let value = cash;
    for (const open of positions.values()) value += open.qty * open.lastPrice;
    if (value > peak) peak = value;
    const dd = peak > 0 ? ((peak - value) / peak) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  const last = rows[rows.length - 1];
  if (last) {
    for (const pos of [...positions.values()]) close(pos, pos.lastPrice, last.at, 'end_of_data');
  }

  const wins = trades.filter((t) => t.pnlUsd > 0).length;
  const losses = trades.filter((t) => t.pnlUsd < 0).length;
  const grossWin = trades.filter((t) => t.pnlUsd > 0).reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0));
  const netPnlUsd = round(trades.reduce((s, t) => s + t.pnlUsd, 0), 2);
  const avgHold = trades.length ? trades.reduce((s, t) => s + t.holdMinutes, 0) / trades.length : 0;
  return {
    metrics: {
      trades: trades.length,
      wins,
      losses,
      winRatePct: trades.length ? round((wins / trades.length) * 100, 1) : 0,
      netPnlUsd,
      returnPct: costs.capital > 0 ? round((netPnlUsd / costs.capital) * 100, 2) : 0,
      profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? null : 0,
      expectancyUsd: trades.length ? round(netPnlUsd / trades.length, 2) : 0,
      maxDrawdownPct: round(maxDrawdownPct, 2),
      avgHoldMinutes: Math.round(avgHold),
      feesUsd: round(feesUsd, 2),
    },
    trades,
  };
}

export interface Split {
  name: 'train' | 'validation' | 'test';
  from: string;
  to: string;
  snapshots: number;
  tokens: number;
  metrics: SimMetrics;
}

export interface Coverage {
  snapshots: number;
  tokens: number;
  firstAt: string | null;
  lastAt: string | null;
  spanDays: number;
  perSplit: { train: number; validation: number; test: number };
  warnings: string[];
}

export type Verdict = 'insufficient_sample' | 'no_edge' | 'candidate';

export interface BacktestReport {
  id: number;
  createdAt: string;
  strategyKey: string;
  strategyVersion: number;
  params: StrategyParams;
  split: { trainEnd: string; validationEnd: string };
  train: Split;
  validation: Split;
  test: Split;
  coverage: Coverage;
  tuning: { params: Partial<StrategyParams>; netPnlUsd: number; trades: number }[] | null;
  verdict: Verdict;
  headline: string;
  disclaimer: string;
  durationMs: number;
  actor: string;
}

const DISCLAIMER =
  'Backtest on collected scanner snapshots only. It excludes order-book depth, holder and wallet data, and live slippage. Split boundaries are chronological: parameters are tuned on train, checked on validation, and the test metrics are reported once without further tuning.';

function splitRows(rows: Row[]): { train: Row[]; validation: Row[]; test: Row[]; trainEnd: number; validationEnd: number } {
  if (rows.length === 0) return { train: [], validation: [], test: [], trainEnd: 0, validationEnd: 0 };
  const start = rows[0]!.at;
  const end = rows[rows.length - 1]!.at;
  const span = end - start;
  let trainEnd: number;
  let validationEnd: number;
  if (span <= 0) {
    trainEnd = start;
    validationEnd = start;
  } else {
    trainEnd = start + span * 0.6;
    validationEnd = start + span * 0.8;
  }
  const useIndex = span <= 0;
  const n = rows.length;
  return {
    train: rows.filter((r, i) => (useIndex ? i < Math.floor(n * 0.6) : r.at < trainEnd)),
    validation: rows.filter((r, i) =>
      useIndex ? i >= Math.floor(n * 0.6) && i < Math.floor(n * 0.8) : r.at >= trainEnd && r.at < validationEnd,
    ),
    test: rows.filter((r, i) => (useIndex ? i >= Math.floor(n * 0.8) : r.at >= validationEnd)),
    trainEnd,
    validationEnd,
  };
}

function splitMeta(name: Split['name'], rows: Row[], from: number, to: number, metrics: SimMetrics): Split {
  return {
    name,
    from: rows.length ? new Date(from).toISOString() : new Date(0).toISOString(),
    to: rows.length ? new Date(to).toISOString() : new Date(0).toISOString(),
    snapshots: rows.length,
    tokens: new Set(rows.map((r) => r.mint)).size,
    metrics,
  };
}

function buildTuningGrid(base: StrategyParams): StrategyParams[] {
  const grid: StrategyParams[] = [];
  for (const entry of [base.entryChgH1Pct - 2, base.entryChgH1Pct, base.entryChgH1Pct + 3]) {
    for (const tp of [Math.max(5, base.takeProfitPct - 10), base.takeProfitPct, base.takeProfitPct + 15]) {
      grid.push({
        ...base,
        entryChgH1Pct: Math.max(PARAM_LIMITS.entryChgH1Pct.min, entry),
        takeProfitPct: Math.min(PARAM_LIMITS.takeProfitPct.max, tp),
      });
    }
  }
  return grid.slice(0, 9);
}

function verdictFor(coverage: Coverage, test: SimMetrics): { verdict: Verdict; headline: string } {
  if (test.trades < 30) {
    return {
      verdict: 'insufficient_sample',
      headline: `Insufficient out-of-sample evidence: ${test.trades} test trades (need 30). No edge can be claimed.`,
    };
  }
  if (coverage.spanDays < 7 || coverage.tokens < 5) {
    return {
      verdict: 'insufficient_sample',
      headline: `Insufficient data coverage: ${coverage.spanDays.toFixed(1)} days and ${coverage.tokens} tokens (need 7 days and 5 tokens).`,
    };
  }
  if (test.netPnlUsd <= 0) {
    return { verdict: 'no_edge', headline: `No edge out of sample: ${test.netPnlUsd.toFixed(2)} USD over ${test.trades} test trades.` };
  }
  return {
    verdict: 'candidate',
    headline: `Candidate only: +${test.netPnlUsd.toFixed(2)} USD over ${test.trades} held-out trades. Not a profitability guarantee.`,
  };
}

export function runBacktest({
  db,
  logger,
  strategyKey,
  overrides,
  tune = true,
  actor = 'dashboard',
}: {
  db: Db;
  logger: Logger;
  strategyKey: string;
  overrides?: Record<string, unknown>;
  tune?: boolean;
  actor?: string;
}): BacktestReport {
  const started = Date.now();
  const strategy = db.prepare('SELECT key, version, params_json FROM strategies WHERE key = ?').get(strategyKey) as
    | { key: string; version: number; params_json: string }
    | undefined;
  if (!strategy) {
    const err = new Error(`Unknown strategy: ${strategyKey}`) as Error & { statusCode?: number; code?: string };
    err.statusCode = 404;
    err.code = 'unknown_strategy';
    throw err;
  }
  const settings = getSettings(db);
  const stored = (() => {
    try {
      return JSON.parse(strategy.params_json) as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  const baseParams = resolveParams({ ...stored, ...(overrides ?? {}) }, settings);
  const costs = costModel(settings);
  const rows = loadRows(db);
  if (rows.length === 0) {
    const err = new Error('No market snapshots collected yet; run the scanner first.') as Error & {
      statusCode?: number;
      code?: string;
    };
    err.statusCode = 409;
    err.code = 'no_data';
    throw err;
  }

  const parts = splitRows(rows);
  let params = baseParams;
  let tuning: BacktestReport['tuning'] = null;

  if (tune) {
    const grid = buildTuningGrid(baseParams);
    tuning = grid.map((candidate) => {
      const sim = simulate(parts.train, candidate, costs);
      return { params: { entryChgH1Pct: candidate.entryChgH1Pct, takeProfitPct: candidate.takeProfitPct }, netPnlUsd: sim.metrics.netPnlUsd, trades: sim.metrics.trades };
    });
    const eligible = tuning.filter((t) => t.trades >= 3);
    const pool = eligible.length ? eligible : tuning;
    const best = pool.reduce((a, b) => (b.netPnlUsd > a.netPnlUsd ? b : a), pool[0]!);
    params = {
      ...baseParams,
      entryChgH1Pct: num(best.params.entryChgH1Pct, baseParams.entryChgH1Pct),
      takeProfitPct: num(best.params.takeProfitPct, baseParams.takeProfitPct),
    };
  }

  const trainSim = simulate(parts.train, params, costs);
  const validationSim = simulate(parts.validation, params, costs);
  const testSim = simulate(parts.test, params, costs);

  const firstRow = rows[0]!;
  const lastRow = rows[rows.length - 1]!;
  const spanMs = rows.length > 1 ? lastRow.at - firstRow.at : 0;
  const distinctTokens = new Set(rows.map((r) => r.mint)).size;
  const warnings: string[] = [];
  if (spanMs < 7 * 24 * 3600_000) warnings.push('Less than 7 days of snapshots collected.');
  if (distinctTokens < 5) warnings.push('Fewer than 5 tokens in the dataset.');
  if (rows.length >= MAX_SNAPSHOT_ROWS) warnings.push(`Row cap reached (${MAX_SNAPSHOT_ROWS}); older snapshots were not replayed.`);
  if (parts.test.length === 0) warnings.push('Test split is empty.');

  const coverage: Coverage = {
    snapshots: rows.length,
    tokens: distinctTokens,
    firstAt: new Date(firstRow.at).toISOString(),
    lastAt: new Date(lastRow.at).toISOString(),
    spanDays: round(spanMs / (24 * 3600_000), 2),
    perSplit: { train: parts.train.length, validation: parts.validation.length, test: parts.test.length },
    warnings,
  };

  const train = splitMeta('train', parts.train, firstRow.at, parts.trainEnd || firstRow.at, trainSim.metrics);
  const validation = splitMeta('validation', parts.validation, parts.trainEnd, parts.validationEnd, validationSim.metrics);
  const test = splitMeta('test', parts.test, parts.validationEnd, lastRow.at, testSim.metrics);
  const { verdict, headline } = verdictFor(coverage, testSim.metrics);

  const createdAt = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO backtest_runs (created_at, strategy_key, strategy_version, params_json, split_json, train_json,
       validation_json, test_json, data_json, tuning_json, verdict, headline, duration_ms, actor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const info = insert.run(
    createdAt,
    strategyKey,
    strategy.version,
    JSON.stringify(params),
    JSON.stringify({ trainEnd: new Date(parts.trainEnd).toISOString(), validationEnd: new Date(parts.validationEnd).toISOString(), fractions: [0.6, 0.2, 0.2] }),
    JSON.stringify(train),
    JSON.stringify(validation),
    JSON.stringify(test),
    JSON.stringify(coverage),
    tuning ? JSON.stringify(tuning) : null,
    verdict,
    headline,
    Date.now() - started,
    actor,
  );

  db.prepare(
    `INSERT INTO strategy_performance (strategy_key, as_of, trades, wins, losses, net_pnl_usd, profit_factor,
       expectancy_usd, max_drawdown_pct, metrics_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    strategyKey,
    createdAt,
    testSim.metrics.trades,
    testSim.metrics.wins,
    testSim.metrics.losses,
    testSim.metrics.netPnlUsd,
    testSim.metrics.profitFactor,
    testSim.metrics.expectancyUsd,
    testSim.metrics.maxDrawdownPct,
    JSON.stringify({ verdict, params, coverage }),
  );

  audit(db, `Backtest run for ${strategyKey}`, { verdict, trades: testSim.metrics.trades, actor });
  logger.info('backtest', `Backtest ${strategyKey}: ${verdict}`, { testTrades: testSim.metrics.trades, durationMs: Date.now() - started });

  const report: BacktestReport = {
    id: Number(info.lastInsertRowid),
    createdAt,
    strategyKey,
    strategyVersion: strategy.version,
    params,
    split: { trainEnd: new Date(parts.trainEnd).toISOString(), validationEnd: new Date(parts.validationEnd).toISOString() },
    train,
    validation,
    test,
    coverage,
    tuning,
    verdict,
    headline,
    disclaimer: DISCLAIMER,
    durationMs: Date.now() - started,
    actor,
  };
  return report;
}

export function listBacktestRuns(db: Db, limit = 20): BacktestReport[] {
  const rows = db.prepare('SELECT * FROM backtest_runs ORDER BY id DESC LIMIT ?').all(limit) as RunRow[];
  return rows.map(mapRun);
}

export function getBacktestRun(db: Db, id: number): BacktestReport | null {
  const row = db.prepare('SELECT * FROM backtest_runs WHERE id = ?').get(id) as RunRow | undefined;
  return row ? mapRun(row) : null;
}

interface RunRow {
  id: number;
  created_at: string;
  strategy_key: string;
  strategy_version: number;
  params_json: string;
  split_json: string;
  train_json: string;
  validation_json: string;
  test_json: string;
  data_json: string;
  tuning_json: string | null;
  verdict: string;
  headline: string;
  duration_ms: number | null;
  actor: string;
}

function mapRun(row: RunRow): BacktestReport {
  const parse = <T>(raw: string): T => JSON.parse(raw) as T;
  const split = parse<{ trainEnd: string; validationEnd: string }>(row.split_json);
  return {
    id: row.id,
    createdAt: row.created_at,
    strategyKey: row.strategy_key,
    strategyVersion: row.strategy_version,
    params: parse<StrategyParams>(row.params_json),
    split,
    train: parse<Split>(row.train_json),
    validation: parse<Split>(row.validation_json),
    test: parse<Split>(row.test_json),
    coverage: parse<Coverage>(row.data_json),
    tuning: row.tuning_json ? parse<NonNullable<BacktestReport['tuning']>>(row.tuning_json) : null,
    verdict: row.verdict as Verdict,
    headline: row.headline,
    disclaimer: DISCLAIMER,
    durationMs: row.duration_ms ?? 0,
    actor: row.actor,
  };
}
