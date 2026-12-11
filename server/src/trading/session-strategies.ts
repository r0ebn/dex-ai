/**
 * Per-session strategy configuration, allocation and attribution.
 *
 * Allocation policy (deterministic, chosen before implementation; documented in
 * docs/PAPER-ENGINE.md):
 *
 *   1. One portfolio, one cash ledger, one position-slot pool for the whole session. Selected
 *      strategies never run independent books against the same $100.
 *   2. Equal-share budgets. With n selected strategies, deployable capital
 *      (`total_capital_usd − reserve_capital_usd`) is split into n equal budgets. A strategy's
 *      open cost basis plus its next order may not exceed its budget; an order that would is
 *      clamped to the remainder, and refused (`STRATEGY_BUDGET`) when the remainder is below
 *      the minimum trade size. Banks left unused by one strategy are not lent to another: the
 *      reserve and global limits stay authoritative, so the budget is a cap, never a promise.
 *   3. Duplicate tokens are refused across strategies. Any open paper position on a mint blocks
 *      every strategy from opening the same mint (`DUPLICATE_POSITION`).
 *   4. Ties are broken deterministically: candidates are evaluated by desired size desc, then
 *      mint asc, so two scans of the same data acquire the same slots in the same order.
 *   5. Session configuration is immutable. A running session's selection is written once at
 *      start; changing it requires stopping the session and starting a new one.
 */
import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';

export interface SessionStrategyConfig {
  key: string;
  name: string;
  version: number;
  /** DEX AI 2.0 start-ticket settings; absent on sessions started without them. */
  settings?: StrategyTicketSettings;
}

/**
 * The owner's per-strategy start ticket (DEX AI 2.0). Uniform defaults for all
 * three hunters, P6 included: TP 20 / SL 10 / trailing 10, at most 5 positions,
 * $20 a position. takeProfitPct 0 means the target is off (the trailing stop
 * and the behaviour brakes still run); trailingPct 0 turns the trail off.
 */
export interface StrategyTicketSettings {
  takeProfitPct: number;
  stopLossPct: number;
  trailingPct: number;
  maxPositions: number;
  sizeUsd: number;
  /** Live tickets only: the position size in SOL. When present it wins — the
   *  dollar figure is recomputed at Jupiter's fresh SOL price for every buy,
   *  so a 0.1 SOL ticket stays 0.1 SOL whatever SOL does. */
  sizeSol?: number;
}

export const DEFAULT_TICKET_SETTINGS: StrategyTicketSettings = {
  takeProfitPct: 20,
  stopLossPct: 10,
  trailingPct: 10,
  maxPositions: 5,
  sizeUsd: 20,
};

export class StrategySettingsError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'StrategySettingsError';
  }
}

const TICKET_RANGES: Record<keyof StrategyTicketSettings, { min: number; max: number; int?: boolean; zeroOff?: boolean }> = {
  takeProfitPct: { min: 1, max: 1000, zeroOff: true },
  stopLossPct: { min: 0.5, max: 90 },
  trailingPct: { min: 0.5, max: 90, zeroOff: true },
  maxPositions: { min: 1, max: 20, int: true },
  sizeUsd: { min: 1, max: 10_000 },
  sizeSol: { min: 0.005, max: 1000 },
};

/** Merge a partial ticket over the defaults, refusing anything out of range. */
export function resolveTicketSettings(key: string, raw: unknown): StrategyTicketSettings {
  const out = { ...DEFAULT_TICKET_SETTINGS };
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StrategySettingsError('invalid_strategy_settings', `strategySettings.${key} must be an object`);
  }
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    const range = TICKET_RANGES[field as keyof StrategyTicketSettings];
    if (!range) throw new StrategySettingsError('invalid_strategy_settings', `strategySettings.${key}.${field}: unknown field`);
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new StrategySettingsError('invalid_strategy_settings', `strategySettings.${key}.${field}: expected a finite number`);
    }
    const zeroOk = range.zeroOff === true && value === 0;
    if (!zeroOk && (value < range.min || value > range.max)) {
      throw new StrategySettingsError('invalid_strategy_settings', `strategySettings.${key}.${field}: must be between ${range.min} and ${range.max}${range.zeroOff ? ' (0 = off)' : ''}`);
    }
    if (range.int && !Number.isInteger(value)) {
      throw new StrategySettingsError('invalid_strategy_settings', `strategySettings.${key}.${field}: expected an integer`);
    }
    out[field as keyof StrategyTicketSettings] = value;
  }
  return out;
}

function parseTicketSettings(raw: unknown): StrategyTicketSettings | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  try {
    return resolveTicketSettings('stored', raw);
  } catch {
    return undefined;
  }
}

const round2 = (v: number): number => Math.round(v * 100) / 100;

/** Parse the stored snapshot. `null` means a legacy session that recorded no selection. */
export function parseStrategyConfig(raw: unknown): SessionStrategyConfig[] | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const out: SessionStrategyConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const { key, name, version } = item as Record<string, unknown>;
      if (typeof key !== 'string' || key.length === 0) continue;
      const settings = parseTicketSettings((item as Record<string, unknown>).settings);
      out.push({
        key,
        name: typeof name === 'string' ? name : key,
        version: typeof version === 'number' && Number.isFinite(version) ? version : 1,
        ...(settings ? { settings } : {}),
      });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** The running session's selected keys, or `null` for a legacy session with no recorded selection. */
/** Which session table a config read means. Paper stays the default everywhere. */
export type SessionKind = 'paper' | 'live';
const sessionTable = (kind: SessionKind): string => (kind === 'live' ? 'live_sessions' : 'paper_sessions');

export function activeStrategyKeys(db: Db, kind: SessionKind = 'paper'): Set<string> | null {
  const row = db
    .prepare(`SELECT strategy_config_json FROM ${sessionTable(kind)} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`)
    .get() as { strategy_config_json: string | null } | undefined;
  if (!row) return null;
  const config = parseStrategyConfig(row.strategy_config_json);
  return config ? new Set(config.map((c) => c.key)) : null;
}

export interface StrategyBudget {
  policy: 'equal-share';
  deployableUsd: number;
  perStrategyUsd: number;
  totalUsd: number;
  reserveUsd: number;
  budgets: { key: string; budgetUsd: number }[];
}

export function strategyAllocation(config: SessionStrategyConfig[], settings: Record<string, unknown>): StrategyBudget {
  const total = Number(settings.total_capital_usd ?? 0);
  const reserve = Number(settings.reserve_capital_usd ?? 0);
  const deployable = Math.max(0, round2(total - reserve));
  const n = Math.max(1, config.length);
  const per = Math.floor((deployable / n) * 100) / 100;
  return {
    policy: 'equal-share',
    deployableUsd: deployable,
    perStrategyUsd: per,
    totalUsd: round2(total),
    reserveUsd: round2(reserve),
    budgets: config.map((c) => ({ key: c.key, budgetUsd: per })),
  };
}

export interface StrategyAttribution {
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
  realizedOnSellsUsd: number;
}

/**
 * Per-strategy figures for one session, from the rows that carry `strategy_key`. Realized P&L is
 * the sum of sell fills' `net_pnl_usd`; unrealized is mark minus cost of the strategy's open
 * positions. Nothing is estimated: a strategy with no rows reports zeros.
 */
export function strategyAttribution(db: Db, sessionId: string, config: SessionStrategyConfig[]): StrategyAttribution[] {
  const tradeRows = db
    .prepare(
      `SELECT strategy_key AS key,
              SUM(CASE WHEN side = 'buy' THEN 1 ELSE 0 END) AS buys,
              SUM(CASE WHEN side = 'sell' THEN 1 ELSE 0 END) AS sells,
              COALESCE(SUM(CASE WHEN side = 'sell' THEN net_pnl_usd ELSE 0 END), 0) AS realized
         FROM trades
        WHERE mode = 'paper' AND session_id = ?
        GROUP BY strategy_key`,
    )
    .all(sessionId) as { key: string | null; buys: number; sells: number; realized: number }[];
  const posRows = db
    .prepare(
      `SELECT strategy_key AS key,
              COUNT(*) AS n,
              COALESCE(SUM(cost_basis_usd), 0) AS cost,
              COALESCE(SUM(qty_remaining * COALESCE(last_price, entry_price)), 0) AS value
         FROM positions
        WHERE mode = 'paper' AND state = 'open' AND session_id = ?
        GROUP BY strategy_key`,
    )
    .all(sessionId) as { key: string | null; n: number; cost: number; value: number }[];

  const trades = new Map(tradeRows.map((r) => [r.key ?? 'unattributed', r]));
  const positions = new Map(posRows.map((r) => [r.key ?? 'unattributed', r]));

  return config.map((c) => {
    const t = trades.get(c.key);
    const p = positions.get(c.key);
    const openCost = p?.cost ?? 0;
    const value = p?.value ?? 0;
    return {
      key: c.key,
      name: c.name,
      version: c.version,
      openPositions: p?.n ?? 0,
      openCostUsd: round2(openCost),
      marketValueUsd: round2(value),
      unrealizedPnlUsd: round2(value - openCost),
      realizedPnlUsd: round2(t?.realized ?? 0),
      buyFills: t?.buys ?? 0,
      sellFills: t?.sells ?? 0,
      realizedOnSellsUsd: round2(t?.realized ?? 0),
    };
  });
}

/** Open cost basis a strategy already holds in this session (used to enforce its budget). */
export function strategyOpenCostUsd(db: Db, sessionId: string, strategyKey: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_basis_usd), 0) AS cost
         FROM positions WHERE mode = 'paper' AND state = 'open' AND session_id = ? AND strategy_key = ?`,
    )
    .get(sessionId, strategyKey) as { cost: number };
  return row.cost;
}

/** Remaining equal-share budget of one strategy in the running session, or null (legacy session). */
export function strategyBudgetStatus(db: Db, strategyKey: string): { budgetUsd: number; heldUsd: number; remainingUsd: number } | null {
  const session = db
    .prepare(`SELECT id, strategy_config_json FROM paper_sessions WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`)
    .get() as { id: string; strategy_config_json: string | null } | undefined;
  if (!session) return null;
  const config = parseStrategyConfig(session.strategy_config_json);
  if (!config) return null;
  const budget = strategyAllocation(config, getSettings(db) as Record<string, unknown>).budgets.find((b) => b.key === strategyKey);
  if (!budget) return null;
  const held = strategyOpenCostUsd(db, session.id, strategyKey);
  return { budgetUsd: budget.budgetUsd, heldUsd: round2(held), remainingUsd: round2(Math.max(0, budget.budgetUsd - held)) };
}

/** The running session's full configuration snapshot, or null (none/legacy). */
export function activeSessionConfig(db: Db, kind: SessionKind = 'paper'): { sessionId: string; config: SessionStrategyConfig[] } | null {
  const row = db
    .prepare(`SELECT id, strategy_config_json FROM ${sessionTable(kind)} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`)
    .get() as { id: string; strategy_config_json: string | null } | undefined;
  if (!row) return null;
  const config = parseStrategyConfig(row.strategy_config_json);
  return config ? { sessionId: row.id, config } : null;
}

/**
 * Ticket settings in force for one strategy, or null when the running session
 * was started without a 2.0 ticket (global settings and the equal-share budget
 * then keep their previous behaviour, so old sessions never change character).
 */
export function ticketSettingsFor(db: Db, strategyKey: string | null, kind: SessionKind = 'paper'): StrategyTicketSettings | null {
  if (!strategyKey) return null;
  return activeSessionConfig(db, kind)?.config.find((c) => c.key === strategyKey)?.settings ?? null;
}

/** True when the running session carries 2.0 ticket settings at all. */
export function sessionHasTicket(db: Db): boolean {
  return (activeSessionConfig(db)?.config ?? []).some((c) => c.settings !== undefined);
}

/** Open positions one strategy holds in the running session (its slot count). */
export function strategyOpenCount(db: Db, sessionId: string, strategyKey: string, mode: SessionKind = 'paper'): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM positions
        WHERE mode = ? AND state = 'open' AND session_id = ? AND strategy_key = ?`,
    )
    .get(mode, sessionId, strategyKey) as { n: number };
  return row.n;
}

/** Newest close of a mint, for the re-entry cooldowns. */
export function lastClosedAt(db: Db, mint: string, strategyKey?: string, mode: SessionKind = 'paper'): string | null {
  const row = (strategyKey
    ? db.prepare(`SELECT MAX(closed_at) AS at FROM positions WHERE mode = ? AND state = 'closed' AND token_mint = ? AND strategy_key = ?`).get(mode, mint, strategyKey)
    : db.prepare(`SELECT MAX(closed_at) AS at FROM positions WHERE mode = ? AND state = 'closed' AND token_mint = ?`).get(mode, mint)) as { at: string | null };
  return row.at;
}
