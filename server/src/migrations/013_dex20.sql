-- 013_dex20.sql — DEX AI 2.0: behaviour data, lanes, guards, shadow tracking.
-- Additive only: no existing table is recreated, no row is rewritten or deleted.
-- Session isolation, carryover and ledgers are untouched.

-- Behaviour windows the scanner already receives from DexScreener but did not keep:
-- h6 transactions (m5/h1/h24 were stored since 001), the paid-boost amount, and the
-- pair age at capture time (pair_created_at lives on token_pairs, but the age a
-- decision actually saw belongs on the snapshot).
ALTER TABLE market_snapshots ADD COLUMN buys_h6 INTEGER;
ALTER TABLE market_snapshots ADD COLUMN sells_h6 INTEGER;
ALTER TABLE market_snapshots ADD COLUMN boost_active REAL;
ALTER TABLE market_snapshots ADD COLUMN pair_age_minutes REAL;

-- Lane stamp + the full signal bundle (pattern, pressure, acceleration, wash,
-- season, guard verdicts, score components, story) as JSON, on the decision that
-- proposed the trade and on the position that was opened. NULL = pre-2.0 row.
ALTER TABLE ai_decisions ADD COLUMN lane TEXT;
ALTER TABLE ai_decisions ADD COLUMN signals_json TEXT;
ALTER TABLE positions ADD COLUMN lane TEXT;
ALTER TABLE positions ADD COLUMN signals_json TEXT;

-- One row per outbound guard/intelligence call, so monthly and daily budgets are
-- enforced from the database (surviving restarts) and reported honestly.
CREATE TABLE IF NOT EXISTS provider_usage (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  provider    TEXT NOT NULL,
  called_at   TEXT NOT NULL,
  ok          INTEGER NOT NULL DEFAULT 1,
  detail      TEXT
);
CREATE INDEX IF NOT EXISTS idx_provider_usage ON provider_usage(provider, called_at DESC);

-- Per-mint cache for RugCheck / Solana Tracker / Monid narrative verdicts.
-- The payload is our own parsed verdict, never a credential or a raw secret.
CREATE TABLE IF NOT EXISTS token_guard_cache (
  token_mint   TEXT NOT NULL,
  provider     TEXT NOT NULL,
  fetched_at   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (token_mint, provider)
);

-- Shadow mode: candidates the gates refused, kept with the price and signals at
-- refusal time so their later fate can be measured from prices the scanner
-- already collected. Nothing here ever places an order.
CREATE TABLE IF NOT EXISTS shadow_candidates (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at      TEXT NOT NULL,
  token_mint      TEXT NOT NULL,
  pair_address    TEXT,
  symbol          TEXT,
  strategy_key    TEXT,
  reason          TEXT NOT NULL,
  price_usd       REAL,
  score           REAL,
  signals_json    TEXT,
  last_price_usd  REAL,
  last_checked_at TEXT,
  outcome_pct     REAL
);
CREATE INDEX IF NOT EXISTS idx_shadow_mint_time ON shadow_candidates(token_mint, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shadow_time ON shadow_candidates(created_at DESC);
