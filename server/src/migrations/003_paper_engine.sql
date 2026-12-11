-- 003_paper_engine.sql — fields and tables the paper execution engine needs.

ALTER TABLE positions ADD COLUMN entry_liquidity_usd REAL;
ALTER TABLE positions ADD COLUMN last_liquidity_usd REAL;
ALTER TABLE positions ADD COLUMN entry_fee_usd REAL NOT NULL DEFAULT 0;
ALTER TABLE positions ADD COLUMN quote_source TEXT;

CREATE TABLE IF NOT EXISTS equity_snapshots (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at       TEXT NOT NULL,
  mode              TEXT NOT NULL DEFAULT 'paper',
  equity_usd        REAL NOT NULL,
  cash_usd          REAL NOT NULL,
  invested_usd      REAL NOT NULL,
  realized_pnl_usd  REAL NOT NULL,
  unrealized_pnl_usd REAL NOT NULL,
  drawdown_pct      REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_equity_snapshots_time ON equity_snapshots(mode, captured_at);
CREATE INDEX IF NOT EXISTS idx_positions_state_mode ON positions(state, mode);
CREATE INDEX IF NOT EXISTS idx_trades_executed ON trades(mode, executed_at);
CREATE INDEX IF NOT EXISTS idx_orders_position ON orders(position_id);
