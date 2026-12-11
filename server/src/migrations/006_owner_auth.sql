-- Private single-owner authentication. Passphrases are stored only as a salted scrypt hash;
-- sessions hold the SHA-256 of the cookie token, so the database alone never yields a usable
-- credential. Nothing in this schema is ever returned to a client verbatim.

CREATE TABLE IF NOT EXISTS owner_credentials (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  algorithm       TEXT NOT NULL,
  params_json     TEXT NOT NULL,
  salt            TEXT NOT NULL,
  passphrase_hash TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_sessions (
  id           TEXT PRIMARY KEY,          -- sha256 of the cookie token (hex)
  csrf_token   TEXT NOT NULL,             -- double-submit token, only valid with this cookie
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,             -- absolute expiry
  ip           TEXT,
  user_agent   TEXT
);

CREATE INDEX IF NOT EXISTS idx_owner_sessions_expires ON owner_sessions (expires_at);

CREATE TABLE IF NOT EXISTS owner_login_attempts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  attempted_at TEXT NOT NULL,
  ip           TEXT,
  ok           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_owner_login_attempts_at ON owner_login_attempts (attempted_at);
