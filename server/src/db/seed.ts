import type { Db } from './client.js';

export const nowIso = (): string => new Date().toISOString();

/** Defaults are deliberately conservative: this is a capital-protection system first. */
export const DEFAULT_SETTINGS: Record<string, unknown> = {
  trading_mode: 'paper',
  live_trading_enabled: false,
  system_paused: false,
  // Capital (USD equivalents; SOL values derived at display time)
  total_capital_usd: 100,
  reserve_capital_usd: 25,
  max_position_usd: 7.5,
  max_position_pct: 10,
  max_open_positions: 4,
  max_portfolio_exposure_pct: 60,
  daily_loss_limit_usd: 7.5,
  max_drawdown_pct: 20,
  min_sol_reserve: 0.05,
  // Execution cost assumptions
  max_slippage_bps: 100,
  max_price_impact_pct: 3,
  swap_fee_bps: 25,
  priority_fee_usd: 0.02,
  // Strategy / decision thresholds
  min_liquidity_usd: 25000,
  min_volume_h24_usd: 50000,
  buy_score_threshold: 72,
  watch_score_threshold: 65,
  min_score_coverage: 0.6,
  min_net_edge_pct: 0.75,
  // Exit defaults (Phase 2)
  take_profit_pct: 20,
  stop_loss_pct: 10,
  trailing_stop_pct: 8,
  max_position_age_minutes: 240,
  liquidity_drop_exit_pct: 40,
  momentum_reversal_pct: -8,
  // Scanner
  // 5 minutes: an hourly scan on a fresh install reads as a dead engine.
  // Seed is INSERT OR IGNORE, so an existing database keeps whatever its
  // owner chose — this only ever decides a brand-new install.
  scan_interval_seconds: 300,
  scan_max_tokens: 40,
  max_pair_age_days: 30,
  // Paper run control: 'running' | 'stopped'. New and existing databases start stopped.
  paper_trading_state: 'stopped',
  paper_starting_equity_usd: 100,
  // Chart Intelligence (additive; never authorises a trade). 'off' | 'annotate' | 'block'
  chart_gate: 'annotate',
  chart_annotation_limit: 4,
  // Telegram (Phase 4)
  telegram_enabled: false,
};

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);

export interface SettingsMap {
  [key: string]: unknown;
}

export function getSettings(db: Db): SettingsMap {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const out: SettingsMap = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    out[row.key] = parseStored(row.value);
  }
  return out;
}

export function getSetting<T>(db: Db, key: string): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  if (row) return parseStored(row.value) as T;
  return DEFAULT_SETTINGS[key] as T;
}

export function setSetting(db: Db, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), new Date().toISOString());
}

function parseStored(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function seed(db: Db): void {
  const now = new Date().toISOString();
  const insert = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
  );
  db.transaction(() => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      insert.run(key, JSON.stringify(value), now);
    }

    // Paper portfolio ledger: a real row, zeroed, that Phase 2 will move money through.
    db.prepare(
      `INSERT OR IGNORE INTO portfolio
         (mode, starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at)
       VALUES ('paper', ?, ?, 0, 0, 0, ?, ?)`,
    ).run(
      Number(DEFAULT_SETTINGS.total_capital_usd),
      Number(DEFAULT_SETTINGS.total_capital_usd),
      Number(DEFAULT_SETTINGS.total_capital_usd),
      now,
    );

    // Momentum and discovery produce advisory signals in Phase 1; smart money needs
    // tracked wallets (Phase 7) so it stays disabled rather than guessing.
    for (const [key, name, enabled, note] of [
      ['momentum', 'Momentum Trading', 1, 'signal-only until the paper executor lands in Phase 2'],
      ['new_token', 'New Token Discovery', 1, 'signal-only until the paper executor lands in Phase 2'],
      ['p6', 'P6 Fast Hunter', 1, 'DEX AI 2.0 fast loop: young pairs, closed 5m bar, 150s entry window'],
      ['smart_money', 'Smart Money Following', 0, 'needs tracked wallets; no wallet list configured yet'],
    ] as const) {
      db.prepare(
        `INSERT OR IGNORE INTO strategies (key, name, enabled, version, params_json, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
      ).run(key, name, enabled, JSON.stringify({ note }), now, now);
    }

    // English UI (11 Dec 2026): rename the seeded P6 display label only.
    db.prepare(`UPDATE strategies SET name = 'P6 Fast Hunter' WHERE key = 'p6' AND name = 'P6 Pemburu Cepat'`).run();

    for (const key of ['rpc', 'market_data', 'daily_loss', 'drawdown', 'duplicate_execution', 'emergency_stop']) {
      db.prepare(
        `INSERT OR IGNORE INTO circuit_breakers (key, state, updated_at) VALUES (?, 'closed', ?)`,
      ).run(key, now);
    }

    // Version history starts at the current version of each strategy.
    db.prepare(
      `INSERT OR IGNORE INTO strategy_versions (strategy_key, version, changed_at, changed_by, params_json, note)
       SELECT key, version, updated_at, 'seed', params_json, 'initial' FROM strategies`,
    ).run();
  })();
}

export function portfolioSummary(db: Db) {
  const p = db.prepare(`SELECT * FROM portfolio WHERE mode = 'paper'`).get() as
    | {
        starting_capital_usd: number;
        cash_usd: number;
        reserved_usd: number;
        realized_pnl_usd: number;
        fees_paid_usd: number;
        high_water_usd: number | null;
        updated_at: string;
      }
    | undefined;
  const open = db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(cost_basis_usd), 0) AS basis,
              COALESCE(SUM(qty_remaining * COALESCE(last_price, entry_price)), 0) AS market_value
       FROM positions WHERE state = 'open' AND mode = 'paper'`,
    )
    .get() as { n: number; basis: number; market_value: number };

  const starting = p?.starting_capital_usd ?? 0;
  const cash = p?.cash_usd ?? 0;
  const realized = p?.realized_pnl_usd ?? 0;
  const marketValue = round2(open.market_value);
  const equity = round2(cash + marketValue);
  const unrealized = round2(marketValue - open.basis);
  const total = round2(realized + unrealized);
  const highWater = round2(Math.max(p?.high_water_usd ?? 0, starting, equity));
  // Reserve is policy (settings), not a ledger balance: it is capital deliberately held back.
  const reserve = Number(getSetting<number>(db, 'reserve_capital_usd') ?? 0);

  return {
    mode: 'paper' as const,
    startingCapitalUsd: starting,
    cashUsd: round2(cash),
    reservedUsd: reserve,
    availableUsd: round2(Math.max(0, cash - reserve)),
    investedUsd: round2(open.basis),
    marketValueUsd: marketValue,
    equityUsd: equity,
    realizedPnlUsd: round2(realized),
    unrealizedPnlUsd: unrealized,
    totalPnlUsd: total,
    totalPnlPct: starting > 0 ? Math.round((total / starting) * 10_000) / 100 : 0,
    drawdownPct: highWater > 0 ? Math.round(((highWater - equity) / highWater) * 10_000) / 100 : 0,
    feesPaidUsd: round2(p?.fees_paid_usd ?? 0),
    openPositions: open.n,
    highWaterUsd: highWater,
    updatedAt: p?.updated_at ?? null,
    disclaimer:
      'Paper portfolio. Simulated results are not real money and are not a prediction of returns.',
  };
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
