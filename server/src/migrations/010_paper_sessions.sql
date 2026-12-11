-- 010_paper_sessions.sql — owner-controlled paper trading sessions.
--
-- A session is one bounded paper run with its own starting equity. Ending a session freezes its
-- final accounting on the row and archives (never deletes, never transfers) its open positions.
-- Orders, trades, positions, equity snapshots and daily rollups carry the session they belong to,
-- so a new $100 run never inherits an older run's P&L.
--
-- The global run control is settings.paper_trading_state; its initial value is 'stopped'. These
-- columns are additive: existing rows keep session_id NULL and are read as legacy history.

CREATE TABLE IF NOT EXISTS paper_sessions (
  id                   TEXT PRIMARY KEY,
  status               TEXT NOT NULL CHECK (status IN ('running', 'stopped')),
  started_at           TEXT NOT NULL,
  stopped_at           TEXT,
  starting_equity_usd  REAL NOT NULL,
  final_equity_usd     REAL,
  realized_pnl_usd     REAL,
  fees_usd             REAL,
  open_positions       INTEGER NOT NULL DEFAULT 0,
  note                 TEXT
);

-- At most one running session at a time.
CREATE UNIQUE INDEX IF NOT EXISTS ux_paper_sessions_running
  ON paper_sessions(status) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS paper_trading_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('started', 'stopped', 'session_started', 'session_finalised')),
  session_id  TEXT,
  actor       TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_paper_events_time ON paper_trading_events(created_at DESC);

ALTER TABLE positions ADD COLUMN session_id TEXT;
ALTER TABLE orders ADD COLUMN session_id TEXT;
ALTER TABLE trades ADD COLUMN session_id TEXT;
ALTER TABLE equity_snapshots ADD COLUMN session_id TEXT;
ALTER TABLE daily_performance ADD COLUMN session_id TEXT;

CREATE INDEX IF NOT EXISTS idx_positions_session ON positions(session_id, state);
CREATE INDEX IF NOT EXISTS idx_orders_session ON orders(session_id);
CREATE INDEX IF NOT EXISTS idx_trades_session ON trades(session_id);

-- The scanner runs hourly by default and the supported set includes 4 hours. The 180 s value was
-- the old default and would otherwise survive in an existing database.
UPDATE settings
   SET value = '3600', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE key = 'scan_interval_seconds' AND value = '180';
