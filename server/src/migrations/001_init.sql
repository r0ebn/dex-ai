-- 001_init.sql — core schema for DEX AI Autonomous Trader.
-- Append-only where audit matters: market_snapshots, ai_decisions, orders, trades, risk_events.

CREATE TABLE IF NOT EXISTS tokens (
  mint            TEXT PRIMARY KEY,
  symbol          TEXT,
  name            TEXT,
  chain_id        TEXT NOT NULL DEFAULT 'solana',
  image_url       TEXT,
  website_url     TEXT,
  first_seen_at   TEXT NOT NULL,
  last_seen_at    TEXT NOT NULL,
  source          TEXT NOT NULL,
  metadata_json   TEXT
);

CREATE TABLE IF NOT EXISTS token_pairs (
  pair_address     TEXT PRIMARY KEY,
  token_mint       TEXT NOT NULL REFERENCES tokens(mint) ON DELETE CASCADE,
  dex_id           TEXT,
  quote_mint       TEXT,
  quote_symbol     TEXT,
  pair_created_at  TEXT,
  price_usd        REAL,
  liquidity_usd    REAL,
  fdv_usd          REAL,
  market_cap_usd   REAL,
  url              TEXT,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_pairs_mint ON token_pairs(token_mint);
CREATE INDEX IF NOT EXISTS idx_token_pairs_liquidity ON token_pairs(liquidity_usd DESC);

CREATE TABLE IF NOT EXISTS market_snapshots (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_address  TEXT NOT NULL,
  token_mint    TEXT NOT NULL,
  captured_at   TEXT NOT NULL,
  price_usd     REAL,
  liquidity_usd REAL,
  fdv_usd       REAL,
  market_cap_usd REAL,
  vol_m5_usd    REAL,
  vol_h1_usd    REAL,
  vol_h6_usd    REAL,
  vol_h24_usd   REAL,
  chg_m5_pct    REAL,
  chg_h1_pct    REAL,
  chg_h6_pct    REAL,
  chg_h24_pct   REAL,
  buys_m5       INTEGER,
  sells_m5      INTEGER,
  buys_h1       INTEGER,
  sells_h1      INTEGER,
  buys_h24      INTEGER,
  sells_h24     INTEGER,
  raw_json      TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_pair_time ON market_snapshots(pair_address, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_snapshots_mint_time ON market_snapshots(token_mint, captured_at DESC);

CREATE TABLE IF NOT EXISTS token_scores (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  token_mint     TEXT NOT NULL REFERENCES tokens(mint) ON DELETE CASCADE,
  pair_address   TEXT NOT NULL,
  scored_at      TEXT NOT NULL,
  total_score    REAL NOT NULL,
  band           TEXT NOT NULL,
  coverage       REAL NOT NULL,
  confounded     INTEGER NOT NULL DEFAULT 0,
  risk_level     TEXT NOT NULL,
  components_json TEXT NOT NULL,
  reasons_json   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scores_mint_time ON token_scores(token_mint, scored_at DESC);
CREATE INDEX IF NOT EXISTS idx_scores_score ON token_scores(total_score DESC);

CREATE TABLE IF NOT EXISTS ai_decisions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at           TEXT NOT NULL,
  token_mint           TEXT NOT NULL,
  pair_address         TEXT,
  symbol               TEXT,
  action               TEXT NOT NULL,
  status               TEXT NOT NULL,
  confidence           REAL,
  price_usd            REAL,
  token_score          REAL,
  risk_level           TEXT,
  risk_score           REAL,
  strategy_key         TEXT,
  proposed_position_usd REAL,
  net_return_estimate_pct REAL,
  entry_json           TEXT,
  exit_json            TEXT,
  market_json          TEXT,
  reasoning            TEXT NOT NULL,
  model_version        TEXT NOT NULL,
  trade_id             INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decisions_time ON ai_decisions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_mint ON ai_decisions(token_mint, created_at DESC);

CREATE TABLE IF NOT EXISTS strategies (
  key          TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 0,
  version      INTEGER NOT NULL DEFAULT 1,
  params_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS strategy_performance (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_key  TEXT NOT NULL REFERENCES strategies(key) ON DELETE CASCADE,
  as_of         TEXT NOT NULL,
  trades        INTEGER NOT NULL DEFAULT 0,
  wins          INTEGER NOT NULL DEFAULT 0,
  losses        INTEGER NOT NULL DEFAULT 0,
  net_pnl_usd   REAL NOT NULL DEFAULT 0,
  profit_factor REAL,
  expectancy_usd REAL,
  max_drawdown_pct REAL,
  metrics_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_strat_perf_key ON strategy_performance(strategy_key, as_of DESC);

CREATE TABLE IF NOT EXISTS wallets (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  label          TEXT NOT NULL,
  address        TEXT NOT NULL UNIQUE,
  kind           TEXT NOT NULL DEFAULT 'trading',
  is_primary     INTEGER NOT NULL DEFAULT 0,
  encrypted_key  TEXT,
  created_at     TEXT NOT NULL,
  verified_at    TEXT
);

CREATE TABLE IF NOT EXISTS positions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  token_mint       TEXT NOT NULL,
  pair_address     TEXT NOT NULL,
  symbol           TEXT,
  strategy_key     TEXT,
  mode             TEXT NOT NULL DEFAULT 'paper',
  state            TEXT NOT NULL DEFAULT 'open',
  opened_at        TEXT NOT NULL,
  closed_at        TEXT,
  entry_price      REAL NOT NULL,
  entry_amount_usd REAL NOT NULL,
  token_amount     REAL NOT NULL,
  qty_remaining    REAL NOT NULL,
  cost_basis_usd   REAL NOT NULL,
  take_profit_pct  REAL NOT NULL,
  stop_loss_pct    REAL NOT NULL,
  trailing_stop_pct REAL NOT NULL,
  high_water_price REAL,
  stop_price       REAL,
  last_price       REAL,
  last_checked_at  TEXT,
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  fees_usd         REAL NOT NULL DEFAULT 0,
  exit_reason      TEXT,
  decision_id      INTEGER REFERENCES ai_decisions(id),
  notes            TEXT
);
CREATE INDEX IF NOT EXISTS idx_positions_state ON positions(state, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_positions_mint ON positions(token_mint);

CREATE TABLE IF NOT EXISTS orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  position_id      INTEGER REFERENCES positions(id),
  token_mint       TEXT NOT NULL,
  pair_address     TEXT,
  side             TEXT NOT NULL,
  mode             TEXT NOT NULL DEFAULT 'paper',
  status           TEXT NOT NULL,
  amount_usd       REAL,
  token_amount     REAL,
  expected_price   REAL,
  executed_price   REAL,
  slippage_bps     REAL,
  price_impact_pct REAL,
  fee_usd          REAL,
  signature        TEXT,
  error            TEXT,
  raw_json         TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_mint ON orders(token_mint);

CREATE TABLE IF NOT EXISTS trades (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id       INTEGER REFERENCES orders(id),
  position_id    INTEGER REFERENCES positions(id),
  token_mint     TEXT NOT NULL,
  symbol         TEXT,
  side           TEXT NOT NULL,
  mode           TEXT NOT NULL DEFAULT 'paper',
  executed_at    TEXT NOT NULL,
  price          REAL NOT NULL,
  amount_usd     REAL NOT NULL,
  token_amount   REAL NOT NULL,
  gross_pnl_usd  REAL,
  fees_usd       REAL NOT NULL DEFAULT 0,
  net_pnl_usd    REAL,
  strategy_key   TEXT,
  signature      TEXT
);
CREATE INDEX IF NOT EXISTS idx_trades_time ON trades(executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_position ON trades(position_id);

CREATE TABLE IF NOT EXISTS portfolio (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  mode                TEXT NOT NULL UNIQUE,
  starting_capital_usd REAL NOT NULL,
  cash_usd            REAL NOT NULL,
  reserved_usd        REAL NOT NULL DEFAULT 0,
  realized_pnl_usd    REAL NOT NULL DEFAULT 0,
  fees_paid_usd       REAL NOT NULL DEFAULT 0,
  high_water_usd      REAL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_performance (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  trading_day       TEXT NOT NULL,
  mode              TEXT NOT NULL DEFAULT 'paper',
  starting_equity   REAL NOT NULL,
  ending_equity     REAL NOT NULL,
  realized_pnl_usd  REAL NOT NULL DEFAULT 0,
  unrealized_pnl_usd REAL NOT NULL DEFAULT 0,
  trades            INTEGER NOT NULL DEFAULT 0,
  wins              INTEGER NOT NULL DEFAULT 0,
  losses            INTEGER NOT NULL DEFAULT 0,
  fees_usd          REAL NOT NULL DEFAULT 0,
  UNIQUE(trading_day, mode)
);

CREATE TABLE IF NOT EXISTS risk_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  severity    TEXT NOT NULL,
  code        TEXT NOT NULL,
  token_mint  TEXT,
  message     TEXT NOT NULL,
  meta_json   TEXT,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_risk_time ON risk_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_risk_severity ON risk_events(severity, created_at DESC);

CREATE TABLE IF NOT EXISTS system_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  level       TEXT NOT NULL,
  scope       TEXT NOT NULL,
  message     TEXT NOT NULL,
  meta_json   TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_time ON system_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_level ON system_logs(level, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS circuit_breakers (
  key        TEXT PRIMARY KEY,
  state      TEXT NOT NULL DEFAULT 'closed',
  reason     TEXT,
  tripped_at TEXT,
  reset_at   TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_state (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
