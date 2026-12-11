/**
 * Position lifecycle. Marks every open paper position against the latest market data, maintains
 * the trailing stop, and closes positions on take profit, stop loss, trailing stop, time,
 * momentum reversal or a liquidity collapse. Exits run even when new buying is paused: a pause
 * must never trap capital.
 */
import type { Db } from '../db/client.js';
import { snapshotEquity, rollupDaily } from '../portfolio/accounting.js';
import type { PositionRow } from './types.js';
import { executePaperSell, paperSettings, type ExecutionResult } from '../execution/paper.js';
import { paperTradingEnabled } from '../trading/paper-session.js';
import { analyseBehaviour, type Behaviour } from '../scanner/behavior.js';

export type ExitReason =
  | 'take_profit'
  | 'stop_loss'
  | 'trailing_stop'
  | 'time_exit'
  | 'momentum_reversal'
  | 'liquidity_exit'
  | 'behaviour_exit'
  | 'dead_exit';

export interface MarketMark {
  priceUsd: number;
  liquidityUsd: number | null;
  chgM5Pct: number | null;
  chgH1Pct: number | null;
  capturedAt: string;
  /** Who priced this mark: Jupiter primary, DexScreener the labelled fresh fallback. */
  priceSource?: 'jupiter' | 'dexscreener';
  /** Behaviour reading of the same fresh observation, when the mark carried windows. */
  behaviour?: Behaviour | null;
}

export interface ExitSettings {
  take_profit_pct: number;
  stop_loss_pct: number;
  trailing_stop_pct: number;
  max_position_age_minutes: number;
  liquidity_drop_exit_pct: number;
  momentum_reversal_pct: number;
}

export interface ExitDecision {
  reason: ExitReason;
  detail: string;
  priceUsd: number;
  pnlPct: number;
  highWaterPrice: number;
  stopPrice: number;
}

export const EXIT_LABELS: Record<ExitReason, string> = {
  take_profit: 'Take profit',
  stop_loss: 'Stop loss',
  trailing_stop: 'Trailing stop',
  time_exit: 'Time exit',
  momentum_reversal: 'Momentum reversal',
  liquidity_exit: 'Liquidity exit',
  behaviour_exit: 'Behaviour exit',
  dead_exit: 'Dead exit',
};

/** DEX AI 2.0 brakes. Score lanes hold at most 12 h; P6 is a 60-minute hunter. */
export const SCORE_MAX_HOLD_MINUTES = 12 * 60;
export const P6_MAX_HOLD_MINUTES = 60;
export const P6_DEAD_EXIT_MINUTES = 10;
export const P6_DEAD_EXIT_MIN_GAIN_PCT = 2;
export const LANE_LIQUIDITY_DROP_PCT = 50;
/** A behaviour reading older than this is not fresh enough to close a position. */
export const BEHAVIOUR_FRESH_MINUTES = 30;

const pct = (from: number, to: number): number => (from > 0 ? ((to - from) / from) * 100 : 0);

export function trailingStopPrice(entryPrice: number, highWaterPrice: number, stopLossPct: number, trailingStopPct: number): number {
  const hardStop = entryPrice * (1 - stopLossPct / 100);
  const trail = highWaterPrice * (1 - trailingStopPct / 100);
  return Math.max(hardStop, trail);
}

/** Pure evaluation so every exit rule can be unit-tested with exact inputs. */
export function evaluateExit(
  pos: PositionRow,
  priceUsd: number,
  settings: ExitSettings,
  now = new Date(),
): ExitDecision | null {
  const highWaterPrice = Math.max(pos.high_water_price ?? pos.entry_price, priceUsd);
  const stopPrice = trailingStopPrice(pos.entry_price, highWaterPrice, pos.stop_loss_pct, pos.trailing_stop_pct);
  const hardStop = pos.entry_price * (1 - pos.stop_loss_pct / 100);
  const takeProfit = pos.entry_price * (1 + pos.take_profit_pct / 100);
  const trailArmed = highWaterPrice >= pos.entry_price * (1 + pos.trailing_stop_pct / 100);
  const ageMinutes = (now.getTime() - new Date(pos.opened_at).getTime()) / 60_000;

  const decided = (reason: ExitReason, detail: string): ExitDecision => ({
    reason,
    detail,
    priceUsd,
    pnlPct: Math.round(pct(pos.entry_price, priceUsd) * 100) / 100,
    highWaterPrice,
    stopPrice,
  });

  if (priceUsd <= hardStop) {
    return decided(
      'stop_loss',
      `price $${priceUsd.toFixed(8)} at or below stop $${hardStop.toFixed(8)} (-${settings.stop_loss_pct}%)`,
    );
  }
  if (pos.trailing_stop_pct > 0 && trailArmed && priceUsd <= highWaterPrice * (1 - pos.trailing_stop_pct / 100)) {
    return decided(
      'trailing_stop',
      `price fell ${pos.trailing_stop_pct}% from high $${highWaterPrice.toFixed(8)} to $${priceUsd.toFixed(8)}`,
    );
  }
  if (pos.take_profit_pct > 0 && priceUsd >= takeProfit) {
    return decided(
      'take_profit',
      `price $${priceUsd.toFixed(8)} reached target $${takeProfit.toFixed(8)} (+${pos.take_profit_pct}%)`,
    );
  }
  const entryLiquidity = pos.entry_liquidity_usd;
  const lastLiquidity = pos.last_liquidity_usd;
  if (
    entryLiquidity &&
    entryLiquidity > 0 &&
    lastLiquidity !== null &&
    lastLiquidity < entryLiquidity * (1 - (pos.lane ? LANE_LIQUIDITY_DROP_PCT : settings.liquidity_drop_exit_pct) / 100)
  ) {
    const dropPct = Math.round((1 - lastLiquidity / entryLiquidity) * 10_000) / 100;
    return decided(
      'liquidity_exit',
      `pool liquidity fell ${dropPct}% from $${Math.round(entryLiquidity).toLocaleString('en-US')} to $${Math.round(lastLiquidity).toLocaleString('en-US')}`,
    );
  }
  // P6 dead-exit: ten minutes without ever reaching +2% means the bar lied.
  if (
    pos.lane === 'p6' &&
    ageMinutes >= P6_DEAD_EXIT_MINUTES &&
    highWaterPrice < pos.entry_price * (1 + P6_DEAD_EXIT_MIN_GAIN_PCT / 100)
  ) {
    return decided('dead_exit', `${Math.round(ageMinutes)} min without ever touching +${P6_DEAD_EXIT_MIN_GAIN_PCT}%`);
  }
  const maxHold = pos.lane === 'p6' ? P6_MAX_HOLD_MINUTES : pos.lane ? SCORE_MAX_HOLD_MINUTES : settings.max_position_age_minutes;
  if (ageMinutes >= maxHold) {
    return decided('time_exit', `held ${Math.round(ageMinutes)} min, limit ${maxHold} min`);
  }
  return null;
}

/**
 * Momentum reversal is checked on every mark, not only at the time limit, but only after the
 * position has had a fair chance to work (10 minutes) so normal entry noise does not churn it.
 */
export function evaluateMarkExit(
  pos: PositionRow,
  mark: MarketMark,
  settings: ExitSettings,
  now = new Date(),
): ExitDecision | null {
  const base = evaluateExit(pos, mark.priceUsd, settings, now);
  if (base) return base;
  const ageMinutes = (now.getTime() - new Date(pos.opened_at).getTime()) / 60_000;
  // Behaviour brake (score lanes): the crowd that justified the entry has turned
  // to distribution, or the h1 buy ratio has fallen to 0.45 or below, on data
  // fresh enough to trust. Ten minutes of grace keeps entry noise from churn.
  // P6 keeps its own time rules; legacy positions keep the momentum rule below.
  if (pos.lane && pos.lane !== 'p6') {
    const behaviour = mark.behaviour ?? null;
    const markAgeMinutes = (now.getTime() - Date.parse(mark.capturedAt)) / 60_000;
    if (behaviour && ageMinutes >= 10 && markAgeMinutes <= BEHAVIOUR_FRESH_MINUTES) {
      const turned = behaviour.pattern === 'DISTRIBUSI';
      const ratio = behaviour.buyRatios.h1;
      if (turned || (ratio !== null && ratio <= 0.45)) {
        const highWaterPrice = Math.max(pos.high_water_price ?? pos.entry_price, mark.priceUsd);
        return {
          reason: 'behaviour_exit',
          detail: turned
            ? `the pattern turned to Distribution (h1 buy ratio ${ratio ?? 'n/a'})`
            : `the h1 buy ratio fell to ${ratio} (limit 0.45)`,
          priceUsd: mark.priceUsd,
          pnlPct: Math.round(pct(pos.entry_price, mark.priceUsd) * 100) / 100,
          highWaterPrice,
          stopPrice: trailingStopPrice(pos.entry_price, highWaterPrice, pos.stop_loss_pct, pos.trailing_stop_pct),
        };
      }
    }
    return null;
  }
  if (pos.lane === 'p6') return null;
  const momentum = mark.chgH1Pct ?? mark.chgM5Pct;
  if (ageMinutes >= 10 && momentum !== null && momentum <= settings.momentum_reversal_pct) {
    return {
      reason: 'momentum_reversal',
      detail: `1h momentum ${momentum.toFixed(2)}% against the position`,
      priceUsd: mark.priceUsd,
      pnlPct: Math.round(pct(pos.entry_price, mark.priceUsd) * 100) / 100,
      highWaterPrice: Math.max(pos.high_water_price ?? pos.entry_price, mark.priceUsd),
      stopPrice: trailingStopPrice(pos.entry_price, Math.max(pos.high_water_price ?? pos.entry_price, mark.priceUsd), pos.stop_loss_pct, pos.trailing_stop_pct),
    };
  }
  return null;
}

/** Latest mark per mint: the newest scanner snapshot, falling back to the pair table. */
export function latestMarks(db: Db): Map<string, MarketMark> {
  const marks = new Map<string, MarketMark>();
  const snaps = db
    .prepare(
      `SELECT token_mint, price_usd, liquidity_usd, chg_m5_pct, chg_h1_pct, chg_h6_pct, chg_h24_pct,
              vol_h1_usd, vol_h6_usd, vol_h24_usd, buys_h1, sells_h1, buys_h6, sells_h6,
              buys_h24, sells_h24, boost_active, captured_at
       FROM market_snapshots
       WHERE id IN (SELECT MAX(id) FROM market_snapshots GROUP BY token_mint)`,
    )
    .all() as {
    token_mint: string;
    price_usd: number | null;
    liquidity_usd: number | null;
    chg_m5_pct: number | null;
    chg_h1_pct: number | null;
    chg_h6_pct: number | null;
    chg_h24_pct: number | null;
    vol_h1_usd: number | null;
    vol_h6_usd: number | null;
    vol_h24_usd: number | null;
    buys_h1: number | null;
    sells_h1: number | null;
    buys_h6: number | null;
    sells_h6: number | null;
    buys_h24: number | null;
    sells_h24: number | null;
    boost_active: number | null;
    captured_at: string;
  }[];
  for (const s of snaps) {
    if (s.price_usd !== null && s.price_usd > 0) {
      marks.set(s.token_mint, {
        priceUsd: s.price_usd,
        liquidityUsd: s.liquidity_usd,
        chgM5Pct: s.chg_m5_pct,
        chgH1Pct: s.chg_h1_pct,
        capturedAt: s.captured_at,
        behaviour: analyseBehaviour({
          chgH1: s.chg_h1_pct, chgH6: s.chg_h6_pct, chgH24: s.chg_h24_pct,
          volH1: s.vol_h1_usd, volH6: s.vol_h6_usd, volH24: s.vol_h24_usd,
          buysH1: s.buys_h1, sellsH1: s.sells_h1, buysH6: s.buys_h6, sellsH6: s.sells_h6,
          buysH24: s.buys_h24, sellsH24: s.sells_h24,
          liquidityUsd: s.liquidity_usd, boostActive: s.boost_active,
        }),
      });
    }
  }
  const pairs = db
    .prepare(
      `SELECT tp.token_mint, tp.price_usd, tp.liquidity_usd, tp.updated_at
       FROM token_pairs tp
       JOIN (SELECT token_mint, MAX(updated_at) AS latest
             FROM token_pairs GROUP BY token_mint) best
         ON best.token_mint = tp.token_mint AND best.latest = tp.updated_at`,
    )
    .all() as { token_mint: string; price_usd: number | null; liquidity_usd: number | null; updated_at: string }[];
  for (const p of pairs) {
    const existing = marks.get(p.token_mint);
    if (p.price_usd !== null && p.price_usd > 0 &&
        (!existing || p.updated_at > existing.capturedAt)) {
      marks.set(p.token_mint, {
        priceUsd: p.price_usd,
        liquidityUsd: p.liquidity_usd,
        chgM5Pct: null,
        chgH1Pct: null,
        capturedAt: p.updated_at,
      });
    }
  }
  return marks;
}

export function markPriceFor(db: Db, mint: string): { priceUsd: number; liquidityUsd: number | null } | null {
  return latestMarks(db).get(mint) ?? null;
}

export interface ManageDeps {
  db: Db;
  settings: Record<string, unknown>;
  now?: () => Date;
  marks?: Map<string, MarketMark>;
}

export interface ManagedExit {
  positionId: number;
  mint: string;
  symbol: string | null;
  reason: ExitReason;
  detail: string;
  result: ExecutionResult;
}

export interface ManageResult {
  checked: number;
  open: number;
  exits: ManagedExit[];
  errors: string[];
}

export async function managePositions(deps: ManageDeps): Promise<ManageResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const at = now();
  const cfg = paperSettings(deps.settings);
  const marks = deps.marks ?? latestMarks(db);
  const exits: ManagedExit[] = [];
  const errors: string[] = [];

  const open = db
    .prepare(`SELECT * FROM positions WHERE state = 'open' AND mode = 'paper' ORDER BY opened_at ASC`)
    .all() as PositionRow[];

  // A stopped paper run is frozen: no marks, no trailing-stop changes, no automatic exits.
  if (!paperTradingEnabled(db)) {
    return { checked: 0, open: open.length, exits, errors };
  }

  const updateMark = db.prepare(
    `UPDATE positions SET last_price = ?, last_checked_at = ?, high_water_price = ?, stop_price = ?, last_liquidity_usd = COALESCE(?, last_liquidity_usd)
     WHERE id = ?`,
  );

  for (const pos of open) {
    const mark = marks.get(pos.token_mint);
    const priceUsd = mark?.priceUsd ?? pos.last_price ?? pos.entry_price;
    const highWater = Math.max(pos.high_water_price ?? pos.entry_price, priceUsd);
    const stopPrice = trailingStopPrice(pos.entry_price, highWater, pos.stop_loss_pct, pos.trailing_stop_pct);
    updateMark.run(priceUsd, at.toISOString(), highWater, stopPrice, mark?.liquidityUsd ?? null, pos.id);

    const hydrated: PositionRow = {
      ...pos,
      last_price: priceUsd,
      high_water_price: highWater,
      stop_price: stopPrice,
      last_liquidity_usd: mark?.liquidityUsd ?? pos.last_liquidity_usd,
      notes: pos.notes,
    };
    const decision = mark
      ? evaluateMarkExit(hydrated, mark, cfg, at)
      : evaluateExit(hydrated, priceUsd, cfg, at);
    if (!decision) continue;

    try {
      const result = await executePaperSell(
        { db, settings: deps.settings, now },
        {
          positionId: pos.id,
          reason: decision.reason,
          markPrice: decision.priceUsd,
          liquidityUsd: mark?.liquidityUsd ?? pos.last_liquidity_usd,
        },
      );
      exits.push({
        positionId: pos.id,
        mint: pos.token_mint,
        symbol: pos.symbol,
        reason: decision.reason,
        detail: decision.detail,
        result,
      });
    } catch (err) {
      errors.push(`position ${pos.id}: ${String(err)}`);
    }
  }

  const state = snapshotEquity(db, at);
  rollupDaily(db, at);
  return { checked: open.length, open: state.openPositions, exits, errors };
}
