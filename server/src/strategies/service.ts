import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { audit } from '../lib/security.js';
import { PARAM_LIMITS, resolveParams, type StrategyParams } from '../backtest/engine.js';
import { getSettings } from '../db/seed.js';

export interface StrategyVersionView {
  version: number;
  changedAt: string;
  changedBy: string;
  note: string | null;
}

export interface StrategyView {
  key: string;
  name: string;
  enabled: boolean;
  version: number;
  params: Record<string, unknown>;
  resolvedParams: StrategyParams;
  updatedAt: string;
  versions: StrategyVersionView[];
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

export function listStrategies(db: Db): StrategyView[] {
  const settings = getSettings(db);
  const rows = db
    .prepare('SELECT key, name, enabled, version, params_json, updated_at FROM strategies ORDER BY key ASC')
    .all() as { key: string; name: string; enabled: number; version: number; params_json: string; updated_at: string }[];

  return rows.map((row) => {
    let params: Record<string, unknown> = {};
    try {
      params = JSON.parse(row.params_json) as Record<string, unknown>;
    } catch {
      params = {};
    }
    const versions = db
      .prepare(
        `SELECT version, changed_at, changed_by, note FROM strategy_versions WHERE strategy_key = ? ORDER BY version DESC LIMIT 10`,
      )
      .all(row.key) as { version: number; changed_at: string; changed_by: string; note: string | null }[];

    const latest = db
      .prepare(
        `SELECT b.id, b.created_at, b.verdict, p.trades, p.net_pnl_usd, p.profit_factor, p.max_drawdown_pct
         FROM backtest_runs b
         LEFT JOIN strategy_performance p ON p.strategy_key = b.strategy_key AND p.as_of = b.created_at
         WHERE b.strategy_key = ? ORDER BY b.id DESC LIMIT 1`,
      )
      .get(row.key) as
      | {
          id: number;
          created_at: string;
          verdict: string;
          trades: number | null;
          net_pnl_usd: number | null;
          profit_factor: number | null;
          max_drawdown_pct: number | null;
        }
      | undefined;

    return {
      key: row.key,
      name: row.name,
      enabled: row.enabled === 1,
      version: row.version,
      params,
      resolvedParams: resolveParams(params, settings),
      updatedAt: row.updated_at,
      versions: versions.map((v) => ({
        version: v.version,
        changedAt: v.changed_at,
        changedBy: v.changed_by,
        note: v.note,
      })),
      latestBacktest: latest
        ? {
            id: latest.id,
            asOf: latest.created_at,
            verdict: latest.verdict,
            trades: latest.trades ?? 0,
            netPnlUsd: latest.net_pnl_usd ?? 0,
            profitFactor: latest.profit_factor,
            maxDrawdownPct: latest.max_drawdown_pct,
          }
        : null,
    };
  });
}

function clampParams(params: Record<string, unknown>, current: StrategyParams): StrategyParams {
  const out = { ...current };
  for (const key of Object.keys(current) as (keyof StrategyParams)[]) {
    const value = params[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const limit = PARAM_LIMITS[key];
    out[key] = Math.min(limit.max, Math.max(limit.min, value));
  }
  return out;
}

export function updateStrategy(
  db: Db,
  logger: Logger,
  key: string,
  patch: { enabled?: boolean; params?: Record<string, unknown>; note?: string },
  actor: string,
): StrategyView {
  const row = db.prepare('SELECT key, enabled, version, params_json FROM strategies WHERE key = ?').get(key) as
    | { key: string; enabled: number; version: number; params_json: string }
    | undefined;
  if (!row) {
    const err = new Error(`Unknown strategy: ${key}`) as Error & { statusCode?: number };
    err.statusCode = 404;
    throw err;
  }
  const now = new Date().toISOString();
  let version = row.version;
  let paramsJson = row.params_json;
  let enabled = row.enabled === 1;

  if (patch.enabled !== undefined) enabled = patch.enabled;

  if (patch.params) {
    let stored: Record<string, unknown> = {};
    try {
      stored = JSON.parse(row.params_json) as Record<string, unknown>;
    } catch {
      stored = {};
    }
    const merged = clampParams(patch.params, resolveParams(stored, getSettings(db)));
    // Keep free-form notes that are not strategy parameters.
    const notes = typeof stored.note === 'string' ? { note: stored.note } : {};
    paramsJson = JSON.stringify({ ...notes, ...merged });
    if (paramsJson !== row.params_json) {
      version = row.version + 1;
      db.prepare(
        `INSERT OR IGNORE INTO strategy_versions (strategy_key, version, changed_at, changed_by, params_json, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(key, version, now, actor, paramsJson, patch.note ?? null);
    }
  }

  db.prepare('UPDATE strategies SET enabled = ?, version = ?, params_json = ?, updated_at = ? WHERE key = ?').run(
    enabled ? 1 : 0,
    version,
    paramsJson,
    now,
    key,
  );
  audit(db, `Strategy ${key} updated`, {
    actor,
    enabled,
    version,
    note: patch.note ?? null,
  });
  logger.info('strategy', `Strategy ${key} updated`, { enabled, version, actor });
  return listStrategies(db).find((s) => s.key === key)!;
}
