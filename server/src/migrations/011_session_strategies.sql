-- 011_session_strategies.sql — immutable strategy selection per paper session.
--
-- A session records exactly which strategies were selected when it started, with the version
-- of each strategy at that moment. The snapshot is written once and never updated, so a
-- historical session always reports the configuration it traded under. Sessions created before
-- this migration keep NULL here and are surfaced as "legacy" (no selection recorded).
ALTER TABLE paper_sessions ADD COLUMN strategy_config_json TEXT;

-- The scanner interval in force when the session started, snapshotted with the strategy selection
-- so a session's configuration stays readable after the global setting changes.
ALTER TABLE paper_sessions ADD COLUMN scan_interval_seconds INTEGER;

-- Every paper order carries the strategy that originated it, matching the position and trade
-- rows the fill later writes.
ALTER TABLE orders ADD COLUMN strategy_key TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_strategy ON orders(strategy_key);
