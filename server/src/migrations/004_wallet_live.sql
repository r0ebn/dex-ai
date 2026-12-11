-- 004_wallet_live.sql — Phase 3: dedicated trading wallet, live gates, on-chain execution records.
-- 001 already created a placeholder `wallets` table (kind/is_primary/encrypted_key); this migration
-- adds the columns the Phase 3 keystore and verification flow need, so nothing is recreated.
-- The seed is stored only as an AES-256-GCM ciphertext blob. The API never reads it.

ALTER TABLE wallets ADD COLUMN encrypted_seed TEXT;
ALTER TABLE wallets ADD COLUMN verify_nonce TEXT;
ALTER TABLE wallets ADD COLUMN verify_nonce_issued_at TEXT;
ALTER TABLE wallets ADD COLUMN verify_nonce_expires_at TEXT;
ALTER TABLE wallets ADD COLUMN last_unlock_at TEXT;
ALTER TABLE wallets ADD COLUMN is_active INTEGER NOT NULL DEFAULT 0;

-- One row per run of the security suite (`npm --prefix server run security:check`). The live gate
-- reads only the newest row, so a regression since the last run blocks live mode.
CREATE TABLE IF NOT EXISTS security_checks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at     TEXT NOT NULL,
  passed     INTEGER NOT NULL,
  total      INTEGER NOT NULL,
  failed     INTEGER NOT NULL,
  details    TEXT
);

CREATE TABLE IF NOT EXISTS live_authorizations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  authorized_at  TEXT NOT NULL,
  revoked_at     TEXT,
  wallet_address TEXT NOT NULL,
  phrase         TEXT NOT NULL
);

ALTER TABLE orders ADD COLUMN wallet_address TEXT;
ALTER TABLE orders ADD COLUMN confirmed_slot INTEGER;
ALTER TABLE orders ADD COLUMN confirmed_at TEXT;
ALTER TABLE orders ADD COLUMN onchain_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN quote_out_amount TEXT;
ALTER TABLE orders ADD COLUMN verified_out_amount TEXT;
ALTER TABLE orders ADD COLUMN rehearsal INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_orders_signature ON orders(signature);
CREATE INDEX IF NOT EXISTS idx_wallets_active ON wallets(is_active);
