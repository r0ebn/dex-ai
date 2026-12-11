/**
 * P6, the fast hunter (DEX AI 2.0). Rules written from the owner's playbook
 * contract, in our own code: a 45-60 second loop while a session runs with P6
 * ticked, looking only at pairs younger than six hours whose newest completed
 * 5-minute bar closed with real volume and real momentum, entered inside 150
 * seconds of that close or not at all.
 *
 * Candles come from the chart engine's existing GeckoTerminal-first source, so
 * the shared rate budget is honoured rather than doubled; each tick examines at
 * most a handful of pre-filtered pairs. A websocket RPC feed was considered and
 * deliberately not built: the 150-second window is wide enough for a 50-second
 * loop, and a socket would add a second market-data path to keep honest.
 *
 * Guards are not optional here: liquidity at least $25k, a clean RugCheck
 * report (an RPC fallback is not enough for a coin this young), distribution
 * and wash vetoes, a 30-minute mint cooldown, and a 60-minute pause after
 * three losses in a row. Exits live in the position lifecycle: the ticket's
 * TP/SL/trailing plus the 10-minute dead-exit, the 60-minute hold limit and
 * the liquidity brake.
 */
import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import type { Logger } from '../lib/logger.js';
import type { DexScreenerClient } from '../market-data/dexscreener.js';
import { isLikelyMint } from '../market-data/dexscreener.js';
import { pickBestPair, type NormalizedPair } from '../market-data/normalize.js';
import type { Candle } from '../chart/types.js';
import { completedOnly } from '../chart/timeframes.js';
import { createOhlcvSource } from '../chart/source.js';
import { createCandleStore } from '../chart/store.js';
import { analyseBehaviour, patternLabel, VETO_PATTERNS, type Behaviour } from '../scanner/behavior.js';
import { readSeason } from '../scanner/season.js';
import { recordShadow } from '../scanner/shadow.js';
import { COOLDOWN_MINUTES, inCooldown } from '../ai-brain/lanes.js';
import { createRugCheckClient, type RugCheckClient } from '../intelligence/rugcheck.js';
import { executePaperBuy } from '../execution/paper.js';
import { createJupiterClient, type JupiterClient } from '../execution/jupiter.js';
import { activeSessionId, paperTradingEnabled } from '../trading/paper-session.js';
import { activeStrategyKeys, lastClosedAt, strategyOpenCount, ticketSettingsFor } from '../trading/session-strategies.js';
import { tradingBlock } from '../safety/breakers.js';
import { defaultSecurityProvider, type SecurityProvider } from '../scanner/scanner.js';
import { activeLiveSession } from '../trading/live-session.js';
import type { LiveCandidate, LiveBuyOutcome } from '../execution/live-engine.js';

export const P6_RULES = {
  maxPairAgeMinutes: 6 * 60,
  freshMinutes: 60,
  minBarVolumeUsd: 5_000,
  minBarMomentumPct: 5,
  entryWindowSeconds: 150,
  maxDriftPct: 8,
  minLiquidityUsd: 25_000,
  losingStreak: 3,
  streakPauseMinutes: 60,
  /** Candle fetches per tick, so the shared GeckoTerminal budget survives. */
  maxCandleFetchesPerTick: 4,
} as const;

export interface P6EntryInput {
  pairAgeMinutes: number | null;
  liquidityUsd: number | null;
  currentPrice: number | null;
  /** Completed 5m candles, oldest first. */
  candles: Candle[];
  now: Date;
}

export interface P6EntryVerdict {
  ok: boolean;
  code: string | null;
  reasons: string[];
  bar: { time: number; volumeUsd: number; momentumPct: number; close: number } | null;
  preHourPct: number | null;
  driftPct: number | null;
  fresh: boolean;
}

/** The pure entry rule, so every clause can be tested with exact candles. */
export function evaluateP6Entry(input: P6EntryInput): P6EntryVerdict {
  const fail = (code: string, reason: string, extra: Partial<P6EntryVerdict> = {}): P6EntryVerdict => ({
    ok: false, code, reasons: [reason], bar: null, preHourPct: null, driftPct: null, fresh: false, ...extra,
  });
  const age = input.pairAgeMinutes;
  if (age === null || age >= P6_RULES.maxPairAgeMinutes) return fail('umur', `pair age ${age === null ? 'unknown' : `${Math.round(age)} minutes`}, P6 only takes pairs under 6 hours`);
  const fresh = age < P6_RULES.freshMinutes;
  if ((input.liquidityUsd ?? 0) < P6_RULES.minLiquidityUsd) return fail('likuiditas', `liquidity $${Math.round(input.liquidityUsd ?? 0)} is below $25k`, { fresh });
  const bar = input.candles[input.candles.length - 1];
  if (!bar || bar.open <= 0) return fail('tanpa_candle', 'no completed 5m bar could be read', { fresh });
  const momentumPct = Math.round(((bar.close - bar.open) / bar.open) * 10_000) / 100;
  const barInfo = { time: bar.time, volumeUsd: bar.volume, momentumPct, close: bar.close };
  const closeAtMs = (bar.time + 300) * 1000;
  const sinceCloseSeconds = (input.now.getTime() - closeAtMs) / 1000;
  if (sinceCloseSeconds < 0 || sinceCloseSeconds > P6_RULES.entryWindowSeconds) {
    return fail('jendela', `the bar closed ${Math.round(sinceCloseSeconds)} seconds ago; the entry window is ${P6_RULES.entryWindowSeconds} seconds`, { fresh, bar: barInfo });
  }
  if (bar.volume <= P6_RULES.minBarVolumeUsd) return fail('volume_bar', `bar volume $${Math.round(bar.volume)} is not above $5k`, { fresh, bar: barInfo });
  if (momentumPct <= P6_RULES.minBarMomentumPct) return fail('momentum_bar', `bar momentum ${momentumPct}% is not above 5%`, { fresh, bar: barInfo });

  // Non-fresh pairs must not already have run in the hour before the bar:
  // P6 buys the first real push, not the tail of an old one.
  let preHourPct: number | null = null;
  if (!fresh) {
    const hourAgo = bar.time - 3600;
    const reference = [...input.candles].reverse().find((c) => c.time <= hourAgo && c.close > 0);
    if (!reference) return fail('pre1h_tidak_diketahui', 'the pair is not fresh, but there is no candle from an hour before the bar', { fresh, bar: barInfo });
    preHourPct = Math.round(((bar.open - reference.close) / reference.close) * 10_000) / 100;
    if (preHourPct > 0) return fail('pre1h', `already up ${preHourPct}% in the hour before the bar; non-fresh pairs need pre-1h <= 0%`, { fresh, bar: barInfo, preHourPct });
  }

  const driftPct = input.currentPrice && bar.close > 0
    ? Math.round(((input.currentPrice - bar.close) / bar.close) * 10_000) / 100
    : null;
  if (driftPct === null) return fail('harga', 'the current price could not be read', { fresh, bar: barInfo, preHourPct });
  if (Math.abs(driftPct) > P6_RULES.maxDriftPct) {
    return fail('bergeser', `the price has already drifted ${driftPct}% from the bar close (limit 8%)`, { fresh, bar: barInfo, preHourPct, driftPct });
  }
  return {
    ok: true,
    code: null,
    reasons: [
      `5m bar closed with $${Math.round(bar.volume)} volume, ${momentumPct}% momentum, ${Math.round(sinceCloseSeconds)} seconds ago` +
        `${fresh ? ', fresh pair' : `, pre-1h ${preHourPct}%`}, drift ${driftPct}%`,
    ],
    bar: barInfo,
    preHourPct,
    driftPct,
    fresh,
  };
}

/** Three closed P6 losses in a row pause the hunter for an hour from the last close. */
export function p6StreakPause(db: Db, sessionId: string, now = new Date(), mode: 'paper' | 'live' = 'paper'): { paused: boolean; reason: string | null } {
  const rows = db
    .prepare(
      `SELECT realized_pnl_usd, closed_at FROM positions
        WHERE mode = ? AND state = 'closed' AND strategy_key = 'p6' AND session_id = ?
        ORDER BY closed_at DESC LIMIT ?`,
    )
    .all(mode, sessionId, P6_RULES.losingStreak) as { realized_pnl_usd: number; closed_at: string }[];
  if (rows.length < P6_RULES.losingStreak || !rows.every((r) => r.realized_pnl_usd < 0)) return { paused: false, reason: null };
  const last = rows[0]!.closed_at;
  if (!inCooldown(last, P6_RULES.streakPauseMinutes, now)) return { paused: false, reason: null };
  return { paused: true, reason: `${P6_RULES.losingStreak} P6 losses in a row; paused for ${P6_RULES.streakPauseMinutes} minutes from the last close` };
}

export interface P6Deps {
  db: Db;
  market: DexScreenerClient;
  logger: Logger;
  now?: () => Date;
  /** Injectable candle fetch (tests); default is the chart engine's shared source. */
  fetchCandles?: (pairAddress: string) => Promise<Candle[]>;
  rugcheck?: RugCheckClient;
  securityProvider?: SecurityProvider;
  quote?: JupiterClient | null;
  notify?: (kind: string, text: string) => void;
  /** Real-money buy hook; a live P6 tick without it opens nothing. */
  liveBuy?: (candidate: LiveCandidate) => Promise<LiveBuyOutcome>;
}

export interface P6TickResult {
  ran: boolean;
  skipReason: string | null;
  examined: number;
  opened: number;
  refused: { mint: string; symbol: string | null; code: string }[];
}

let inFlight = false;

/** One fast-loop tick. Safe to call on a timer: every off state is a quiet skip. */
export async function runP6Tick(deps: P6Deps): Promise<P6TickResult> {
  const { db, market, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const idle = (skipReason: string): P6TickResult => ({ ran: false, skipReason, examined: 0, opened: 0, refused: [] });
  if (inFlight) return idle('the previous tick is still running');
  const settings = getSettings(db);
  if (settings.system_paused === true) return idle('the system is paused');
  const liveSession = activeLiveSession(db);
  const kind = liveSession ? 'live' as const : 'paper' as const;
  if (!liveSession && !paperTradingEnabled(db)) return idle('no paper or live session is running');
  if (liveSession && !deps.liveBuy) return idle('live session running but no live engine is wired');
  const sessionId = liveSession?.id ?? activeSessionId(db);
  const selected = activeStrategyKeys(db, kind);
  if (!sessionId || !selected?.has('p6')) return idle('P6 is not ticked in this session');
  const ticket = ticketSettingsFor(db, 'p6', kind);
  if (!ticket) return idle('the session has no 2.0 ticket');
  if (strategyOpenCount(db, sessionId, 'p6', kind) >= ticket.maxPositions) return idle('P6 slots are full');
  const streak = p6StreakPause(db, sessionId, now(), kind);
  if (streak.paused) return idle(streak.reason ?? 'losing-streak pause');
  const block = tradingBlock(db);
  if (block.blocked) return idle(`a technical guard is open: ${block.reasons.map((r) => r.key).join(', ')}`);

  inFlight = true;
  const result: P6TickResult = { ran: true, skipReason: null, examined: 0, opened: 0, refused: [] };
  try {
    const [profiles, boosts] = await Promise.allSettled([market.latestTokenProfiles(), market.latestBoosts()]);
    const mints = new Set<string>();
    for (const settled of [profiles, boosts]) {
      if (settled.status !== 'fulfilled') continue;
      for (const item of settled.value) {
        if (item.chainId === 'solana' && isLikelyMint(item.tokenAddress)) mints.add(item.tokenAddress);
      }
    }
    if (mints.size === 0) return result;
    const pairs = await market.pairsForMints([...mints].slice(0, 60));
    const at = now();
    const openMints = new Set(
      (db.prepare(`SELECT token_mint FROM positions WHERE state = 'open' AND mode = ?`).all(kind) as { token_mint: string }[]).map((r) => r.token_mint),
    );
    const candidates: { mint: string; pair: NormalizedPair; behaviour: Behaviour }[] = [];
    for (const mint of mints) {
      if (openMints.has(mint)) continue;
      const pair = pickBestPair(pairs, mint, at.getTime());
      if (!pair || pair.pairAgeMinutes === null || pair.pairAgeMinutes >= P6_RULES.maxPairAgeMinutes) continue;
      if ((pair.liquidityUsd ?? 0) < P6_RULES.minLiquidityUsd) continue;
      // Cheap pre-filter before spending a candle fetch: some recent life.
      if ((pair.volM5 ?? 0) < 1_500 && (pair.volH1 ?? 0) < 15_000) continue;
      if (inCooldown(lastClosedAt(db, mint, 'p6', kind), COOLDOWN_MINUTES.p6, at)) continue;
      candidates.push({ mint, pair, behaviour: analyseBehaviour(pair) });
    }
    candidates.sort((a, b) => (b.pair.volM5 ?? 0) - (a.pair.volM5 ?? 0));

    const rugcheck = deps.rugcheck ?? createRugCheckClient({ db });
    const security = deps.securityProvider ?? defaultSecurityProvider;
    const store = createCandleStore(db, now);
    const ohlcv = deps.fetchCandles ? null : createOhlcvSource();
    const fetchCandles =
      deps.fetchCandles ??
      (async (pairAddress: string) => (await ohlcv!.fetchCandles(pairAddress, '5m', 90)).candles);
    const season = readSeason(db);

    for (const c of candidates.slice(0, P6_RULES.maxCandleFetchesPerTick)) {
      if (strategyOpenCount(db, sessionId, 'p6', kind) >= ticket.maxPositions) break;
      result.examined += 1;
      const refuse = (code: string, reason: string, signals: Record<string, unknown>) => {
        result.refused.push({ mint: c.mint, symbol: c.pair.symbol, code });
        recordShadow(db, {
          mint: c.mint, pairAddress: c.pair.pairAddress, symbol: c.pair.symbol, strategyKey: 'p6',
          reason: `p6_${code}`, priceUsd: c.pair.priceUsd, score: null,
          signals: { ...signals, reason },
        }, now());
      };
      const base: Record<string, unknown> = {
        pattern: c.behaviour.pattern,
        pressureScore: c.behaviour.pressureScore,
        buyRatios: c.behaviour.buyRatios,
        wash: c.behaviour.wash,
        season: { label: season.label, solChangeH24: season.solChangeH24, caution: season.caution },
        pairAgeMinutes: c.pair.pairAgeMinutes,
        liquidityUsd: c.pair.liquidityUsd,
      };
      if (VETO_PATTERNS.has(c.behaviour.pattern)) {
        refuse('veto_pola', `the ${patternLabel(c.behaviour.pattern)} pattern vetoes P6`, base);
        continue;
      }
      if (c.behaviour.wash.suspected) {
        refuse('wash_trading', `wash-trading suspicion: ${c.behaviour.wash.flags.join('; ')}`, base);
        continue;
      }
      let candles: Candle[];
      try {
        candles = completedOnly(await fetchCandles(c.pair.pairAddress), '5m', now().getTime());
        store.upsert({ pairAddress: c.pair.pairAddress, tokenMint: c.mint, timeframe: '5m' }, candles, 'p6');
      } catch (err) {
        logger.warn('p6', 'Candle fetch failed; candidate skipped this tick', { mint: c.mint, error: String(err) });
        continue;
      }
      const entry = evaluateP6Entry({
        pairAgeMinutes: c.pair.pairAgeMinutes,
        liquidityUsd: c.pair.liquidityUsd,
        currentPrice: c.pair.priceUsd,
        candles,
        now: now(),
      });
      const signals = { ...base, p6: entry };
      if (!entry.ok) {
        refuse(entry.code ?? 'aturan', entry.reasons.join('; '), signals);
        continue;
      }
      const rug = await rugcheck.check(c.mint, await security(c.mint).catch(() => null));
      if (rug.state !== 'clean') {
        refuse('rugcheck', `P6 needs a clean RugCheck, and this one came back ${rug.state}: ${rug.reasons.join('; ')}`, { ...signals, rugcheck: rug });
        continue;
      }
      const story =
        `${c.pair.symbol ?? c.mint.slice(0, 6)} caught by P6: ${entry.reasons[0]}, ` +
        `liquidity $${Math.round(c.pair.liquidityUsd ?? 0).toLocaleString('en-US')}, RugCheck clean` +
        `${season.caution ? ', clean even in a caution season' : ''}.`;
      const full = { ...signals, rugcheck: rug, lane: 'p6', story, score: null };
      const decision = db
        .prepare(
          `INSERT INTO ai_decisions (created_at, token_mint, pair_address, symbol, action, status, confidence, price_usd,
             token_score, strategy_key, proposed_position_usd, reasoning, model_version, lane, signals_json)
           VALUES (?, ?, ?, ?, 'BUY', 'approved', NULL, ?, NULL, 'p6', ?, ?, 'p6-v1', 'p6', ?)`,
        )
        .run(now().toISOString(), c.mint, c.pair.pairAddress, c.pair.symbol, c.pair.priceUsd, ticket.sizeUsd, story, JSON.stringify(full));
      const candidate = {
        tokenMint: c.mint,
        pairAddress: c.pair.pairAddress,
        symbol: c.pair.symbol,
        strategyKey: 'p6',
        decisionId: Number(decision.lastInsertRowid),
        desiredUsd: ticket.sizeUsd,
        expectedPrice: c.pair.priceUsd!,
        liquidityUsd: c.pair.liquidityUsd,
        lane: 'p6',
        signals: full,
      };
      const fill = liveSession
        ? await deps.liveBuy!(candidate)
        : await executePaperBuy({ db, settings, quote: deps.quote === undefined ? createJupiterClient() : deps.quote, now }, candidate);
      if (fill.ok) {
        result.opened += 1;
        logger.info('p6', `P6 opened ${c.pair.symbol ?? c.mint}`, { positionId: fill.positionId, sizeUsd: fill.sizeUsd });
        if (!liveSession) deps.notify?.('buy', `BUY P6 #${fill.positionId ?? '?'} ${c.pair.symbol ?? c.mint.slice(0, 6)} $${fill.sizeUsd.toFixed(2)} · PAPER`);
      } else {
        result.refused.push({ mint: c.mint, symbol: c.pair.symbol, code: fill.reason ?? 'tidak_terisi' });
      }
    }
    return result;
  } catch (err) {
    logger.warn('p6', 'P6 tick failed; the loop keeps its schedule', { error: String(err) });
    return { ...result, skipReason: `failed: ${String(err)}` };
  } finally {
    inFlight = false;
  }
}
