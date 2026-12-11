-- 009_wallet_export.sql — one-time tickets for the private-key export flow.
-- Only the SHA-256 digest of a ticket is stored; the ticket itself lives in the owner's browser for
-- at most a minute. Nothing here holds key material: the seed stays in wallets.encrypted_seed.
CREATE TABLE IF NOT EXISTS wallet_export_tickets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id   INTEGER NOT NULL REFERENCES wallets(id),
  session_id  TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  issued_at   TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_wallet_export_tickets_wallet ON wallet_export_tickets (wallet_id, issued_at DESC);
