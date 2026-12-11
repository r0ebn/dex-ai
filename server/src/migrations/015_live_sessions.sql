-- 015_live_sessions.sql — real live sessions, fully separate from paper.
-- Additive only: paper sessions, ledgers, positions and history are untouched.
-- A live position/trade/order carries mode='live' plus the live session id in
-- the existing session_id columns (live ids start with ls_, paper with ps_).

CREATE TABLE IF NOT EXISTS live_sessions (
  id                    TEXT PRIMARY KEY,
  status                TEXT NOT NULL CHECK (status IN ('running','stopped')),
  started_at            TEXT NOT NULL,
  stopped_at            TEXT,
  stop_reason           TEXT,
  wallet_address        TEXT NOT NULL,
  -- The money the owner put on the ticket, and what the wallet held at start.
  budget_sol_lamports   TEXT NOT NULL,
  starting_sol_lamports TEXT NOT NULL,
  sol_price_usd         REAL,
  strategy_config_json  TEXT NOT NULL,
  last_reconciled_at    TEXT,
  reconcile_json        TEXT,
  note                  TEXT
);
CREATE INDEX IF NOT EXISTS idx_live_sessions_status ON live_sessions(status, started_at DESC);

CREATE TABLE IF NOT EXISTS live_session_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  session_id  TEXT,
  action      TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_live_events_session ON live_session_events(session_id, id DESC);

-- A live position must remember its token decimals: selling the wrong power of
-- ten is the classic live-money bug, and the mint should not have to be
-- re-asked (or trusted differently) at exit time. NULL = paper / pre-live row.
ALTER TABLE positions ADD COLUMN token_decimals INTEGER;

-- The exact live order request (no secrets: mints, sizes, brakes, session), so
-- an order whose confirmation timed out can be resolved against the chain
-- later — after a restart too — instead of ever being blindly retried.
ALTER TABLE orders ADD COLUMN request_json TEXT;
