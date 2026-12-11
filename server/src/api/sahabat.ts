/**
 * Sahabat API (DEX AI 2.0): the friendly plain-English surface the dashboard
 * reads. Everything here is derived from rows the engine already wrote —
 * ledgers, positions, trades, shadow candidates, provider usage — so the
 * sentences can be warm without ever inventing a number. Mounted behind the
 * existing owner auth like every other /api router.
 *
 * The stream is server-sent events: the same home payload, pushed when it
 * actually changes (checked every two seconds against the database, which the
 * 10-second mark refresh keeps moving), with a comment heartbeat every 15
 * seconds so proxies and browsers keep the line open.
 */
import express from 'express';
import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import type { Logger } from '../lib/logger.js';
import { displayPaperSessionId, equityState } from '../portfolio/accounting.js';
import { paperRunState } from '../trading/paper-session.js';
import { activeSessionConfig, parseStrategyConfig } from '../trading/session-strategies.js';
import { readSeason } from '../scanner/season.js';
import { shadowSummary } from '../scanner/shadow.js';
import { LANE_LABELS, type Lane } from '../ai-brain/lanes.js';
import { P6_MAX_HOLD_MINUTES, SCORE_MAX_HOLD_MINUTES } from '../positions/lifecycle.js';
import { tradingBlock } from '../safety/breakers.js';
import { dayStartIso, monthStartIso, usageSince } from '../intelligence/guard-common.js';
import { configuredTimeZone, localDayStart } from '../lib/timezone.js';
import { ownSolanaRpcConfigured } from '../config/env.js';
import { fillBlockPhrase, legacyFillBlocks, parseFillBlock, type FillBlock } from '../execution/fill-block.js';

const round2 = (v: number): number => Math.round(v * 100) / 100;

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
/**
 * The DexScreener page for a coin, from data we actually hold — never invented:
 * the stored pair URL when it really is a DexScreener Solana URL, else the pair
 * page derived from the stored pair address, else the token page from the mint.
 * Anything that is not a plausible Solana address gets no link at all.
 */
export function dexscreenerUrl(input: { mint: string; pairAddress?: string | null; storedUrl?: string | null }): string | null {
  const stored = input.storedUrl?.trim();
  if (stored && /^https:\/\/dexscreener\.com\/solana\/[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(stored)) return stored;
  if (input.pairAddress && BASE58.test(input.pairAddress)) return `https://dexscreener.com/solana/${input.pairAddress}`;
  if (BASE58.test(input.mint)) return `https://dexscreener.com/solana/${input.mint}`;
  return null;
}

export const HUNTERS = [
  { key: 'new_token', name: 'New Token Hunter' },
  { key: 'momentum', name: 'Momentum Hunter' },
  { key: 'p6', name: 'P6 Fast Hunter' },
] as const;

export const strategyName = (key: string | null): string =>
  HUNTERS.find((h) => h.key === key)?.name ?? (key ?? 'No strategy');
export const laneLabel = (lane: string | null): string | null =>
  lane && lane in LANE_LABELS ? LANE_LABELS[lane as Lane] : null;


interface PositionLite {
  id: number; token_mint: string; symbol: string | null; strategy_key: string | null;
  lane: string | null; signals_json: string | null; opened_at: string; closed_at: string | null;
  entry_price: number; entry_amount_usd: number; qty_remaining: number; cost_basis_usd: number;
  take_profit_pct: number; stop_loss_pct: number; trailing_stop_pct: number;
  last_price: number | null; high_water_price: number | null; realized_pnl_usd: number; exit_reason: string | null; session_id: string | null;
  image_url: string | null; pair_address: string; pair_url: string | null;
}

/**
 * The coin's logo, exactly as the scanner already stored it in
 * tokens.image_url (DexScreener info.imageUrl or the token-profile icon) —
 * this router never calls a provider for a picture. Only https is handed to
 * the dashboard: the page CSP allows https images only, and anything else
 * (an old http URL, a bare id, junk) is better served by the client's
 * initial badge than by a broken image.
 */
export const logoUrl = (raw: string | null | undefined): string | null =>
  raw && /^https:\/\/[^\s]+$/i.test(raw.trim()) ? raw.trim() : null;

const signalsOf = (row: PositionLite): Record<string, unknown> => {
  try {
    return row.signals_json ? (JSON.parse(row.signals_json) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const storyOf = (row: PositionLite): string => {
  const story = signalsOf(row).story;
  if (typeof story === 'string' && story.length > 0) return story;
  return `${row.symbol ?? row.token_mint.slice(0, 6)} held by ${strategyName(row.strategy_key)}` +
    `${row.lane ? ` via the ${laneLabel(row.lane) ?? row.lane} lane` : ', from before lanes were recorded'}.`;
};

const money = (v: number): string => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;

export function sahabatHome(db: Db, now = new Date()) {
  const settings = getSettings(db);
  const running = paperRunState(db) === 'running';
  const liveRunning = Boolean(db.prepare(`SELECT id FROM live_sessions WHERE status = 'running' LIMIT 1`).get());
  const paused = settings.system_paused === true;
  const sessionId = displayPaperSessionId(db);
  const state = sessionId ? equityState(db, 'paper', sessionId) : null;
  const season = readSeason(db);
  const dayStart = localDayStart(now).toISOString();

  const open = db
    .prepare(
      `SELECT p.*, t.image_url AS image_url, tp.url AS pair_url FROM positions p
         LEFT JOIN tokens t ON t.mint = p.token_mint
         LEFT JOIN token_pairs tp ON tp.pair_address = p.pair_address
        WHERE p.mode = 'paper' AND p.state = 'open' ORDER BY p.opened_at DESC`,
    )
    .all() as PositionLite[];
  const closedToday = db
    .prepare(
      `SELECT strategy_key, COUNT(*) AS n,
              COALESCE(SUM(CASE WHEN realized_pnl_usd > 0 THEN 1 ELSE 0 END), 0) AS wins,
              COALESCE(SUM(realized_pnl_usd), 0) AS pnl
         FROM positions
        WHERE mode = 'paper' AND state = 'closed' AND closed_at >= ?
          ${sessionId ? 'AND session_id = ?' : ''}
        GROUP BY strategy_key`,
    )
    .all(...(sessionId ? [dayStart, sessionId] : [dayStart])) as { strategy_key: string | null; n: number; wins: number; pnl: number }[];
  const todayByKey = new Map(closedToday.map((r) => [r.strategy_key ?? '', r]));
  const todayPnl = round2(closedToday.reduce((s, r) => s + r.pnl, 0));

  const config = activeSessionConfig(db)?.config
    ?? (sessionId
      ? parseStrategyConfig((db.prepare(`SELECT strategy_config_json FROM paper_sessions WHERE id = ?`).get(sessionId) as { strategy_config_json: string | null } | undefined)?.strategy_config_json)
      : null);
  const enabledKeys = new Set((config ?? []).map((c) => c.key));

  const hunters = HUNTERS.map((h) => {
    const today = todayByKey.get(h.key);
    return {
      key: h.key,
      name: h.name,
      enabled: running && enabledKeys.has(h.key),
      todayPnl: round2(today?.pnl ?? 0),
      openCount: open.filter((p) => p.strategy_key === h.key && (!sessionId || p.session_id === sessionId)).length,
      closedToday: today?.n ?? 0,
      winsToday: today?.wins ?? 0,
    };
  });

  const positions = open.map((p) => {
    const signals = signalsOf(p);
    const value = p.last_price !== null ? round2(p.qty_remaining * p.last_price) : null;
    const ageMinutes = (now.getTime() - Date.parse(p.opened_at)) / 60_000;
    const limit = p.lane === 'p6' ? P6_MAX_HOLD_MINUTES : p.lane ? SCORE_MAX_HOLD_MINUTES : null;
    return {
      id: p.id,
      symbol: p.symbol,
      mint: p.token_mint,
      dexscreenerUrl: dexscreenerUrl({ mint: p.token_mint, pairAddress: p.pair_address, storedUrl: p.pair_url }),
      imageUrl: logoUrl(p.image_url),
      strategy: p.strategy_key,
      strategyName: strategyName(p.strategy_key),
      lane: p.lane,
      laneLabel: laneLabel(p.lane),
      story: storyOf(p),
      entryUsd: round2(p.entry_amount_usd),
      valueUsd: value,
      pnlUsd: value === null ? null : round2(value - p.cost_basis_usd),
      pnlPct: p.last_price !== null && p.entry_price > 0
        ? Math.round(((p.last_price - p.entry_price) / p.entry_price) * 10_000) / 100
        : null,
      openedAt: p.opened_at,
      // The peak the trailing stop actually trails, for the TP/SL bar.
      entryPrice: p.entry_price,
      highWaterPrice: p.high_water_price,
      takeProfitPct: p.take_profit_pct,
      stopLossPct: p.stop_loss_pct,
      trailingPct: p.trailing_stop_pct,
      timeLeftMinutes: limit === null ? null : Math.max(0, Math.round(limit - ageMinutes)),
      // The whole allowance too, so the card can draw time left as a bar
      // (P6's hour especially) without copying lifecycle numbers client-side.
      holdLimitMinutes: limit,
      pattern: typeof signals.pattern === 'string' ? signals.pattern : null,
      score: typeof signals.score === 'number' ? signals.score : null,
    };
  });

  const block = tradingBlock(db);
  const lastScan = db.prepare(`SELECT value_json FROM job_state WHERE key = 'scanner'`).get() as { value_json: string } | undefined;
  let lastScanAt: string | null = null;
  try {
    lastScanAt = (JSON.parse(lastScan?.value_json ?? '{}') as { lastScanAt?: string }).lastScanAt ?? null;
  } catch { /* a broken job row only costs the idle line its detail */ }

  let idleReason: string | null = null;
  if (liveRunning && !running) idleReason = 'A LIVE session is running with real SOL; this Brain is the same hunters thinking.';
  else   if (paused) idleReason = 'You paused the engine; open positions are still guarded by their brakes.';
  else if (!running) idleReason = 'No session is running yet. Start a session from the ticket when you are ready.';
  else if (block.blocked) idleReason = `A technical guard is holding back new buys (${block.reasons.map((r) => r.key).join(', ')}); the position brakes are still working.`;
  else if (positions.length === 0) {
    idleReason = season.caution
      ? 'Caution season: the Trial lane is closed, so the engine is only waiting for an Elite candidate or a clean P6 entry.'
      : `No coin has passed every gate yet${lastScanAt ? ` since the last scan at ${new Date(lastScanAt).toLocaleTimeString('en-US', { timeZone: configuredTimeZone(), hour: '2-digit', minute: '2-digit' })} ${configuredTimeZone()}` : ''}; rejected coins are still recorded in shadow mode.`;
  }

  const sessionPnl = state ? round2(state.equityUsd - state.startingCapitalUsd) : null;
  const active = hunters.filter((h) => h.enabled).map((h) => h.name);
  const sentence = !running
    ? state
      ? `The engine is resting. The last session left ${money(state.equityUsd)} from ${money(state.startingCapitalUsd)}${positions.length ? `, with ${positions.length} position${positions.length === 1 ? '' : 's'} still open` : ''}.`
      : 'The engine is resting, and no session has ever run yet.'
    : positions.length === 0
      ? `${active.length ? active.join(', ') : 'The engine'} ${active.length > 1 ? 'are' : 'is'} hunting while the market season is ${season.label.toLowerCase()}; nothing caught yet, balance ${state ? money(state.equityUsd) : 'not read yet'}.`
      : `The engine is holding ${positions.length} position${positions.length === 1 ? '' : 's'} while the market season is ${season.label.toLowerCase()}, balance ${state ? money(state.equityUsd) : 'not read yet'} (${sessionPnl !== null && sessionPnl >= 0 ? '+' : ''}${sessionPnl !== null ? money(sessionPnl) : ''} this session, ${todayPnl >= 0 ? '+' : ''}${money(todayPnl)} today).`;

  return {
    updatedAt: now.toISOString(),
    running: running || liveRunning,
    liveRunning,
    // Boolean only, by contract: the RPC URL carries a key and never ships.
    rpcConfigured: ownSolanaRpcConfigured(),
    paused,
    sentence,
    idleReason,
    equity: state?.equityUsd ?? null,
    startingEquity: state?.startingCapitalUsd ?? null,
    sessionPnl,
    todayPnl,
    cash: state?.cashUsd ?? null,
    season: { label: season.label, solChangeH24: season.solChangeH24, caution: season.caution },
    hunters,
    positions,
  };
}

export function sahabatCatatan(db: Db, now = new Date()) {
  const weekStart = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const weekly = (db
    .prepare(
      `SELECT strategy_key, lane, COUNT(*) AS trades,
              COALESCE(SUM(CASE WHEN realized_pnl_usd > 0 THEN 1 ELSE 0 END), 0) AS wins,
              COALESCE(SUM(realized_pnl_usd), 0) AS pnl
         FROM positions
        WHERE mode = 'paper' AND state = 'closed' AND closed_at >= ?
        GROUP BY strategy_key, lane
        ORDER BY strategy_key, lane`,
    )
    .all(weekStart) as { strategy_key: string | null; lane: string | null; trades: number; wins: number; pnl: number }[])
    .map((r) => ({
      strategy: r.strategy_key,
      strategyName: strategyName(r.strategy_key),
      lane: r.lane,
      laneLabel: laneLabel(r.lane),
      trades: r.trades,
      wins: r.wins,
      winRate: r.trades > 0 ? Math.round((r.wins / r.trades) * 10_000) / 100 : 0,
      pnlUsd: round2(r.pnl),
    }));

  const closed = (db
    .prepare(
      `SELECT p.*, t.image_url AS image_url, tp.url AS pair_url FROM positions p
         LEFT JOIN tokens t ON t.mint = p.token_mint
         LEFT JOIN token_pairs tp ON tp.pair_address = p.pair_address
        WHERE p.mode = 'paper' AND p.state = 'closed' ORDER BY p.closed_at DESC LIMIT 30`,
    )
    .all() as PositionLite[]).map((p) => ({
    id: p.id,
    symbol: p.symbol,
    mint: p.token_mint,
    dexscreenerUrl: dexscreenerUrl({ mint: p.token_mint, pairAddress: p.pair_address, storedUrl: p.pair_url }),
    imageUrl: logoUrl(p.image_url),
    strategy: p.strategy_key,
    strategyName: strategyName(p.strategy_key),
    lane: p.lane,
    laneLabel: laneLabel(p.lane),
    story: storyOf(p),
    pnlUsd: round2(p.realized_pnl_usd),
    pnlPct: p.entry_amount_usd > 0 ? Math.round((p.realized_pnl_usd / p.entry_amount_usd) * 10_000) / 100 : null,
    exitReason: p.exit_reason,
    closedAt: p.closed_at,
  }));

  const notes: Record<string, string> = {
    rugcheck: 'No key, about 1 call per second, cached per mint. Also the holder source when no own RPC answers.',
    solana_tracker: `Only score-lane candidates that pass every gate; budget of ${Number(process.env.SOLANA_TRACKER_MONTHLY_BUDGET ?? 2_500)} per month.`,
    monid: `X narrative, recorded only and never a gate; budget of ${Number(process.env.MONID_DAILY_BUDGET ?? 20)} calls per day.`,
  };
  const usage = Object.keys(notes).map((provider) => ({
    provider,
    callsToday: usageSince(db, provider, dayStartIso(now)),
    callsMonth: usageSince(db, provider, monthStartIso(now)),
    note: notes[provider]!,
  }));

  return { weekly, closed, shadow: shadowSummary(db, 7, now), usage };
}

/* ------------------------------------------------------------------ Brain --
 * The brain page: the same rows the engine already wrote, read back as a
 * living stream instead of the old crowded table. Read-only, like everything
 * in this router — no gate, number, or setting is touched here.
 *
 * Where each piece honestly comes from:
 *   - Score-lane checks are ai_decisions rows (one per coin per scan, with
 *     the behaviour reading in market_json and, for candidates that reached
 *     the 2.0 gates, the lane/guard bundle in signals_json).
 *   - P6 only writes a decision when it buys; its refusals live in
 *     shadow_candidates (reason 'p6_*', kept once per coin+reason per six
 *     hours), so the funnel and stream fold those in and the page says so.
 *   - "Bought" is paper positions actually opened, never an intention.
 * The funnel counts checks today in the operator timezone, not distinct coins: a coin looked
 * at in three scans was thought about three times, and the page labels it
 * that way. Stages nest by construction — a coin with a lane or a position
 * necessarily passed the behaviour screen, even on rows written before the
 * behaviour reading was recorded.
 */

interface DecisionRow {
  id: number; created_at: string; token_mint: string; symbol: string | null;
  action: string; status: string; token_score: number | null; strategy_key: string | null;
  lane: string | null; signals_json: string | null; market_json: string | null;
  reasoning: string; has_position: number; image_url: string | null; pair_address: string | null; pair_url: string | null;
  fill_block_json: string | null;
}

const parseJson = (raw: string | null): Record<string, unknown> => {
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const asStr = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** One tidy sentence: capital first letter, full stop at the end, never a wall. */
function oneSentence(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 'The engine left no note on this one.';
  const cut = clean.length > 280 ? `${clean.slice(0, 277).trimEnd()}…` : clean;
  const capped = cut.charAt(0).toUpperCase() + cut.slice(1);
  return /[.!?…]$/.test(capped) ? capped : `${capped}.`;
}

/** A failed first-stack gate, in words a person would use. */
function checkPhrase(step: string, detail: string, score: number | null): string {
  if (step.includes('Market data')) return 'its market data was incomplete';
  if (step.includes('Security')) return `the security check said no (${detail.split(';')[0]!.trim()})`;
  if (step.includes('Liquidity')) return `liquidity was too thin (${detail})`;
  if (step.includes('Quantitative')) return score !== null ? `the score was only ${Math.round(score)}` : 'the score was too weak';
  if (step.includes('Strategy')) return 'no hunter claimed the setup';
  if (step.includes('net edge')) return 'the expected move did not cover fees and slippage';
  if (step.includes('Risk/reward')) return 'the risk level was too high';
  if (step.includes('completeness')) return 'too much of its data was missing to trust';
  if (step.includes('Capital')) return 'there was no free capital inside the limits';
  if (step.includes('Duplicate')) return 'we already hold this coin';
  if (step.includes('System state')) return 'the engine was paused';
  if (step.includes('slots')) return 'all position slots were full';
  if (step.includes('intel_conflict')) return 'two data sources disagreed about its price or liquidity';
  return detail || step.toLowerCase();
}

export type BrainVerdict = 'bought' | 'through' | 'watching' | 'turned_away';

function decisionVerdict(row: DecisionRow): BrainVerdict {
  if (row.has_position) return 'bought';
  if (row.action === 'BUY') return 'through';
  if (row.action === 'REJECT' || row.status === 'blocked') return 'turned_away';
  return 'watching';
}

function decisionReason(row: DecisionRow, signals: Record<string, unknown>, market: Record<string, unknown>, verdict: BrainVerdict, block: FillBlock | null): string {
  const story = asStr(signals.story);
  if (verdict === 'through') {
    // The exact refusal, with its numbers — or the honest admission that
    // this row never recorded one. Never the old list of possibilities.
    const exact = block
      ? `it cleared every gate, but ${fillBlockPhrase(block)}`
      : 'it cleared every gate, but no position was opened and the exact reason was not recorded at the time';
    const withStory = story ? `${story.replace(/\.$/, '')} — ${exact}` : null;
    // The refusal is the point of the sentence: a long story steps aside
    // rather than letting the 280-character tidy-up cut the numbers off.
    return oneSentence(withStory && withStory.length <= 280 ? withStory : exact);
  }
  if (verdict === 'bought' && story) return oneSentence(story);
  // The 2.0 lane/guard refusal already carries a plain-English reason.
  if (asStr(signals.refusal)) return oneSentence(row.reasoning.replace(/^Gate 2\.0 rejected it:\s*/i, ''));
  if (row.reasoning.startsWith('Chart gate')) {
    return oneSentence(`The chart gate held it back — ${row.reasoning.split(' Existing strategy')[0]!.replace(/^Chart gate [^:]+:\s*/, '')}`);
  }
  if (row.reasoning.includes('is not selected for this paper session')) {
    return 'Its hunter is not ticked for this session, so no order was placed.';
  }
  const checks = Array.isArray(market.checks) ? market.checks.map(asRecord) : [];
  const failed = checks.filter((c) => c.passed === false);
  if (failed.length) {
    const phrases = failed.slice(0, 2).map((c) => checkPhrase(String(c.step ?? ''), String(c.detail ?? ''), row.token_score));
    const lead = verdict === 'watching' ? 'Not yet' : 'Turned away';
    return oneSentence(`${lead} because ${phrases.join(' and ')}${failed.length > 2 ? ', among other things' : ''}`);
  }
  if (verdict === 'bought') return 'Bought before the brain started keeping stories; the position card has what is known.';
  return oneSentence(row.reasoning.split('. ')[0] ?? row.reasoning);
}

function brainItem(row: DecisionRow, legacy: Map<number, FillBlock> = new Map()) {
  const signals = parseJson(row.signals_json);
  const market = parseJson(row.market_json);
  const behaviour = asRecord(market.behaviour);
  const verdict = decisionVerdict(row);
  const block = verdict === 'through' ? (parseFillBlock(row.fill_block_json) ?? legacy.get(row.id) ?? null) : null;
  const rug = asRecord(signals.rugcheck);
  const tracker = asRecord(signals.solanaTracker);
  const narrative = asRecord(signals.narrative);
  return {
    id: `d-${row.id}`,
    at: row.created_at,
    symbol: row.symbol,
    mint: row.token_mint,
    dexscreenerUrl: dexscreenerUrl({ mint: row.token_mint, pairAddress: row.pair_address, storedUrl: row.pair_url }),
    imageUrl: logoUrl(row.image_url),
    strategy: row.strategy_key,
    strategyName: row.strategy_key ? strategyName(row.strategy_key) : null,
    score: row.token_score,
    pattern: asStr(signals.pattern) ?? asStr(behaviour.pattern),
    lane: row.lane,
    laneLabel: laneLabel(row.lane),
    verdict,
    reason: decisionReason(row, signals, market, verdict, block),
    fillBlock: block,
    pressureScore: asNum(signals.pressureScore) ?? asNum(behaviour.pressureScore),
    buyRatioH1: asNum(asRecord(signals.buyRatios).h1) ?? asNum(asRecord(behaviour.buyRatios).h1),
    liquidityUsd: asNum(market.liquidityUsd) ?? asNum(signals.liquidityUsd),
    chgH1: asNum(market.chgH1),
    guards: {
      rugcheck: asStr(rug.state),
      solanaTracker: asStr(tracker.state),
      narrativeMentions: asNum(narrative.mentions),
    },
  };
}

type BrainItem = ReturnType<typeof brainItem>;

interface FunnelStage { looked: number; behaviour: number; guards: number; bought: number }
const emptyFunnel = (): FunnelStage => ({ looked: 0, behaviour: 0, guards: 0, bought: 0 });

export function sahabatBrain(db: Db, now = new Date()) {
  const home = sahabatHome(db, now);
  const settings = getSettings(db);
  const season = readSeason(db);
  const dayStart = localDayStart(now).toISOString();
  const threshold = Number(settings.buy_score_threshold ?? 72);

  // --- Today's funnel -------------------------------------------------------
  const jx = (col: string, path: string) => `(CASE WHEN json_valid(${col}) THEN json_extract(${col}, '${path}') END)`;
  const patternExpr = `COALESCE(${jx('signals_json', '$.pattern')}, ${jx('market_json', '$.behaviour.pattern')})`;
  const washExpr = `COALESCE(${jx('signals_json', '$.wash.suspected')}, ${jx('market_json', '$.behaviour.wash.suspected')}, 0)`;
  const hasPosition = `EXISTS (SELECT 1 FROM positions p WHERE p.decision_id = ai_decisions.id AND p.mode = 'paper')`;
  const behaviourOk = `(${patternExpr} IS NOT NULL AND ${patternExpr} NOT IN ('DISTRIBUSI', 'EXHAUSTION') AND ${washExpr} = 0)`;
  const decisionFunnel = db
    .prepare(
      `SELECT strategy_key, COUNT(*) AS looked,
              COALESCE(SUM(CASE WHEN ${behaviourOk} OR lane IS NOT NULL OR ${hasPosition} THEN 1 ELSE 0 END), 0) AS behaviour,
              COALESCE(SUM(CASE WHEN lane IS NOT NULL OR ${hasPosition} THEN 1 ELSE 0 END), 0) AS guards
         FROM ai_decisions WHERE created_at >= ? GROUP BY strategy_key`,
    )
    .all(dayStart) as { strategy_key: string | null; looked: number; behaviour: number; guards: number }[];
  // P6 refusals: shadow rows only, once per coin+reason per six hours. The
  // ones stopped by the entry rules or the guard had already passed behaviour.
  const p6Shadow = db
    .prepare(
      `SELECT COUNT(*) AS looked,
              COALESCE(SUM(CASE WHEN reason NOT IN ('p6_veto_pola', 'p6_wash_trading') THEN 1 ELSE 0 END), 0) AS behaviour
         FROM shadow_candidates WHERE created_at >= ? AND substr(reason, 1, 3) = 'p6_'`,
    )
    .get(dayStart) as { looked: number; behaviour: number };
  const boughtRows = db
    .prepare(
      `SELECT strategy_key, COUNT(*) AS n FROM positions
        WHERE mode = 'paper' AND opened_at >= ? GROUP BY strategy_key`,
    )
    .all(dayStart) as { strategy_key: string | null; n: number }[];

  const funnel = emptyFunnel();
  const perHunter = new Map<string, FunnelStage>(HUNTERS.map((h) => [h.key, emptyFunnel()]));
  let unattributed = 0;
  for (const row of decisionFunnel) {
    funnel.looked += row.looked; funnel.behaviour += row.behaviour; funnel.guards += row.guards;
    const bucket = row.strategy_key ? perHunter.get(row.strategy_key) : undefined;
    if (bucket) { bucket.looked += row.looked; bucket.behaviour += row.behaviour; bucket.guards += row.guards; }
    else unattributed += row.looked;
  }
  funnel.looked += p6Shadow.looked; funnel.behaviour += p6Shadow.behaviour;
  const p6Bucket = perHunter.get('p6')!;
  p6Bucket.looked += p6Shadow.looked; p6Bucket.behaviour += p6Shadow.behaviour;
  for (const row of boughtRows) {
    funnel.bought += row.n;
    const bucket = row.strategy_key ? perHunter.get(row.strategy_key) : undefined;
    if (bucket) bucket.bought += row.n;
  }

  // --- The living stream ----------------------------------------------------
  const decisionSelect = `SELECT d.id, d.created_at, d.token_mint, d.pair_address, d.symbol, d.action, d.status,
      d.token_score, d.strategy_key, d.lane, d.signals_json, d.market_json, d.reasoning, d.fill_block_json,
      t.image_url AS image_url, tp.url AS pair_url,
      EXISTS (SELECT 1 FROM positions p WHERE p.decision_id = d.id AND p.mode IN ('paper','live')) AS has_position
    FROM ai_decisions d LEFT JOIN tokens t ON t.mint = d.token_mint
    LEFT JOIN token_pairs tp ON tp.pair_address = d.pair_address`;
  // Pre-016 rows: the exact refusal may still sit on their blocked orders
  // row. One batched read for the rows that need it, never per item.
  const items = (rows: DecisionRow[]) => {
    const need = rows.filter((r) => decisionVerdict(r) === 'through' && !parseFillBlock(r.fill_block_json));
    const legacy = legacyFillBlocks(db, need);
    return rows.map((r) => brainItem(r, legacy));
  };
  const recent = items(db
    .prepare(`${decisionSelect} ORDER BY d.created_at DESC, d.id DESC LIMIT 48`)
    .all() as DecisionRow[]);
  const p6Refusals = (db
    .prepare(
      `SELECT s.id, s.created_at, s.token_mint, s.pair_address, s.symbol, s.reason, s.signals_json,
              t.image_url AS image_url
         FROM shadow_candidates s LEFT JOIN tokens t ON t.mint = s.token_mint
        WHERE substr(s.reason, 1, 3) = 'p6_' ORDER BY s.created_at DESC, s.id DESC LIMIT 16`,
    )
    .all() as { id: number; created_at: string; token_mint: string; pair_address: string | null; symbol: string | null; reason: string; signals_json: string | null; image_url: string | null }[])
    .map((row): BrainItem => {
      const signals = parseJson(row.signals_json);
      return {
        id: `s-${row.id}`,
        at: row.created_at,
        symbol: row.symbol,
        mint: row.token_mint,
        dexscreenerUrl: dexscreenerUrl({ mint: row.token_mint, pairAddress: row.pair_address }),
        imageUrl: logoUrl(row.image_url),
        strategy: 'p6',
        strategyName: strategyName('p6'),
        score: null,
        pattern: asStr(signals.pattern),
        lane: null,
        laneLabel: null,
        verdict: 'turned_away',
        reason: oneSentence(asStr(signals.reason) ?? 'The P6 entry rules said no.'),
        fillBlock: null,
        pressureScore: asNum(signals.pressureScore),
        buyRatioH1: asNum(asRecord(signals.buyRatios).h1),
        liquidityUsd: asNum(signals.liquidityUsd),
        chgH1: null,
        guards: { rugcheck: asStr(asRecord(signals.rugcheck).state), solanaTracker: null, narrativeMentions: null },
      };
    });
  const stream = [...recent, ...p6Refusals]
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
    .slice(0, 44);

  // --- Closest to the door --------------------------------------------------
  // The highest scores among the latest check of each coin in the last day
  // (or the most recent checks there are, when the engine has been resting),
  // leaving out coins already held. P6 has no score, so it never queues here.
  const watchlistQuery = (since: string | null) => db
    .prepare(
      `WITH latest AS (
         SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d.token_mint ORDER BY d.created_at DESC, d.id DESC) AS rn
           FROM ai_decisions d
          WHERE d.token_score IS NOT NULL
            ${since
              ? 'AND d.created_at >= ?'
              : 'AND d.id IN (SELECT id FROM ai_decisions WHERE token_score IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 600)'}
       )
       SELECT latest.id, latest.created_at, latest.token_mint, latest.pair_address, latest.symbol, latest.action,
              latest.status, latest.token_score, latest.strategy_key, latest.lane,
              latest.signals_json, latest.market_json, latest.reasoning, latest.fill_block_json,
              t.image_url AS image_url, tp.url AS pair_url,
              EXISTS (SELECT 1 FROM positions p WHERE p.decision_id = latest.id AND p.mode IN ('paper','live')) AS has_position
         FROM latest LEFT JOIN tokens t ON t.mint = latest.token_mint
         LEFT JOIN token_pairs tp ON tp.pair_address = latest.pair_address
        WHERE latest.rn = 1
          AND latest.token_mint NOT IN (SELECT token_mint FROM positions WHERE mode = 'paper' AND state = 'open')
        ORDER BY latest.token_score DESC, latest.created_at DESC LIMIT 6`,
    )
    .all(...(since ? [since] : [])) as DecisionRow[];
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const watched = watchlistQuery(dayAgo);
  const watchlist = items(watched.length ? watched : watchlistQuery(null));

  // --- Scan rhythm ----------------------------------------------------------
  const jobRow = (key: string) =>
    parseJson((db.prepare(`SELECT value_json FROM job_state WHERE key = ?`).get(key) as { value_json: string } | undefined)?.value_json ?? null);
  const scan = jobRow('scanner');
  const scheduler = jobRow('scheduler');
  const scanDecisions = asRecord(scan.decisions);
  const lastP6 = db
    .prepare(
      `SELECT MAX(at) AS at FROM (
         SELECT MAX(created_at) AS at FROM ai_decisions WHERE strategy_key = 'p6'
         UNION ALL
         SELECT MAX(created_at) AS at FROM shadow_candidates WHERE substr(reason, 1, 3) = 'p6_'
       )`,
    )
    .get() as { at: string | null };
  const unpricedRaw = asRecord(scan.unpriced);
  const unpriced = asNum(unpricedRaw.noPair) === null && asNum(unpricedRaw.unusable) === null
    ? null
    : { noPair: asNum(unpricedRaw.noPair) ?? 0, unusable: asNum(unpricedRaw.unusable) ?? 0 };
  const unpricedTotal = unpriced ? unpriced.noPair + unpriced.unusable : 0;
  const pricedNote = !unpriced || unpricedTotal === 0
    ? null
    : `${unpricedTotal} discovered coin${unpricedTotal === 1 ? '' : 's'} had no fresh price to judge: ` +
      [
        unpriced.noPair ? `${unpriced.noPair} came back with no Solana pair at all` : null,
        unpriced.unusable ? `${unpriced.unusable} had a pair without a usable price or liquidity` : null,
      ].filter(Boolean).join(', ') + '.';
  const shadowToday = (db
    .prepare(`SELECT COUNT(*) AS n FROM shadow_candidates WHERE created_at >= ?`)
    .get(dayStart) as { n: number }).n;

  return {
    updatedAt: now.toISOString(),
    running: home.running,
    rpcConfigured: home.rpcConfigured,
    paused: home.paused,
    idleReason: home.idleReason,
    season: { label: season.label, solChangeH24: season.solChangeH24, caution: season.caution, checkedAt: season.checkedAt },
    hunters: home.hunters,
    thresholds: { elite: threshold, trialFloor: threshold - 4 },
    scan: {
      lastScanAt: asStr(scan.lastScanAt),
      nextScanAt: asStr(scheduler.nextScanAt),
      intervalSeconds: Number(settings.scan_interval_seconds ?? 300),
      status: asStr(scan.status),
      discovered: asNum(scan.discovered),
      priced: asNum(scan.priced),
      unpriced,
      pricedNote,
      scored: asNum(scan.scored),
      decisions: {
        buy: asNum(scanDecisions.buy) ?? 0,
        wait: asNum(scanDecisions.wait) ?? 0,
        reject: asNum(scanDecisions.reject) ?? 0,
      },
      lastP6At: lastP6.at,
    },
    funnel: {
      ...funnel,
      unattributed,
      hunters: HUNTERS.map((h) => ({ key: h.key, name: h.name, ...perHunter.get(h.key)! })),
      note:
        `Checks since midnight ${configuredTimeZone()}, not distinct coins — a coin seen in three scans was thought about three times. ` +
        'P6 refusals are kept once per coin and reason per six hours, so its first step is a floor, not a census. ' +
        'The guards are only called for candidates that passed every free filter, which is why that step is small.',
    },
    stream,
    watchlist,
    shadow: { ...shadowSummary(db, 7, now), today: shadowToday },
  };
}

export function createSahabatRouter({ db, logger }: { db: Db; logger: Logger }): express.Router {
  const router = express.Router();

  router.get('/sahabat/home', (_req, res) => {
    res.json(sahabatHome(db));
  });

  router.get('/sahabat/catatan', (_req, res) => {
    res.json(sahabatCatatan(db));
  });

  // Brain: read-only, behind the same owner auth as the rest of /api.
  router.get('/sahabat/brain', (_req, res) => {
    res.json(sahabatBrain(db));
  });

  router.get('/sahabat/stream', (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let lastSent = '';
    const push = (force = false) => {
      try {
        const payload = sahabatHome(db);
        // updatedAt moves every check; compare the rest so "changed" means changed.
        const { updatedAt: _at, ...rest } = payload;
        const fingerprint = JSON.stringify(rest);
        if (!force && fingerprint === lastSent) return;
        lastSent = fingerprint;
        res.write(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch (err) {
        logger.warn('sahabat', 'Stream payload failed', { error: String(err) });
      }
    };
    push(true);
    const poll = setInterval(() => push(), 2_000);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
    poll.unref?.();
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(poll);
      clearInterval(heartbeat);
    });
  });

  return router;
}
