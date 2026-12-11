-- 012_paper_session_ledgers.sql
-- Isolate cash, realised P&L, fees and daily rollups for each paper session.
-- Existing running session is seeded from the legacy portfolio before boot finalisation.
CREATE TABLE IF NOT EXISTS paper_session_ledgers (
  session_id TEXT PRIMARY KEY,
  starting_capital_usd REAL NOT NULL,
  cash_usd REAL NOT NULL,
  reserved_usd REAL NOT NULL DEFAULT 0,
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  fees_paid_usd REAL NOT NULL DEFAULT 0,
  high_water_usd REAL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO paper_session_ledgers
  (session_id, starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd, updated_at)
SELECT s.id, p.starting_capital_usd, p.cash_usd, p.reserved_usd, p.realized_pnl_usd,
       p.fees_paid_usd, p.high_water_usd, p.updated_at
FROM paper_sessions s
JOIN portfolio p ON p.mode = 'paper'
WHERE s.status = 'running';

CREATE TABLE IF NOT EXISTS paper_session_daily_performance (
  session_id TEXT NOT NULL,
  trading_day TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'paper',
  starting_equity REAL NOT NULL,
  ending_equity REAL NOT NULL,
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  unrealized_pnl_usd REAL NOT NULL DEFAULT 0,
  trades INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  fees_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, trading_day)
);
CREATE INDEX IF NOT EXISTS idx_paper_session_daily_day
  ON paper_session_daily_performance(trading_day DESC);

-- Preserve any session attribution already present in daily_performance without rewriting it.
INSERT OR IGNORE INTO paper_session_daily_performance
  (session_id, trading_day, mode, starting_equity, ending_equity, realized_pnl_usd,
   unrealized_pnl_usd, trades, wins, losses, fees_usd)
SELECT session_id, trading_day, mode, starting_equity, ending_equity, realized_pnl_usd,
       unrealized_pnl_usd, trades, wins, losses, fees_usd
FROM daily_performance
WHERE session_id IS NOT NULL;
