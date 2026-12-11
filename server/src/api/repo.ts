import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import { displayPaperSessionId, equityState, loadPortfolioForSession, round2 } from '../portfolio/accounting.js';
import { readJobState, isScanning } from '../scanner/scanner.js';
import { rpcCooldowns } from '../market-data/rpc.js';
import { medianOfFinite } from '../lib/stats.js';
import { API_VERSION } from '../version.js';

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
  buysH1: number | null;
  sellsH1: number | null;
}

const BASE_QUERY = `
WITH latest_score AS (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY scored_at DESC, id DESC) AS rn
    FROM token_scores s
  ) WHERE rn = 1
), latest_decision AS (
  SELECT * FROM (
    SELECT d.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY created_at DESC, id DESC) AS rn
    FROM ai_decisions d
  ) WHERE rn = 1
), latest_pair AS (
  SELECT * FROM (
    SELECT p.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY updated_at DESC, liquidity_usd DESC) AS rn
    FROM token_pairs p
  ) WHERE rn = 1
), latest_snapshot AS (
  SELECT * FROM (
    SELECT m.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY captured_at DESC, id DESC) AS rn
    FROM market_snapshots m
  ) WHERE rn = 1
)
SELECT t.mint, t.symbol, t.name, t.image_url AS imageUrl, t.first_seen_at AS firstSeenAt, t.last_seen_at AS lastSeenAt,
       t.source, p.pair_address AS pairAddress, p.dex_id AS dexId, p.quote_symbol AS quoteSymbol,
       p.price_usd AS priceUsd, p.liquidity_usd AS liquidityUsd, p.fdv_usd AS fdvUsd, p.market_cap_usd AS marketCapUsd,
       s.vol_h1_usd AS volH1Usd, s.vol_h24_usd AS volH24Usd, s.chg_m5_pct AS chgM5Pct, s.chg_h1_pct AS chgH1Pct,
       s.chg_h24_pct AS chgH24Pct, s.buys_h1 AS buysH1, s.sells_h1 AS sellsH1,
       CASE WHEN p.pair_created_at IS NULL THEN NULL
            ELSE (julianday('now') - julianday(p.pair_created_at)) * 1440 END AS pairAgeMinutes,
       sc.total_score AS score, sc.band, sc.coverage, sc.confounded AS capped,
       sc.risk_level AS riskLevel, sc.risk_score AS riskScore, sc.scored_at AS scoredAt,
       d.action, d.status AS decisionStatus, d.strategy_key AS strategyKey, d.confidence,
       d.net_return_estimate_pct AS netEdgePct, d.created_at AS decisionAt
FROM tokens t
LEFT JOIN latest_pair p ON p.token_mint = t.mint
LEFT JOIN latest_snapshot s ON s.token_mint = t.mint
LEFT JOIN latest_score sc ON sc.token_mint = t.mint
LEFT JOIN latest_decision d ON d.token_mint = t.mint
`;

export interface TokenQuery {
  limit?: number;
  offset?: number;
  minScore?: number;
  risk?: string;
  action?: string;
  band?: string;
  search?: string;
  sort?: 'score' | 'liquidity' | 'volume' | 'recent';
  includeStale?: boolean;
}

/** A token counts as tracked for 24h after the scanner last saw it. */
const TRACKED_FRESH_MS = 24 * 60 * 60 * 1000;

export function listTokens(db: Db, q: TokenQuery = {}): { items: TokenRow[]; total: number } {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (q.minScore !== undefined) {
    where.push('COALESCE(sc.total_score, 0) >= @minScore');
    params.minScore = q.minScore;
  }
  if (q.risk) {
    where.push('sc.risk_level = @risk');
    params.risk = q.risk;
  }
  if (q.action) {
    where.push('d.action = @action');
    params.action = q.action;
  }
  if (q.band) {
    where.push('sc.band = @band');
    params.band = q.band;
  }
  if (q.search) {
    where.push('(t.symbol LIKE @search OR t.name LIKE @search OR t.mint LIKE @search)');
    params.search = `%${q.search}%`;
  }
  if (!q.includeStale && !q.search) {
    // "Tracked" means the scanner has actually seen the token recently. Without
    // this window the list ranks every token ever discovered by its latest
    // score of all time, so a token seen once and never again (STONK: score
    // 82.7 on 2026-12-02, frozen $493.80 snapshot) pins the top of the list
    // forever. An explicit search or includeStale still reaches historical
    // tokens; nothing is deleted.
    where.push('t.last_seen_at >= @trackedFreshCutoff');
    params.trackedFreshCutoff = new Date(Date.now() - TRACKED_FRESH_MS).toISOString();
  }
  const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const orderSql =
    q.sort === 'liquidity'
      ? 'ORDER BY p.liquidity_usd DESC NULLS LAST'
      : q.sort === 'volume'
        ? 'ORDER BY s.vol_h24_usd DESC NULLS LAST'
        : q.sort === 'recent'
          ? 'ORDER BY t.last_seen_at DESC'
          : 'ORDER BY COALESCE(sc.total_score, 0) DESC, p.liquidity_usd DESC';

  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const offset = Math.max(q.offset ?? 0, 0);

  const items = db
    .prepare(`${BASE_QUERY}${whereSql} ${orderSql} LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit, offset }) as TokenRow[];
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM (${BASE_QUERY}${whereSql})`).get(params) as { n: number }).n;

  return { items, total };
}

export function getToken(db: Db, mint: string) {
  const token = db.prepare(`${BASE_QUERY} WHERE t.mint = @mint`).get({ mint }) as TokenRow | undefined;
  if (!token) return null;

  const score = db
    .prepare(`SELECT scored_at AS scoredAt, total_score AS total, band, coverage, confounded AS capped,
                     risk_level AS riskLevel, components_json AS components, reasons_json AS reasons
              FROM token_scores WHERE token_mint = ? ORDER BY scored_at DESC, id DESC LIMIT 1`)
    .get(mint) as
    | { scoredAt: string; total: number; band: string; coverage: number; capped: number; riskLevel: string; components: string; reasons: string }
    | undefined;

  const decision = db
    .prepare(`SELECT id, created_at AS createdAt, action, status, confidence, price_usd AS priceUsd,
                     token_score AS tokenScore, risk_level AS riskLevel, risk_score AS riskScore,
                     strategy_key AS strategyKey, proposed_position_usd AS proposedPositionUsd,
                     net_return_estimate_pct AS netEdgePct, entry_json AS entry, exit_json AS exit,
                     market_json AS market, reasoning, model_version AS modelVersion
              FROM ai_decisions WHERE token_mint = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get(mint);

  const riskEvents = db
    .prepare(`SELECT created_at AS createdAt, severity, code, message FROM risk_events WHERE token_mint = ? ORDER BY created_at DESC LIMIT 20`)
    .all(mint);

  const snapshots = db
    .prepare(`SELECT captured_at AS t, price_usd AS price, liquidity_usd AS liquidity, vol_h24_usd AS vol24
              FROM market_snapshots WHERE token_mint = ? ORDER BY captured_at ASC, id ASC LIMIT 500`)
    .all(mint);

  const pair = db
    .prepare(`SELECT pair_address AS pairAddress, dex_id AS dexId, quote_symbol AS quoteSymbol, url,
                     pair_created_at AS pairCreatedAt, liquidity_usd AS liquidityUsd, fdv_usd AS fdvUsd,
                     market_cap_usd AS marketCapUsd FROM token_pairs WHERE token_mint = ? ORDER BY updated_at DESC, liquidity_usd DESC LIMIT 1`)
    .get(mint);

  return {
    token,
    pair: pair ?? null,
    score: score
      ? {
          ...score,
          components: safeJson(score.components, []),
          reasons: safeJson(score.reasons, []),
        }
      : null,
    decision: decision
      ? {
          ...(decision as Record<string, unknown>),
          market: safeJson((decision as Record<string, unknown>).market, {}),
        }
      : null,
    riskEvents,
    snapshots,
  };
}

export function listDecisions(db: Db, q: { limit?: number; action?: string; status?: string; mint?: string } = {}) {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (q.action) {
    where.push('d.action = @action');
    params.action = q.action;
  }
  if (q.status) {
    where.push('d.status = @status');
    params.status = q.status;
  }
  if (q.mint) {
    where.push('d.token_mint = @mint');
    params.mint = q.mint;
  }
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const rows = db
    .prepare(`SELECT d.id, d.created_at AS createdAt, d.token_mint AS mint, d.symbol, d.action, d.status,
                     d.confidence, d.price_usd AS priceUsd, d.token_score AS tokenScore, d.risk_level AS riskLevel,
                     d.strategy_key AS strategyKey, d.proposed_position_usd AS proposedPositionUsd,
                     d.net_return_estimate_pct AS netEdgePct, d.reasoning, t.image_url AS imageUrl
              FROM ai_decisions d LEFT JOIN tokens t ON t.mint = d.token_mint
              ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
              ORDER BY d.created_at DESC, d.id DESC LIMIT @limit`)
    .all({ ...params, limit });
  return rows;
}

export function listRiskEvents(db: Db, limit = 50) {
  return db
    .prepare(`SELECT r.id, r.created_at AS createdAt, r.severity, r.code, r.message, r.token_mint AS mint,
                     t.symbol
              FROM risk_events r LEFT JOIN tokens t ON t.mint = r.token_mint
              ORDER BY r.created_at DESC LIMIT ?`)
    .all(Math.min(Math.max(limit, 1), 200));
}

export function listLogs(db: Db, limit = 100, level?: string) {
  const rows = level
    ? db.prepare('SELECT id, created_at AS createdAt, level, scope, message FROM system_logs WHERE level = ? ORDER BY id DESC LIMIT ?').all(level, limit)
    : db.prepare('SELECT id, created_at AS createdAt, level, scope, message FROM system_logs ORDER BY id DESC LIMIT ?').all(limit);
  return rows;
}

export function listSnapshots(db: Db, { mint, pair, limit = 200 }: { mint?: string; pair?: string; limit?: number }) {
  const lim = Math.min(Math.max(limit, 1), 1000);
  if (pair) {
    return db
      .prepare(`SELECT captured_at AS t, price_usd AS price, liquidity_usd AS liquidity, vol_h24_usd AS vol24
                FROM market_snapshots WHERE pair_address = ? ORDER BY captured_at DESC, id DESC LIMIT ?`)
      .all(pair, lim)
      .reverse();
  }
  if (mint) {
    return db
      .prepare(`SELECT captured_at AS t, price_usd AS price, liquidity_usd AS liquidity, vol_h24_usd AS vol24
                FROM market_snapshots WHERE token_mint = ? ORDER BY captured_at DESC, id DESC LIMIT ?`)
      .all(mint, lim)
      .reverse();
  }
  return [];
}

export function overview(db: Db) {
  const settings = getSettings(db);
  // The portfolio block uses the same session scope as /portfolio and /performance:
  // the active session while running, or the newest completed session ledger while
  // stopped (displayPaperSessionId). The legacy global portfolio row is not a display
  // source here: it aggregates pre-session and null-session history, so reading it
  // would show another run's balances next to the current session's state.
  const sessionId = displayPaperSessionId(db);
  const ledger = loadPortfolioForSession(db, 'paper', sessionId);
  const state = equityState(db, 'paper', sessionId);
  const reserve = Number(settings.reserve_capital_usd ?? 0);
  const totalPnl = round2(state.realizedPnlUsd + state.unrealizedPnlUsd);
  const portfolio = {
    mode: 'paper' as const,
    startingCapitalUsd: state.startingCapitalUsd,
    cashUsd: state.cashUsd,
    reservedUsd: round2(reserve),
    availableUsd: round2(Math.max(0, state.cashUsd - reserve)),
    investedUsd: state.investedUsd,
    marketValueUsd: state.marketValueUsd,
    equityUsd: state.equityUsd,
    realizedPnlUsd: state.realizedPnlUsd,
    unrealizedPnlUsd: state.unrealizedPnlUsd,
    totalPnlUsd: totalPnl,
    totalPnlPct: state.startingCapitalUsd > 0 ? Math.round((totalPnl / state.startingCapitalUsd) * 10_000) / 100 : 0,
    drawdownPct: state.drawdownPct,
    feesPaidUsd: state.feesPaidUsd,
    openPositions: state.openPositions,
    highWaterUsd: state.highWaterUsd,
    updatedAt: ledger.updated_at,
    disclaimer:
      'Paper portfolio. Simulated results are not real money and are not a prediction of returns.',
  };
  const counts = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM tokens) AS tokens,
      (SELECT COUNT(*) FROM token_scores) AS scores,
      (SELECT COUNT(*) FROM ai_decisions) AS decisions,
      (SELECT COUNT(*) FROM market_snapshots) AS snapshots,
      (SELECT COUNT(*) FROM risk_events) AS riskEvents,
      (SELECT COUNT(*) FROM trades WHERE ${sessionId ? 'session_id = ?' : 'session_id IS NULL'}) AS trades,
      (SELECT COUNT(*) FROM ai_decisions WHERE action = 'BUY') AS buySignals,
      (SELECT COUNT(*) FROM ai_decisions WHERE action = 'WAIT') AS waitSignals,
      (SELECT COUNT(*) FROM ai_decisions WHERE action = 'REJECT') AS rejectSignals
  `).get(...(sessionId ? [sessionId] : [])) as Record<string, number>;

  // The 1h change headline is the median of the latest snapshot per token, never the mean: one
  // token that gained 983,458% must not speak for the sample. Missing and non-finite values are
  // left out of the count entirely (medianOfFinite returns null when none is valid) instead of
  // being coerced to zero.
  const latest = db
    .prepare(`
      WITH latest AS (
        SELECT * FROM (
          SELECT m.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY captured_at DESC, id DESC) AS rn
          FROM market_snapshots m
        ) WHERE rn = 1
      )
      SELECT vol_h24_usd AS vol24, liquidity_usd AS liquidity, chg_h1_pct AS chg1h FROM latest
    `)
    .all() as { vol24: number | null; liquidity: number | null; chg1h: number | null }[];

  const sumFinite = (pick: (row: (typeof latest)[number]) => number | null): number =>
    latest.reduce((sum, row) => sum + (Number.isFinite(pick(row)) ? (pick(row) as number) : 0), 0);

  const market = {
    volume24: sumFinite((row) => row.vol24),
    liquidity: sumFinite((row) => row.liquidity),
    sampled: latest.length,
    medianChange1h: medianOfFinite(latest.map((row) => row.chg1h)),
  };

  // "Top candidates right now" has to mean right now. A token keeps its latest score
  // forever in token_scores, so without a freshness window a leader from days ago pins
  // this board permanently, showing the price and 1h change of its last-ever snapshot
  // (production: a +1,062,569% change from 2026-12-02 still headlined on 2026-12-04
  // while the scanner scored fresh tokens every few minutes). Only scores inside the
  // window qualify. Price, change and action come from each token's own latest rows --
  // freshest pair (the same pick the Scanner tab and the token detail endpoint make),
  // newest snapshot, newest decision -- never from an arbitrary row of an unrestricted
  // join, which is what the previous GROUP BY query effectively returned. The pair pick
  // must be freshest-first, not richest-first: a stale pair quoted in a worthless token
  // can carry enormous fake USD liquidity forever (production 2026-12-08: STONK showed
  // $493.80 from a 6-day-old Meteora/MM pair with $10.5M fake liquidity while the fresh
  // Raydium pair traded at $0.05443).
  const BEST_FRESH_MS = 2 * 60 * 60 * 1000;
  const bestFreshCutoff = new Date(Date.now() - BEST_FRESH_MS).toISOString();
  const best = db.prepare(`
    WITH latest_score AS (
      SELECT * FROM (
        SELECT s.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY scored_at DESC, id DESC) AS rn FROM token_scores s
      ) WHERE rn = 1
    ),
    latest_snapshot AS (
      SELECT * FROM (
        SELECT m.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY captured_at DESC, id DESC) AS rn FROM market_snapshots m
      ) WHERE rn = 1
    ),
    best_pair AS (
      SELECT * FROM (
        SELECT p.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY updated_at DESC, liquidity_usd DESC) AS rn FROM token_pairs p
      ) WHERE rn = 1
    ),
    latest_decision AS (
      SELECT * FROM (
        SELECT d.*, ROW_NUMBER() OVER (PARTITION BY token_mint ORDER BY created_at DESC, id DESC) AS rn FROM ai_decisions d
      ) WHERE rn = 1
    )
    SELECT t.mint, t.symbol, t.image_url AS imageUrl, ls.total_score AS score, ls.band, ls.risk_level AS riskLevel,
           ls.scored_at AS scoredAt,
           bp.price_usd AS priceUsd, bp.liquidity_usd AS liquidityUsd, s.vol_h24_usd AS vol24, s.chg_h1_pct AS chgH1,
           d.action
    FROM latest_score ls
    JOIN tokens t ON t.mint = ls.token_mint
    LEFT JOIN best_pair bp ON bp.token_mint = t.mint
    LEFT JOIN latest_snapshot s ON s.token_mint = t.mint
    LEFT JOIN latest_decision d ON d.token_mint = t.mint
    WHERE ls.risk_level != 'CRITICAL' AND ls.scored_at >= ?
    ORDER BY ls.total_score DESC LIMIT 6
  `).all(bestFreshCutoff);

  const breakers = db.prepare('SELECT key, state, reason, tripped_at AS trippedAt FROM circuit_breakers ORDER BY key').all();

  return {
    portfolio,
    counts,
    market,
    best,
    breakers,
    status: statusPayload(db),
    settings: {
      trading_mode: settings.trading_mode,
      live_trading_enabled: settings.live_trading_enabled,
      system_paused: settings.system_paused,
      buy_score_threshold: settings.buy_score_threshold,
    },
  };
}

export function statusPayload(db: Db) {
  const settings = getSettings(db);
  const job = readJobState(db);
  const lastScanAt = (job?.lastScanAt as string | undefined) ?? null;
  const ageSeconds = lastScanAt ? Math.round((Date.now() - Date.parse(lastScanAt)) / 1000) : null;
  const staleAfter = Number(settings.scan_interval_seconds ?? 300) * 3;
  const paused = settings.system_paused === true;

  let scanner: 'idle' | 'scanning' | 'ok' | 'degraded' | 'stale' = 'idle';
  if (isScanning()) scanner = 'scanning';
  else if (!lastScanAt) scanner = 'idle';
  else if (ageSeconds !== null && ageSeconds > staleAfter) scanner = 'stale';
  else scanner = job?.status === 'ok' ? 'ok' : 'degraded';

  const gaps = db
    .prepare(
      `WITH latest AS (SELECT * FROM (SELECT coverage, confounded FROM token_scores ORDER BY scored_at DESC LIMIT 1))
       SELECT coverage FROM latest`,
    )
    .get() as { coverage: number } | undefined;

  return {
    mode: settings.trading_mode,
    liveTradingEnabled: settings.live_trading_enabled === true,
    paused,
    agentStatus: paused ? 'paused' : scanner === 'stale' ? 'blocked: stale data' : 'running',
    scanner,
    execution: paused ? 'paused' : 'paper',
    lastScanAt,
    scanAgeSeconds: ageSeconds,
    scanIntervalSeconds: Number(settings.scan_interval_seconds ?? 300),
    job,
    uptimeSeconds: Math.round(process.uptime()),
    version: API_VERSION,
    phase: 5,
    rpcCooldowns: rpcCooldowns(),
    dataCoverage: gaps?.coverage ?? null,
    notes: [
      'Phase 3: Jupiter execution path (quote → sign → send → confirm → verify → reconcile) with an isolated signer.',
      'Release build — verified backups and deployment docs.',
      'DEX AI 2.0: a PAPER|LIVE switch on the session ticket. Paper is the default; live trading starts only from that ticket, one real-money confirmation and the wallet password, and nothing trades real SOL without a running live session. It has not yet been proven with real money (docs/LIVE-TEST.md).',
    ],
  };
}

export function safeJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
