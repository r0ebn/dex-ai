/**
 * Capital limits. Every order — automatic or manual — is sized and admitted here, never by
 * the caller. The function is pure so the same rules can be unit-tested and re-checked
 * immediately before a fill.
 */

export const MIN_TRADE_USD = 5;

export interface CapitalSettings {
  reserve_capital_usd: number;
  max_position_usd: number;
  max_position_pct: number;
  max_open_positions: number;
  max_portfolio_exposure_pct: number;
  daily_loss_limit_usd: number;
  max_drawdown_pct: number;
}

export interface LedgerSnapshot {
  startingCapitalUsd: number;
  cashUsd: number;
  realizedPnlUsd: number;
  highWaterUsd: number;
}

export interface OpenPositionLite {
  id: number;
  tokenMint: string;
  costBasisUsd: number;
  marketValueUsd: number;
}

export interface CapitalInput {
  settings: CapitalSettings;
  ledger: LedgerSnapshot;
  positions: OpenPositionLite[];
  dailyRealizedPnlUsd: number;
  tokenMint: string;
  desiredUsd: number;
  liquidityUsd?: number | null;
}

export type BlockCode =
  | 'DUPLICATE_POSITION'
  | 'POSITION_SLOTS'
  | 'DAILY_LOSS_LIMIT'
  | 'DRAWDOWN_LIMIT'
  | 'RESERVE_PROTECTED'
  | 'EXPOSURE_LIMIT'
  | 'POSITION_CAP'
  | 'LIQUIDITY_CAP'
  | 'BELOW_MIN_TRADE';

export interface LimitCheck {
  code: string;
  passed: boolean;
  detail: string;
}

export interface LimitResult {
  allowed: boolean;
  sizeUsd: number;
  equityUsd: number;
  cashUsd: number;
  reservedUsd: number;
  availableUsd: number;
  investedUsd: number;
  marketValueUsd: number;
  exposurePct: number;
  drawdownPct: number;
  highWaterUsd: number;
  openPositions: number;
  perPositionCapUsd: number;
  dailyRealizedPnlUsd: number;
  blockedBy: BlockCode[];
  checks: LimitCheck[];
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const floor2 = (v: number): number => Math.floor(v * 100) / 100;

const num = (v: unknown, fallback: number): number => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : fallback;
};

export function toCapitalSettings(settings: Record<string, unknown>): CapitalSettings {
  return {
    reserve_capital_usd: num(settings.reserve_capital_usd, 0),
    max_position_usd: num(settings.max_position_usd, 0),
    max_position_pct: num(settings.max_position_pct, 0),
    max_open_positions: Math.floor(num(settings.max_open_positions, 1)),
    max_portfolio_exposure_pct: num(settings.max_portfolio_exposure_pct, 100),
    daily_loss_limit_usd: num(settings.daily_loss_limit_usd, 0),
    max_drawdown_pct: num(settings.max_drawdown_pct, 100),
  };
}

/**
 * Fixed order so the same state always yields the same first blocking reason:
 * protection limits (loss, drawdown) before capacity limits (slots, reserve, exposure).
 */
export function evaluateCapital(input: CapitalInput): LimitResult {
  const { settings, ledger, positions, dailyRealizedPnlUsd, tokenMint } = input;

  const marketValueUsd = round2(positions.reduce((s, p) => s + p.marketValueUsd, 0));
  const investedUsd = round2(positions.reduce((s, p) => s + p.costBasisUsd, 0));
  const equityUsd = round2(ledger.cashUsd + marketValueUsd);
  const highWaterUsd = round2(Math.max(ledger.highWaterUsd || 0, equityUsd));
  const drawdownPct = highWaterUsd > 0 ? round4(((highWaterUsd - equityUsd) / highWaterUsd) * 100) : 0;

  const availableUsd = round2(Math.max(0, ledger.cashUsd - settings.reserve_capital_usd));
  const exposureHeadroomUsd = round2(
    Math.max(0, (equityUsd * settings.max_portfolio_exposure_pct) / 100 - investedUsd),
  );
  const perPositionCapUsd = round2(
    Math.min(settings.max_position_usd, (equityUsd * settings.max_position_pct) / 100),
  );
  const liquidityCapUsd =
    input.liquidityUsd === undefined || input.liquidityUsd === null
      ? null
      : round2(Math.max(0, input.liquidityUsd * 0.005));

  const checks: LimitCheck[] = [];
  const blockedBy: BlockCode[] = [];

  const gate = (code: BlockCode, passed: boolean, detail: string) => {
    checks.push({ code, passed, detail });
    if (!passed) blockedBy.push(code);
    return passed;
  };

  gate(
    'DUPLICATE_POSITION',
    !positions.some((p) => p.tokenMint === tokenMint),
    positions.some((p) => p.tokenMint === tokenMint)
      ? 'an open position already exists for this token'
      : 'no open position for this token',
  );
  gate(
    'POSITION_SLOTS',
    positions.length < settings.max_open_positions,
    `${positions.length}/${settings.max_open_positions} open positions`,
  );
  // DEX AI 2.0: the trading breakers were removed by the owner (per-position
  // stop losses are the protection). Both figures stay on the record so a
  // decision still shows the day it was made in, but neither vetoes a trade.
  checks.push({
    code: 'DAILY_LOSS_LIMIT',
    passed: true,
    detail: `daily realized P&L $${dailyRealizedPnlUsd.toFixed(2)} (recorded only; trading breaker removed)`,
  });
  checks.push({
    code: 'DRAWDOWN_LIMIT',
    passed: true,
    detail: `drawdown ${drawdownPct.toFixed(2)}% from $${highWaterUsd.toFixed(2)} high-water mark (recorded only; trading breaker removed)`,
  });
  gate(
    'RESERVE_PROTECTED',
    availableUsd >= MIN_TRADE_USD,
    `$${availableUsd.toFixed(2)} above the $${settings.reserve_capital_usd.toFixed(2)} reserve`,
  );
  gate(
    'EXPOSURE_LIMIT',
    exposureHeadroomUsd >= MIN_TRADE_USD,
    `$${exposureHeadroomUsd.toFixed(2)} exposure headroom (${settings.max_portfolio_exposure_pct}% of $${equityUsd.toFixed(2)} equity, $${investedUsd.toFixed(2)} invested)`,
  );
  gate(
    'POSITION_CAP',
    perPositionCapUsd >= MIN_TRADE_USD,
    `per-position cap $${perPositionCapUsd.toFixed(2)} (min of $${settings.max_position_usd.toFixed(2)} and ${settings.max_position_pct}% of equity)`,
  );

  const hardFail = blockedBy.some((c) => c !== 'BELOW_MIN_TRADE');

  let sizeUsd = hardFail
    ? 0
    : floor2(
        Math.min(
          Math.max(0, input.desiredUsd),
          perPositionCapUsd,
          availableUsd,
          exposureHeadroomUsd,
          liquidityCapUsd ?? Number.POSITIVE_INFINITY,
        ),
      );

  if (!hardFail && liquidityCapUsd !== null && liquidityCapUsd < sizeUsd + 0.005) {
    blockedBy.push('LIQUIDITY_CAP');
    checks.push({
      code: 'LIQUIDITY_CAP',
      passed: liquidityCapUsd >= MIN_TRADE_USD,
      detail: `0.5% of $${(input.liquidityUsd ?? 0).toFixed(0)} pool liquidity caps this trade at $${liquidityCapUsd.toFixed(2)}`,
    });
  }

  if (sizeUsd < MIN_TRADE_USD) {
    sizeUsd = 0;
    blockedBy.push('BELOW_MIN_TRADE');
    checks.push({
      code: 'BELOW_MIN_TRADE',
      passed: false,
      detail: `allocatable size falls below the $${MIN_TRADE_USD} minimum trade`,
    });
  }

  const exposurePct = equityUsd > 0 ? round4((investedUsd / equityUsd) * 100) : 0;

  return {
    allowed: sizeUsd >= MIN_TRADE_USD,
    sizeUsd,
    equityUsd,
    cashUsd: round2(ledger.cashUsd),
    reservedUsd: settings.reserve_capital_usd,
    availableUsd,
    investedUsd,
    marketValueUsd,
    exposurePct,
    drawdownPct,
    highWaterUsd,
    openPositions: positions.length,
    perPositionCapUsd,
    dailyRealizedPnlUsd: round2(dailyRealizedPnlUsd),
    blockedBy,
    checks,
  };
}
