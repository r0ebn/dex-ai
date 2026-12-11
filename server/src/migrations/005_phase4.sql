-- Phase 4: Telegram audit trail, versioned strategies, backtest evidence.

CREATE TABLE IF NOT EXISTS strategy_versions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_key  TEXT NOT NULL REFERENCES strategies(key) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  changed_at    TEXT NOT NULL,
  changed_by    TEXT NOT NULL,
  params_json   TEXT NOT NULL,
  note          TEXT,
  UNIQUE(strategy_key, version)
);
CREATE INDEX IF NOT EXISTS idx_strategy_versions_key ON strategy_versions(strategy_key, version DESC);

CREATE TABLE IF NOT EXISTS backtest_runs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at       TEXT NOT NULL,
  strategy_key     TEXT NOT NULL,
  strategy_version INTEGER NOT NULL,
  params_json      TEXT NOT NULL,
  split_json       TEXT NOT NULL,
  train_json       TEXT NOT NULL,
  validation_json  TEXT NOT NULL,
  test_json        TEXT NOT NULL,
  data_json        TEXT NOT NULL,
  tuning_json      TEXT,
  verdict          TEXT NOT NULL,
  headline         TEXT NOT NULL,
  duration_ms      INTEGER,
  actor            TEXT NOT NULL DEFAULT 'dashboard'
);
CREATE INDEX IF NOT EXISTS idx_backtest_created ON backtest_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_backtest_strategy ON backtest_runs(strategy_key, created_at DESC);

-- Every inbound command and outbound notification is recorded here. Only a short
-- preview is stored; the bot token and any secret are never written.
CREATE TABLE IF NOT EXISTS telegram_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  direction   TEXT NOT NULL,
  chat_id     TEXT,
  user_id     TEXT,
  kind        TEXT,
  status      TEXT NOT NULL,
  detail      TEXT,
  preview     TEXT
);
CREATE INDEX IF NOT EXISTS idx_telegram_created ON telegram_messages(created_at DESC);
