import type { NormalizedPair } from '../market-data/normalize.js';
import type { RiskAssessment } from '../risk-engine/risk.js';
import type { ScoreResult } from '../scanner/scoring.js';

export type DecisionAction = 'BUY' | 'SELL' | 'WAIT' | 'REJECT';
export type DecisionStatus = 'approved' | 'blocked' | 'noted';

export interface CapitalContext {
  equityUsd: number;
  cashUsd: number;
  reservedUsd: number;
  investedUsd: number;
  openPositions: number;
  openPositionMints: string[];
  dailyPnlUsd: number;
  paused: boolean;
  liveEnabled: boolean;
}

export interface DecisionSettings {
  min_liquidity_usd: number;
  max_position_usd: number;
  max_position_pct: number;
  max_open_positions: number;
  max_portfolio_exposure_pct: number;
  daily_loss_limit_usd: number;
  max_slippage_bps: number;
  max_price_impact_pct: number;
  swap_fee_bps: number;
  priority_fee_usd: number;
  buy_score_threshold: number;
  watch_score_threshold: number;
  min_net_edge_pct: number;
}

export interface DecisionInput {
  pair: NormalizedPair;
  score: ScoreResult;
  risk: RiskAssessment;
  capital: CapitalContext;
  settings: DecisionSettings;
}

export interface Decision {
  action: DecisionAction;
  status: DecisionStatus;
  strategyKey: string | null;
  confidence: number;
  proposedPositionUsd: number;
  netReturnEstimatePct: number | null;
  entry: Record<string, unknown>;
  exit: Record<string, unknown>;
  reasoning: string;
  checks: { step: string; passed: boolean; detail: string }[];
}

const round = (v: number, dp = 2) => Math.round(v * 10 ** dp) / 10 ** dp;

/**
 * Deterministic decision engine. Same inputs always give the same decision, and every
 * gate is recorded with its verdict so the reason for a WAIT or REJECT is auditable.
 *
 * Phase 1 note: decisions are advisory (signal-only). No order is placed.
 */
export function decide(input: DecisionInput): Decision {
  const { pair, score, risk, capital, settings } = input;
  const checks: Decision['checks'] = [];
  const gate = (step: string, passed: boolean, detail: string) => {
    checks.push({ step, passed, detail });
    return passed;
  };

  const liquidity = pair.liquidityUsd ?? 0;
  const feeRoundTripPct = (settings.swap_fee_bps / 100) * 2;
  const expectedSlippageBps = settings.max_slippage_bps * 0.4;
  const slippageRoundTripPct = (expectedSlippageBps / 100) * 2;
  const impactRoundTripPct = (risk.priceImpactPct ?? 0) * 2;

  // Heuristic expected gross move. Deliberately conservative and labelled as a heuristic.
  const h1 = pair.chgH1 ?? 0;
  const m5 = pair.chgM5 ?? 0;
  const captureRate = 0.5;
  const grossEdgePct = Math.max(0, Math.min(20, (h1 * 0.35 + m5 * 1.0) * captureRate));

  const strategyKey = selectStrategy(pair, score);

  // Position sizing: min of every cap, never one token beyond the reserve.
  const cashHeadroom = Math.max(0, capital.cashUsd - capital.reservedUsd);
  const exposureCap = (capital.equityUsd * settings.max_portfolio_exposure_pct) / 100 - capital.investedUsd;
  const baseSize = Math.min(settings.max_position_usd, (capital.equityUsd * settings.max_position_pct) / 100);
  const liquidityCap = liquidity * 0.005;
  const rawSize = Math.min(baseSize, liquidityCap, cashHeadroom, Math.max(0, exposureCap));
  const proposedPositionUsd = rawSize > 5 ? Math.floor(rawSize * 100) / 100 : 0;

  const priorityFeePct = proposedPositionUsd > 0 ? (settings.priority_fee_usd * 2 / proposedPositionUsd) * 100 : 0;
  const costPct = feeRoundTripPct + slippageRoundTripPct + impactRoundTripPct + priorityFeePct;
  const netReturnEstimatePct = grossEdgePct > 0 ? round(grossEdgePct - costPct) : null;

  // --- Mandatory gates, in the Part 9 / Part I hierarchy ---------------------
  const marketValid = gate(
    '1. Market data',
    pair.priceUsd !== null && liquidity > 0 && pair.volH24 !== null,
    pair.priceUsd !== null && liquidity > 0 ? `price $${fmtPrice(pair.priceUsd)} with $${Math.round(liquidity).toLocaleString('en-US')} liquidity` : 'price or liquidity missing',
  );
  const securityOk = gate(
    '2. Security',
    !risk.blocking,
    risk.blocking ? risk.reasons.filter((r) => r.level === 'CRITICAL').map((r) => r.message).join('; ') : `risk ${risk.level}`,
  );
  const liquidityOk = gate(
    '3. Liquidity',
    liquidity >= settings.min_liquidity_usd,
    `$${Math.round(liquidity).toLocaleString('en-US')} vs $${settings.min_liquidity_usd.toLocaleString('en-US')} minimum`,
  );
  const quantOk = gate('4. Quantitative score', score.band !== 'reject', `score ${score.total} (${score.band}), coverage ${(score.coverage * 100).toFixed(0)}%`);
  const strategyOk = gate('5. Strategy', strategyKey !== null, strategyKey ? `strategy "${strategyKey}" matched` : 'no strategy matched the market conditions');
  const edgeOk = gate(
    '6. Expected net edge',
    netReturnEstimatePct !== null && netReturnEstimatePct >= settings.min_net_edge_pct,
    netReturnEstimatePct === null
      ? 'no positive momentum signal to build an edge estimate on'
      : `gross ~${grossEdgePct.toFixed(2)}% − costs ${costPct.toFixed(2)}% = ${netReturnEstimatePct.toFixed(2)}% net (min ${settings.min_net_edge_pct}%)`,
  );
  const rrOk = gate(
    '7. Risk/reward',
    risk.level === 'LOW' || risk.level === 'MEDIUM',
    `risk ${risk.level} must be LOW or MEDIUM`,
  );
  // Unknown security data never counts as safe: a BUY needs near-complete data coverage.
  const coverageOk = gate(
    '7b. Data completeness',
    score.coverage >= 0.85,
    `${(score.coverage * 100).toFixed(0)}% of scoring weight has real data; a BUY needs 85%`,
  );
  const sizeOk = gate('8. Capital allocation', proposedPositionUsd > 0, proposedPositionUsd > 0 ? `$${proposedPositionUsd} proposed` : 'no capital available inside the reserve and exposure limits');
  const noDup = gate('9. Duplicate position', !capital.openPositionMints.includes(pair.tokenMint), capital.openPositionMints.includes(pair.tokenMint) ? 'already have an open position' : 'no open position for this mint');
  const notPaused = gate('10. System state', !capital.paused, capital.paused ? 'system is paused' : 'system running');
  const slotsOk = gate('11. Position slots', capital.openPositions < settings.max_open_positions, `${capital.openPositions}/${settings.max_open_positions} open`);
  // DEX AI 2.0: daily-loss/drawdown breakers removed by the owner; recorded, never a veto.
  const dailyOk = gate('12. Daily P&L (recorded)', true, `daily P&L $${capital.dailyPnlUsd.toFixed(2)}; per-position stop losses are the protection`);

  const mandatory = [marketValid, securityOk, liquidityOk, quantOk, strategyOk, rrOk, coverageOk, sizeOk, noDup, notPaused, slotsOk, dailyOk];
  const allMandatory = mandatory.every(Boolean);

  const exit = {
    takeProfitPct: 20,
    stopLossPct: 10,
    trailingStopPct: 8,
    maxHoldMinutes: 240,
    liquidityDropExitPct: 40,
    momentumReversalPct: -8,
    note: 'Measured against the entry fill; real fills can be worse than these levels.',
  };
  const entry = {
    priceUsd: pair.priceUsd,
    maxSlippageBps: settings.max_slippage_bps,
    maxPriceImpactPct: settings.max_price_impact_pct,
    requires: ['fresh quote within 15s', 'sell route verified', 'risk engine re-check at execution time'],
  };

  let action: DecisionAction;
  let status: DecisionStatus;

  if (!securityOk || score.band === 'reject' || !marketValid || !liquidityOk) {
    action = 'REJECT';
    status = 'blocked';
  } else if (allMandatory && edgeOk) {
    action = 'BUY';
    status = 'approved';
  } else {
    action = 'WAIT';
    status = 'noted';
  }

  const failed = checks.filter((c) => !c.passed);
  const confidenceBase = Math.min(1, Math.max(0, (score.total - 40) / 60));
  const confidence = round(
    action === 'BUY'
      ? Math.min(0.95, confidenceBase * score.coverage)
      : action === 'REJECT'
        ? Math.min(0.99, 0.5 + failed.length * 0.1)
        : Math.min(0.8, confidenceBase * score.coverage * 0.8),
    2,
  );

  const reasoning =
    action === 'BUY'
      ? `${pair.symbol ?? pair.tokenMint.slice(0, 6)} passes every gate: score ${score.total} (${score.band}) with ${(score.coverage * 100).toFixed(0)}% data coverage, risk ${risk.level}, estimated net edge ${netReturnEstimatePct?.toFixed(2)}% after fees, slippage and price impact. Proposed size $${proposedPositionUsd} respects reserve, position and exposure caps. Signal only in Phase 1 — no order is placed.`
      : action === 'REJECT'
        ? `Rejected: ${failed.map((f) => `${f.step} — ${f.detail}`).join(' | ')}. Capital is better kept in reserve.`
        : `Waiting: ${failed.length ? failed.map((f) => `${f.step} — ${f.detail}`).join(' | ') : 'conditions are close but not all mandatory gates pass'}.`;

  return {
    action,
    status,
    strategyKey,
    confidence,
    proposedPositionUsd: action === 'BUY' ? proposedPositionUsd : 0,
    netReturnEstimatePct,
    entry,
    exit,
    reasoning,
    checks,
  };
}

function selectStrategy(pair: NormalizedPair, score: ScoreResult): string | null {
  const ageMin = pair.pairAgeMinutes ?? Infinity;
  const volH24 = pair.volH24 ?? 0;
  const avgHourly = volH24 / 24;
  const volRatio = avgHourly > 0 ? (pair.volH1 ?? 0) / avgHourly : 0;
  const healthy = (score.components.find((c) => c.key === 'buySellPressure')?.score ?? 0) >= 50;

  if (ageMin < 360 && score.total >= 55) return 'new_token';
  if (volRatio >= 1.5 && (pair.chgH1 ?? 0) > 2 && healthy) return 'momentum';
  return null;
}

function fmtPrice(p: number): string {
  if (p >= 1) return p.toFixed(3);
  if (p >= 0.01) return p.toFixed(5);
  return p.toPrecision(4);
}
