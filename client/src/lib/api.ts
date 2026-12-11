import type {
  DailyPerformanceRow,
  LimitsView,
  PerformancePayload,
  PortfolioPayload,
  PositionItem,
  StateSummary,
  TradeItem,
} from './portfolio';

export type {
  DailyPerformanceRow,
  LimitsView,
  PerformancePayload,
  PortfolioPayload,
  PositionItem,
  StateSummary,
  TradeItem,
};

export interface SessionStrategyRef {
  key: string;
  name: string;
  version: number;
}

export interface PaperSession {
  id: string;
  status: 'running' | 'stopped';
  startedAt: string;
  stoppedAt: string | null;
  startingEquityUsd: number;
  finalEquityUsd: number | null;
  realizedPnlUsd: number | null;
  feesUsd: number | null;
  openPositions: number;
  scanIntervalSeconds: number | null;
  /** null = started before strategy selection existed. */
  strategies: SessionStrategyRef[] | null;
  note: string | null;
}

export interface StrategyAttributionRow {
  key: string;
  name: string;
  version: number;
  openPositions: number;
  openCostUsd: number;
  marketValueUsd: number;
  unrealizedPnlUsd: number;
  realizedPnlUsd: number;
  buyFills: number;
  sellFills: number;
}

export interface StrategyAllocation {
  policy: 'equal-share';
  deployableUsd: number;
  perStrategyUsd: number;
  totalUsd: number;
  reserveUsd: number;
  budgets: { key: string; budgetUsd: number }[];
}

export interface PaperStrategyOption {
  key: string;
  name: string;
  version: number;
  paperCompatibility: 'compatible' | 'requires_implementation';
  compatibilityNote: string;
  summary: string;
  logic: string;
  requiredData: string[];
  riskProfile: string;
  registryEnabled: boolean;
  selectable: boolean;
}

export interface PaperStrategyCatalog {
  items: PaperStrategyOption[];
  defaults: string[];
  allocationPreview: StrategyAllocation;
  startingEquityUsd: number;
  scanIntervalSeconds: number;
  risk: {
    max_position_usd: number;
    max_open_positions: number;
    reserve_capital_usd: number;
    max_slippage_bps: number;
    daily_loss_limit_usd: number;
  };
  liveTradingEnabled: boolean;
  simulatedOnly: boolean;
}

export interface PaperState {
  status: 'running' | 'stopped';
  session: { id: string; startedAt: string; startingEquityUsd: number } | null;
  startingEquityUsd: number;
  ledger: {
    startingCapitalUsd: number;
    cashUsd: number;
    realizedPnlUsd: number;
    feesPaidUsd: number;
    openPositions: number;
    openCostUsd: number;
  };
  strategies: {
    config: SessionStrategyRef[] | null;
    selectionRecorded: boolean;
    allocation: StrategyAllocation | null;
    attribution: StrategyAttributionRow[];
  };
  sessions: PaperSession[];
}

export interface ScannerSchedule {
  scanIntervalSeconds: number;
  supported: number[];
  default: number;
  nextScanAt: string | null;
}

export interface Status {
  mode: string;
  liveTradingEnabled: boolean;
  paused: boolean;
  agentStatus: string;
  scanner: string;
  execution: string;
  lastScanAt: string | null;
  scanAgeSeconds: number | null;
  scanIntervalSeconds: number;
  job: Record<string, unknown> | null;
  uptimeSeconds: number;
  version: string;
  phase: number;
  rpcCooldowns: Record<string, number>;
  dataCoverage: number | null;
  notes: string[];
}

export interface Portfolio {
  mode: string;
  startingCapitalUsd: number;
  cashUsd: number;
  reservedUsd: number;
  availableUsd: number;
  investedUsd: number;
  equityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalPnlUsd: number;
  totalPnlPct: number;
  feesPaidUsd: number;
  openPositions: number;
  highWaterUsd: number;
  updatedAt: string | null;
  disclaimer: string;
}

export interface OverviewBest {
  mint: string;
  symbol: string | null;
  imageUrl: string | null;
  score: number;
  band: string;
  riskLevel: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  vol24: number | null;
  chgH1: number | null;
  action: string | null;
  scoredAt: string | null;
}

export interface Breaker {
  key: string;
  state: string;
  reason: string | null;
  trippedAt: string | null;
}

export interface OverviewData {
  portfolio: Portfolio;
  counts: {
    tokens: number;
    scores: number;
    decisions: number;
    snapshots: number;
    riskEvents: number;
    trades: number;
    buySignals: number;
    waitSignals: number;
    rejectSignals: number;
  };
  market: { volume24: number; liquidity: number; sampled: number; medianChange1h: number | null };
  best: OverviewBest[];
  breakers: Breaker[];
  status: Status;
  settings: {
    trading_mode: string;
    live_trading_enabled: boolean;
    system_paused: boolean;
    buy_score_threshold: number;
  };
}

export interface TokenRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  source: string;
  pairAddress: string | null;
  dexId: string | null;
  quoteSymbol: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  volH1Usd: number | null;
  volH24Usd: number | null;
  chgM5Pct: number | null;
  chgH1Pct: number | null;
  chgH24Pct: number | null;
  pairAgeMinutes: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  score: number | null;
  band: string | null;
  coverage: number | null;
  capped: number | null;
  riskLevel: string | null;
  riskScore: number | null;
  scoredAt: string | null;
  action: string | null;
  decisionStatus: string | null;
  strategyKey: string | null;
  confidence: number | null;
  netEdgePct: number | null;
  decisionAt: string | null;
}

export interface ScoreComponent {
  key: string;
  label: string;
  weight: number;
  score: number | null;
  effectiveWeight: number;
  quality: 'live' | 'derived' | 'missing';
  detail: string;
}

export interface TokenDetail {
  token: TokenRow;
  pair: {
    pairAddress: string;
    dexId: string | null;
    quoteSymbol: string | null;
    url: string | null;
    pairCreatedAt: string | null;
    liquidityUsd: number | null;
    fdvUsd: number | null;
    marketCapUsd: number | null;
  } | null;
  score: {
    scoredAt: string;
    total: number;
    band: string;
    coverage: number;
    capped: number;
    riskLevel: string;
    components: ScoreComponent[];
    reasons: string[];
  } | null;
  decision: {
    id: number;
    createdAt: string;
    action: string;
    status: string;
    confidence: number;
    priceUsd: number | null;
    tokenScore: number;
    riskLevel: string;
    riskScore: number;
    strategyKey: string | null;
    proposedPositionUsd: number;
    netEdgePct: number | null;
    entry: Record<string, unknown>;
    exit: Record<string, unknown>;
    market: {
      checks?: { step: string; passed: boolean; detail: string }[];
      [k: string]: unknown;
    };
    reasoning: string;
    modelVersion: string;
  } | null;
  riskEvents: { createdAt: string; severity: string; code: string; message: string }[];
  snapshots: { t: string; price: number | null; liquidity: number | null; vol24: number | null }[];
}

export interface DecisionRow {
  id: number;
  createdAt: string;
  mint: string;
  symbol: string | null;
  action: string;
  status: string;
  confidence: number;
  priceUsd: number | null;
  tokenScore: number;
  riskLevel: string;
  strategyKey: string | null;
  proposedPositionUsd: number;
  netEdgePct: number | null;
  reasoning: string;
  imageUrl: string | null;
}

export interface RiskEventRow {
  id: number;
  createdAt: string;
  severity: string;
  code: string;
  message: string;
  mint: string | null;
  symbol: string | null;
}

export interface LogRow {
  id: number;
  createdAt: string;
  level: string;
  scope: string;
  message: string;
}

export interface ScanResult {
  accepted: boolean;
  skipped?: boolean;
  skipReason?: string;
  discovered?: number;
  priced?: number;
  scored?: number;
  decisions?: { buy: number; wait: number; reject: number };
  errors?: string[];
  finishedAt?: string;
  message?: string;
}

export interface SettingsResponse {
  settings: Record<string, unknown>;
  defaults: Record<string, unknown>;
  editable: string[];
}

export interface WalletView {
  id: number;
  label: string;
  address: string;
  createdAt: string;
  verifiedAt: string | null;
  custody: string;
  keyExposure: string;
  signing: string;
}

export interface WalletStatus {
  wallet: WalletView | null;
  signer: { address: string | null; unlocked: boolean; verified: boolean; custody: string };
  passphraseConfigured: boolean;
  passphraseMinLength: number;
  custody: { keyStorage: string; decryption: string; exposedToApi: boolean; exposedToAi: boolean; export: string };
}

export interface LiveGate {
  key: string;
  label: string;
  met: boolean;
  detail: string;
  action: string;
}

export interface LiveGates {
  allMet: boolean;
  evaluatedAt: string;
  walletAddress: string | null;
  gates: LiveGate[];
  missing: string[];
  phrase: string;
  liveTradingEnabled: boolean;
  tradingMode: string;
  wallet: WalletView | null;
}

export interface WalletOverview {
  wallet: WalletView | null;
  signer: WalletStatus['signer'];
  passphraseConfigured: boolean;
  passphraseMinLength: number;
  balance: { lamports: number; sol: number; usd: number | null; checkedAt: string } | null;
  balanceError: string | null;
  solPrice: { priceUsd: number; at: string; ageSeconds: number; stale: boolean; source: 'jupiter' } | null;
  gasReserveSol: number;
  devFee: {
    bps: number; percent: number; wallet: string; feeAccount: string;
    active: boolean; reason: string; checkedAt: string | null; disclosure: string;
  };
  liveSession: LiveSessionView | null;
  live: {
    positions: {
      id: number; mint: string; symbol: string | null; openedAt: string;
      entryPriceUsd: number; entrySol: number | null; costBasisUsd: number; qtyRemaining: number;
      priceUsd: number | null; priceSource: string | null; valueUsd: number | null;
      valueSol: number | null; unrealizedPnlUsd: number | null;
    }[];
    positionsUsd: number; equityUsd: number | null; equitySol: number | null;
    realizedPnlUsd: number; liveTradingEnabled: boolean; tradingMode: string;
  };
}

export interface LiveSessionView {
  id: string; status: string; startedAt: string; stoppedAt: string | null; stopReason: string | null;
  walletAddress: string; budgetSol: number | null; startingSol: number | null; solPriceUsdAtStart: number | null;
  strategies: { key: string; name: string; settings?: Record<string, number> }[];
  lastReconciledAt: string | null; reconcile: Record<string, unknown> | null;
}
export interface LivePositionView {
  id: number; state: string; sessionId: string | null; mint: string; pairAddress: string | null; pairUrl: string | null;
  symbol: string; imageUrl: string | null; strategy: string | null; lane: string | null; openedAt: string;
  closedAt: string | null; entryUsd: number; entrySol: number | null; costBasisUsd: number; qtyRemaining: number;
  priceUsd: number | null; valueUsd: number | null; pnlUsd: number | null; realizedPnlUsd: number;
  takeProfitPct: number; stopLossPct: number; trailingPct: number; exitReason: string | null; notes: string | null;
  /**
   * For the brake bar: entryPriceUsd is the entry price the brakes are
   * measured from (live-session.ts already sends it; the client type had
   * simply never declared it). highWaterPrice and pnlPct are optional,
   * for when the engine sends them — without a peak the bar says so
   * rather than guessing, and it is never drawn from cost basis, because
   * fees would quietly bend every marker.
   */
  entryPriceUsd?: number | null; highWaterPrice?: number | null; pnlPct?: number | null;
}
export interface LiveState {
  mode: 'paper' | 'live'; status: 'running' | 'stopped';
  session: LiveSessionView | null; lastSession: LiveSessionView | null; sessions: LiveSessionView[];
  openPositions: LivePositionView[]; closedPositions: LivePositionView[];
  trades: { id: number; sessionId: string | null; mint: string; symbol: string | null; side: string; executedAt: string;
    amountUsd: number; sol: number | null; netPnlUsd: number | null; strategy: string | null; signature: string | null }[];
  uncertainOrders: { id: number; createdAt: string; mint: string; side: string; status: string; signature: string | null; error: string | null }[];
  events: { id: number; at: string; action: string; detail: Record<string, unknown> | null }[];
  walletUnlocked: boolean; engineWired: boolean;
}
export interface ModeState { mode: 'paper' | 'live'; paperRunning: boolean; liveRunning: boolean; paused?: boolean; wallet?: WalletView | null }

export interface LiveOrder {
  id: number;
  createdAt: string;
  tokenMint: string;
  side: string;
  mode: string;
  status: string;
  amountUsd: number | null;
  tokenAmount: number | null;
  executedPrice: number | null;
  signature: string | null;
  onchainVerified: boolean;
  rehearsal: boolean;
  error: string | null;
}

export interface RehearsalResult {
  status: string;
  mode: string;
  orderId: number;
  signature: string | null;
  error: string | null;
  programIds: string[];
  quote: { inAmount: string; outAmount: string; priceImpactPct: number } | null;
  note: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface BreakerDetail {
  key: string;
  state: string;
  reason: string | null;
  trippedAt: string | null;
  resetAt: string | null;
  updatedAt: string;
}

export interface SafetyPayload {
  paused: boolean;
  tradingMode: string;
  liveTradingEnabled: boolean;
  breakers: BreakerDetail[];
  openBreakers: BreakerDetail[];
  tradingBlock: { blocked: boolean; reasons: { key: string; reason: string | null }[] };
  freshness: {
    lastScanAt: string | null;
    latestSnapshotAt: string | null;
    ageSeconds: number | null;
    staleAfterSeconds: number;
    stale: boolean;
  };
  limits: {
    dailyLossLimitUsd: number;
    maxDrawdownPct: number;
    reserveCapitalUsd: number;
    maxOpenPositions: number;
  };
  reconciliation: {
    at: string;
    abandonedOrders: { id: number; status: string; mode: string }[];
    unconfirmedOrders: number;
    closedPositions: number[];
    duplicatePositionMints: string[];
    warnings: string[];
  } | null;
  telegram: { configured: boolean; enabled: boolean; polling: boolean; allowedUsers: number };
}

export interface TelegramMessages {
  configured: boolean;
  enabled: boolean;
  messages: { id: number; created_at: string; direction: string; kind: string | null; status: string; detail: string | null }[];
}

export interface SmartMoneyRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  snapshots: number;
  lastAt: string;
  priceUsd: number | null;
  priceChangePct: number | null;
  liquidityUsd: number | null;
  liquidityChangePct: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  buyPressurePct: number | null;
  volumeH1Usd: number | null;
  volumeAcceleration: number | null;
  chgH1Pct: number | null;
  score: number;
}

export interface SmartMoneyPayload {
  computedAt: string;
  windowHours: number;
  caveat: string;
  rows: SmartMoneyRow[];
}

export interface BacktestMetrics {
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

export interface BacktestSplit {
  name: 'train' | 'validation' | 'test';
  from: string;
  to: string;
  snapshots: number;
  tokens: number;
  metrics: BacktestMetrics;
}

export interface BacktestRun {
  id: number;
  createdAt: string;
  strategyKey: string;
  strategyVersion: number;
  params: Record<string, number>;
  split: { trainEnd: string; validationEnd: string };
  train: BacktestSplit;
  validation: BacktestSplit;
  test: BacktestSplit;
  coverage: {
    snapshots: number;
    tokens: number;
    firstAt: string | null;
    lastAt: string | null;
    spanDays: number;
    perSplit: { train: number; validation: number; test: number };
    warnings: string[];
  };
  tuning: { params: Record<string, number>; netPnlUsd: number; trades: number }[] | null;
  verdict: 'insufficient_sample' | 'no_edge' | 'candidate';
  headline: string;
  disclaimer: string;
  durationMs: number;
  actor: string;
}

export interface StrategyView {
  key: string;
  name: string;
  enabled: boolean;
  version: number;
  params: Record<string, unknown>;
  resolvedParams: Record<string, number>;
  updatedAt: string;
  versions: { version: number; changedAt: string; changedBy: string; note: string | null }[];
  latestBacktest: {
    id: number;
    asOf: string;
    verdict: string | null;
    trades: number;
    netPnlUsd: number;
    profitFactor: number | null;
    maxDrawdownPct: number | null;
  } | null;
}

export interface StrategiesPayload {
  strategies: StrategyView[];
  runs: BacktestRun[];
}


const BASE = '/api';

/** Per-session CSRF token from the owner login; echoed in a header on every write. */
let csrfToken: string | null = null;
let authLost: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

/** Called when any request comes back 401: the session expired or was revoked. */
export function onAuthLost(handler: (() => void) | null): void {
  authLost = handler;
}

/**
 * Any failed call may mean the session is gone (expired, revoked, or signed out elsewhere). Rather
 * than guessing from one status code, ask the session endpoint whether the owner is still signed in
 * and surface the failure to the gate if not. One probe at a time, raw fetch so it cannot recurse.
 */
let sessionProbe: Promise<void> | null = null;
function revalidateSession(): void {
  if (sessionProbe) return;
  sessionProbe = fetch(`${BASE}/auth/session`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
    .then((res) => (res.ok ? (res.json() as Promise<AuthSession>) : null))
    .then((session) => {
      if (session && !session.authenticated) {
        setCsrfToken(null);
        authLost?.();
      }
    })
    .catch(() => undefined)
    .finally(() => {
      sessionProbe = null;
    });
}

/** Statuses the app itself never returns: they come from the preview host or a proxy in front of it. */
const TRANSPORT_STATUS: Record<number, string> = {
  410: 'The app server is not running yet (410). Start it first, then try again.',
  502: 'The gateway cannot reach the engine yet (502).',
  503: 'The engine is not ready yet (503). Try again in a little while.',
  504: 'The engine took too long to answer (504).',
};

export async function request<T>(path: string, init?: RequestInit & { auth?: boolean }): Promise<T> {
  const { auth = true, ...rest } = init ?? {};
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(rest.headers as Record<string, string> | undefined) };
  const method = (rest.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) headers['x-csrf-token'] = csrfToken;
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...rest, headers, credentials: 'same-origin' });
  } catch {
    throw new ApiError('The engine cannot be reached yet. Make sure its server is running, then try again.', 0);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const transport = TRANSPORT_STATUS[res.status];
    const parsed = body as { message?: string; messages?: string[]; error?: string; requestId?: string } | null;
    const serverMessage = parsed && (parsed.message || (Array.isArray(parsed.messages) ? parsed.messages.join('; ') : null));
    // A bare 500 with no JSON body is the dev proxy failing to reach the API (Vite answers its own
    // 500 when the upstream refuses the connection); the API always sends JSON with a message.
    const proxyFailure =
      res.status === 500 && body === null
        ? 'The app server cannot reach the engine yet (500 with no answer). Make sure the engine is running, then try again.'
        : null;
    if (auth && !transport && !proxyFailure && res.status !== 401) revalidateSession();
    // A preview/proxy status is explained from its code; a real API error keeps the server's message.
    const base = transport ?? proxyFailure ?? serverMessage ?? `The engine answered HTTP ${res.status}.`;
    // The server echoes a request id on failures; quoting it is what makes a report traceable.
    const message = parsed?.requestId ? `${base} (request ${parsed.requestId})` : base;
    throw new ApiError(String(message), res.status);
  }
  return body as T;
}

export interface AuthSession {
  configured: boolean;
  authenticated: boolean;
  csrfToken: string | null;
  expiresAt: string | null;
  /** First-run setup needs a one-time token from the server host; false when none is armed. */
  setupLocked?: boolean;
  authEnabled?: boolean;
}

export const auth = {
  session: () => request<AuthSession>('/auth/session', { auth: false }),
  // keepalive: a sign-in the browser reloads away from still reaches the server and gets its cookie.
  login: (passphrase: string) =>
    request<AuthSession>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passphrase }),
      auth: false,
      keepalive: true,
    }),
  setup: (passphrase: string, setupToken: string) =>
    request<AuthSession>('/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ passphrase, setupToken }),
      auth: false,
      keepalive: true,
    }),
  changePassphrase: (currentPassphrase: string, newPassphrase: string) =>
    request<AuthSession>('/auth/passphrase', {
      method: 'POST',
      body: JSON.stringify({ currentPassphrase, newPassphrase }),
    }),
  logout: () => request<null>('/auth/logout', { method: 'POST' }),
};


export interface ChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ChartQuality {
  timeframe: string;
  count: number;
  expected: number;
  missing: number[];
  duplicates: number;
  outliers: number[];
  staleSeconds: number | null;
  stale: boolean;
  completeness: number;
  usable: boolean;
  notes: string[];
  /** Provider for a live fetch, `name:stored` for a stored-candle fallback. */
  source?: string;
}

export interface ChartIndicator {
  name: string;
  value: number | null;
  timeframe: string;
  at: number | null;
  extra?: Record<string, number | null>;
  insufficient?: boolean;
}

export interface ChartPattern {
  name: string;
  bias: 'bullish' | 'bearish' | 'neutral';
  timeframe: string;
  detectedAt: number;
  confidence: number;
  confirmation: string;
  invalidation: string;
  bars?: number;
  state: 'confirmed' | 'developing';
}

export interface ChartZone {
  kind: 'support' | 'resistance' | 'supply' | 'demand';
  low: number;
  high: number;
  touches: number;
  strength: number;
  timeframe: string;
  lastTouchAt: number;
  invalidated: boolean;
  volumeRatio: number | null;
}

export interface ChartAnalysisPayload {
  mint: string;
  symbol: string | null;
  pairAddress: string;
  priceUsd: number;
  analyzedAt: string;
  dataQuality: ChartQuality[];
  indicators: ChartIndicator[];
  candlestickPatterns: ChartPattern[];
  chartPatterns: ChartPattern[];
  structure: { timeframe: string; trend: string; sequence: string[]; trendStrength: number; bos: { bias: string } | null; choch: { bias: string } | null; liquiditySweep: { bias: string; level: number } | null }[];
  zones: ChartZone[];
  multiTimeframe: {
    agreement: number;
    primaryBias: string;
    secondaryBias: string;
    conflict: boolean;
    views: { timeframe: string; trend: string; bias: string; rsi: number | null; macdHistogram: number | null; emaAlignment: string; volumeConfirmation: boolean; notes: string[] }[];
    notes: string[];
  };
  volume: {
    relativeVolume: number | null;
    spike: boolean;
    contraction: boolean;
    obvDirection: string;
    vwap: number | null;
    priceVsVwapPct: number | null;
    divergence: string | null;
    breakoutVolumeConfirmed: boolean | null;
    notes: string[];
  } | null;
  manipulation: { flags: string[]; verdict: string; evidence: string[]; notes: string[] };
  dimensions: { name: string; score: number | null; weight: number; detail: string }[];
  score: number | null;
  classification: string;
  setup: { entryLow: number; entryHigh: number; stopLoss: number; targets: number[]; riskReward: number; invalidation: string[] } | null;
  reasoning: string[];
  invalidation: string[];
  visual: { checked: boolean; disagreements: string[]; notes: string[] } | null;
  caveats: string[];
  version: string;
  marketData?: {
    live: boolean;
    sources: { timeframe: string; source: string; stale: boolean }[];
    staleTimeframes: string[];
    storedTimeframes: string[];
    primaryAgeSeconds: number | null;
    newestCandleAt: string | null;
    summary: string;
  };
}

export interface ChartResponse {
  analysis: ChartAnalysisPayload;
  candles: { timeframe: string; provider: string; quality: ChartQuality; series: ChartCandle[] } | null;
}

export interface ChartStudyPayload {
  timeframe: string;
  bars: number;
  periodStart: string;
  periodEnd: string;
  costs: { feePct: number; slippagePct: number };
  baseline: ChartStudyMetrics;
  chartFiltered: ChartStudyMetrics;
  notes: string[];
}

export interface ChartStudyMetrics {
  opportunities: number;
  trades: number;
  winRate: number | null;
  profitFactor: number | null;
  netPnlPct: number;
  maxDrawdownPct: number;
  avgRewardRisk: number | null;
  avgHoldBars: number | null;
  falseBreakoutRate: number | null;
  signalFrequency: number;
}

export interface ChartToken {
  mint: string;
  symbol: string | null;
  name: string | null;
  pairAddress: string;
  priceUsd: number;
  /** Last stored analysis for this token; null when it has never been analysed. */
  analyzedAt: string | null;
}

export type MarketProviderName = 'jupiter' | 'geckoterminal';

export interface ProviderCapabilityView {
  capability: string;
  chain: MarketProviderName[];
  active: MarketProviderName | null;
  fallback: MarketProviderName | null;
  reason: string | null;
  lastSuccessAt: string | null;
  dataAgeSeconds: number | null;
  stale: boolean;
}

export interface ProviderStatusView {
  provider: MarketProviderName;
  configured: boolean;
  available: boolean;
  reason: string | null;
  circuit: 'closed' | 'open' | 'half-open';
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
  quota: { ok: boolean; reason: string | null; used: number | null; limit: number | null } | null;
}

export interface JupiterMarketStats {
  configured: boolean;
  note?: string;
  requests?: number;
  errors?: number;
  cacheHits?: number;
  lastLatencyMs?: number | null;
  lastSuccessAt?: string | null;
  lastErrorAt?: string | null;
  lastError?: string | null;
  lastErrorCode?: string | null;
  rateLimitedUntil?: string | null;
  observedLimitPerSecond?: number | null;
}
export interface RpcProviderHealth {
  provider: string;
  operation: string;
  state: 'ok' | 'degraded' | 'down' | 'unknown';
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  cooldownUntil: string | null;
}

export interface ProvidersHealth {
  at: string;
  providers: RpcProviderHealth[];
  rpc: {
    configured: boolean;
    source: string;
    via: string | null;
    endpoints: string[];
    primary: string | null;
    cooldowns: Record<string, number>;
  };
  helius: {
    configured: boolean;
    ratePerSecond: number;
  };
  market: {
    at: string;
    priority: Record<string, MarketProviderName[]>;
    capabilities: ProviderCapabilityView[];
    providers: ProviderStatusView[];
    policy: { failureThreshold: number; cooldownMs: number };
    jupiter: JupiterMarketStats;
    geckoterminal: {
      requests: number;
      errors: number;
      cacheHits: number;
      lastSuccessAt: string | null;
      lastError: string | null;
      cooldownUntil: string | null;
    };
    ohlcvNote: string;
  };
  cost: {
    providers: Record<string, { requests: number; monthlyCostUsd: number; plan: string }>;
    note: string;
  };
}

export const api = {
  status: () => request<Status>('/status'),
  providersHealth: () => request<ProvidersHealth>('/providers/health'),
  overview: () => request<OverviewData>('/overview'),
  paperState: () => request<PaperState>('/paper/state'),
  paperStrategies: () => request<PaperStrategyCatalog>('/paper/strategies'),
  paperSessions: () => request<{ items: PaperSession[] }>('/paper/sessions'),
  startPaper: (
    opts: {
      startingEquityUsd?: number;
      strategyKeys?: string[];
      /** Sahabat 2.0: TP/SL/trailing/slot/ukuran per strategi, dikunci dari tiket. */
      strategySettings?: Record<
        string,
        { takeProfitPct: number; stopLossPct: number; trailingPct: number; maxPositions: number; sizeUsd: number }
      >;
    } = {},
  ) =>
    request<{ ok: boolean; state: PaperState; archivedPositions: number; sessionId: string }>('/paper/start', {
      method: 'POST',
      body: JSON.stringify({
        ...(opts.startingEquityUsd ? { startingEquityUsd: opts.startingEquityUsd } : {}),
        ...(opts.strategyKeys ? { strategyKeys: opts.strategyKeys } : {}),
        ...(opts.strategySettings ? { strategySettings: opts.strategySettings } : {}),
      }),
    }),
  stopPaper: () => request<{ ok: boolean; state: PaperState }>('/paper/stop', { method: 'POST' }),
  scannerSchedule: () => request<ScannerSchedule>('/scanner/schedule'),
  patchScanInterval: (scanIntervalSeconds: number) =>
    request<{ ok: boolean; scanIntervalSeconds: number; nextScanAt: string | null }>('/scanner/schedule', {
      method: 'PATCH',
      body: JSON.stringify({ scan_interval_seconds: scanIntervalSeconds }),
    }),
  tokens: (params: { limit?: number; minScore?: number; risk?: string; action?: string; sort?: string; search?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
    return request<{ items: TokenRow[]; total: number }>(`/market/tokens?${q.toString()}`);
  },
  token: (mint: string) => request<TokenDetail>(`/market/tokens/${mint}`),
  decisions: (params: { limit?: number; action?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    return request<{ items: DecisionRow[] }>(`/decisions?${q.toString()}`);
  },
  riskEvents: (limit = 50) => request<{ items: RiskEventRow[] }>(`/risk/events?limit=${limit}`),
  logs: (params: { limit?: number; level?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    return request<{ items: LogRow[] }>(`/logs?${q.toString()}`);
  },
  settings: () => request<SettingsResponse>('/settings'),
  patchSettings: (patch: Record<string, unknown>) =>
    request<{ ok: boolean; settings: Record<string, unknown> }>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  scan: () => request<ScanResult>('/scan', { method: 'POST' }),
  portfolio: () => request<PortfolioPayload>('/portfolio'),
  positions: (state: 'open' | 'closed' | 'all' = 'open', limit = 100) =>
    request<{ items: PositionItem[]; count: number; openCount: number }>(`/positions?state=${state}&limit=${limit}`),
  trades: (params: { limit?: number; side?: string; mint?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
    return request<{ items: TradeItem[] }>(`/trades?${q.toString()}`);
  },
  performance: () => request<PerformancePayload>('/performance'),
  closePosition: (id: number) =>
    request<{ ok: boolean; duplicate: boolean; result: { realizedPnlUsd: number | null } }>(`/positions/${id}/close`, {
      method: 'POST',
    }),
  wallet: () => request<WalletStatus>('/wallet'),
  createWallet: (label: string, walletPassphrase?: string) =>
    request<{ wallet: WalletView }>('/wallet', { method: 'POST', body: JSON.stringify({ label, walletPassphrase }) }),
  walletOverview: () => request<WalletOverview>('/wallet/overview'),
  importWallet: (input: { privateKey: string; passphrase?: string; walletPassphrase?: string; replaceAddress?: string }) =>
    request<{ wallet: WalletView; format: string; replaced: string | null; note: string }>('/wallet/import', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  unlockWallet: (walletPassphrase?: string) =>
    request<{ unlocked: boolean; signer: WalletStatus['signer'] }>('/wallet/unlock', {
      method: 'POST',
      body: JSON.stringify(walletPassphrase ? { walletPassphrase } : {}),
    }),
  lockWallet: () => request<{ unlocked: boolean; signer: WalletStatus['signer'] }>('/wallet/lock', { method: 'POST' }),
  walletChallenge: () => request<{ challenge: string; expiresInSeconds: number; address: string }>('/wallet/challenge', { method: 'POST' }),
  verifyWallet: () => request<{ verified: boolean; wallet: WalletView }>('/wallet/verify', { method: 'POST' }),
  authorizeKeyExport: (passphrase: string, address: string) =>
    request<{ ticket: string; expiresAt: string; ttlSeconds: number }>('/wallet/export/authorize', {
      method: 'POST',
      body: JSON.stringify({ passphrase, address }),
    }),
  revealKeyExport: (ticket: string) =>
    request<{ address: string; secretKeyBase58: string; format: string; note: string }>('/wallet/export/reveal', {
      method: 'POST',
      body: JSON.stringify({ ticket }),
    }),
  walletBalance: () => request<{ address: string; lamports: number; sol: number; checkedAt: string }>('/wallet/balance'),
  mode: () => request<ModeState>('/mode'),
  setMode: (mode: 'paper' | 'live') => request<ModeState>('/mode', { method: 'POST', body: JSON.stringify({ mode }) }),
  liveState: () => request<LiveState>('/live/state'),
  startLive: (input: { budgetSol: number; strategyKeys: string[]; strategySettings: Record<string, Record<string, number>>; walletPassphrase?: string; confirmed: true }) =>
    request<{ ok: boolean; state: LiveState; reconcile: Record<string, unknown> }>('/live/start', { method: 'POST', body: JSON.stringify(input) }),
  stopLive: () => request<{ ok: boolean; note: string; openPositions: number; state: LiveState }>('/live/stop', { method: 'POST' }),
  liveEmergencyStop: () => request<{ ok: boolean; note: string; openPositions: number; state: LiveState }>('/live/emergency-stop', { method: 'POST' }),
  liveReconcile: () => request<{ ok: boolean; reconcile: Record<string, unknown>; state: LiveState }>('/live/reconcile', { method: 'POST' }),
  liveOrders: (limit = 25) => request<{ orders: LiveOrder[] }>(`/live/orders?limit=${limit}`),
  rehearse: (input: { tokenMint: string; amountUsd: number; decimals?: number; side?: 'buy' | 'sell'; tokenAmount?: number }) =>
    request<RehearsalResult>('/execution/rehearse', { method: 'POST', body: JSON.stringify(input) }),
  safety: () => request<SafetyPayload>('/safety'),
  telegramMessages: () => request<TelegramMessages>('/telegram/messages'),
  resetBreaker: (key: string) =>
    request<{ ok: boolean; breakers: BreakerDetail[] }>(`/safety/breakers/${encodeURIComponent(key)}/reset`, {
      method: 'POST',
      body: JSON.stringify({ confirm: 'RESET' }),
    }),
  emergencyStop: (input: { reason?: string; liquidate?: boolean } = {}) =>
    request<{ paused: boolean; tripped: string[]; errors: string[]; reason: string }>('/safety/emergency-stop', {
      method: 'POST',
      body: JSON.stringify({ confirm: 'EMERGENCY STOP', ...input }),
    }),
  resumeTrading: () =>
    request<{ paused: boolean; stillBlocked: { key: string; reason: string | null }[] }>('/safety/resume', {
      method: 'POST',
      body: JSON.stringify({ confirm: 'RESUME' }),
    }),
  reconcile: () =>
    request<NonNullable<SafetyPayload['reconciliation']>>('/safety/reconcile', {
      method: 'POST',
      body: JSON.stringify({ confirm: 'RECONCILE' }),
    }),
  smartMoney: (windowHours = 24) => request<SmartMoneyPayload>(`/smart-money?windowHours=${windowHours}`),
  strategies: () => request<StrategiesPayload>('/strategies'),
  patchStrategy: (key: string, patch: { enabled?: boolean; params?: Record<string, number>; note?: string }) =>
    request<{ ok: boolean; strategy: StrategyView }>(`/strategies/${encodeURIComponent(key)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  runBacktest: (input: { strategyKey: string; params?: Record<string, number>; tune?: boolean }) =>
    request<BacktestRun>('/backtest', { method: 'POST', body: JSON.stringify(input) }),
  backtestRuns: (limit = 20) => request<{ runs: BacktestRun[] }>(`/backtest?limit=${limit}`),
  backtestRun: (id: number) => request<BacktestRun>(`/backtest/${id}`),
  chartTokens: () => request<{ tokens: ChartToken[]; timeframes: string[] }>('/chart/tokens'),
  chart: (mint: string, tf: string, refresh = false) =>
    request<ChartResponse>(`/chart/${encodeURIComponent(mint)}?tf=${encodeURIComponent(tf)}${refresh ? '&refresh=1' : ''}`),
  chartStudy: (mint: string, tf: string, bars = 300) =>
    request<{ study: ChartStudyPayload; quality: ChartQuality }>(`/chart/${encodeURIComponent(mint)}/study`, {
      method: 'POST',
      body: JSON.stringify({ timeframe: tf, bars }),
    }),
};
