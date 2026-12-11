-- 008_chart.sql — Chart Intelligence Engine storage.
-- Additive only: new tables, no change to any existing table or row.

-- Completed OHLCV candles per pool and timeframe. (pair, tf, bucket) is unique so a refetch
-- updates rather than duplicates. `source` records the provider; nothing is ever back-filled.
CREATE TABLE IF NOT EXISTS candles (
  pair_address TEXT NOT NULL,
  token_mint TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,          -- epoch seconds, UTC bucket open
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume_usd REAL NOT NULL,
  source TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (pair_address, timeframe, bucket_start)
);
CREATE INDEX IF NOT EXISTS idx_candles_mint_tf ON candles (token_mint, timeframe, bucket_start DESC);

-- One row per chart analysis run. Kept for the dashboard, Telegram and historical signal review.
CREATE TABLE IF NOT EXISTS chart_analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_mint TEXT NOT NULL,
  symbol TEXT,
  pair_address TEXT NOT NULL,
  analyzed_at TEXT NOT NULL,
  price_usd REAL NOT NULL,
  score REAL,
  classification TEXT NOT NULL,
  timeframe_agreement REAL,
  conflict INTEGER NOT NULL DEFAULT 0,
  engine_version TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chart_analyses_mint ON chart_analyses (token_mint, analyzed_at DESC);

-- Latest analysis per token, so a scan can read the cached conclusion without recomputing.
CREATE TABLE IF NOT EXISTS chart_latest (
  token_mint TEXT PRIMARY KEY,
  analyzed_at TEXT NOT NULL,
  classification TEXT NOT NULL,
  score REAL,
  payload_json TEXT NOT NULL
);

-- Backtest comparison runs (baseline vs chart-filtered) over real candles.
CREATE TABLE IF NOT EXISTS chart_studies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  token_mint TEXT NOT NULL,
  symbol TEXT,
  timeframe TEXT NOT NULL,
  bars INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
