// Paper portfolio surface added in Phase 2.
// Kept in its own module so the Phase 1 client does not grow a 500-line file.

export interface StateSummary {
  equityUsd: number;
  cashUsd: number;
  investedUsd: number;
  marketValueUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  highWaterUsd: number;
  drawdownPct: number;
  startingCapitalUsd: number;
  feesPaidUsd: number;
  openPositions: number;
}

export interface LimitsView {
  reserveCapitalUsd: number;
  maxPositionUsd: number;
  maxPositionPct: number;
  maxOpenPositions: number;
  maxPortfolioExposurePct: number;
  dailyLossLimitUsd: number;
  maxDrawdownPct: number;
  dailyRealizedPnlUsd: number;
  exposurePct: number;
  drawdownPct: number;
  openPositions: number;
  availableUsd: number;
}

export interface TradingView {
  systemPaused: boolean;
  tradingMode: string;
  liveTradingEnabled: boolean;
  takeProfitPct: number;
  stopLossPct: number;
  trailingStopPct: number;
  maxPositionAgeMinutes: number;
  maxSlippageBps: number;
  swapFeeBps: number;
}

export interface PortfolioPayload {
  mode: 'paper';
  state: StateSummary;
  portfolio: {
    startingCapitalUsd: number;
    cashUsd: number;
    realizedPnlUsd: number;
    feesPaidUsd: number;
    updatedAt: string;
  };
  limits: LimitsView;
  trading: TradingView;
  disclaimer: string;
}

export interface PositionItem {
  id: number;
  mint: string;
  symbol: string | null;
  pairAddress: string;
  state: string;
  strategyKey: string | null;
  openedAt: string;
  closedAt: string | null;
  entryPrice: number;
  lastPrice: number;
  entryAmountUsd: number;
  tokenAmount: number;
  qtyRemaining: number;
  costBasisUsd: number;
  marketValueUsd: number;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  realizedPnlUsd: number;
  feesUsd: number;
  takeProfitPct: number;
  stopLossPct: number;
  trailingStopPct: number;
  takeProfitPrice: number;
  stopPrice: number;
  highWaterPrice: number;
  lastCheckedAt: string | null;
  exitReason: string | null;
  exitReasonLabel: string | null;
  ageMinutes: number;
  liquidityUsd: number | null;
  entryLiquidityUsd: number | null;
  quoteSource: string | null;
  decisionId: number | null;
  lane?: string | null;
  imageUrl?: string | null;
  pairUrl?: string | null;
}

export interface TradeItem {
  id: number;
  orderId: number | null;
  positionId: number | null;
  mint: string;
  symbol: string | null;
  side: string;
  executedAt: string;
  price: number;
  amountUsd: number;
  tokenAmount: number;
  grossPnlUsd: number | null;
  netPnlUsd: number | null;
  feesUsd: number;
  strategyKey: string | null;
  slippageBps: number | null;
  priceImpactPct: number | null;
}

export interface DailyPerformanceRow {
  tradingDay: string;
  startingEquity: number;
  endingEquity: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  trades: number;
  wins: number;
  losses: number;
  feesUsd: number;
}

export interface PerformancePayload {
  state: StateSummary;
  summary: {
    trades: number;
    wins: number;
    losses: number;
    winRatePct: number | null;
    avgWinUsd: number | null;
    avgLossUsd: number | null;
    profitFactor: number | null;
    bestTradeUsd: number | null;
    worstTradeUsd: number | null;
    netPnlUsd: number;
    feesUsd: number;
    maxDrawdownPct: number;
    expectancyUsd: number | null;
  };
  activity: {
    decisions: { buy: number; wait: number; reject: number };
    orders: { filled: number; blocked: number; rejected: number };
    fills: { buy: number; sell: number };
    entrySlippageBps: number | null;
    exitSlippageBps: number | null;
    avgFeeUsd: number | null;
  };
  open: { positions: number; costBasisUsd: number; marketValueUsd: number; unrealizedPnlUsd: number };
  days: DailyPerformanceRow[];
  curve: { t: string; equity: number; realized: number; unrealized: number; drawdownPct: number }[];
}
