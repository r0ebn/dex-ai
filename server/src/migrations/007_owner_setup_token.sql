-- One-time owner setup token. First-run setup is the only route that can create the owner
-- credential, so it must not be open to whoever loads the page: the caller has to present a token
-- that only exists on the server host (file, 0600) or in the deployment secret store.
-- Only the SHA-256 of the token is stored here; the plaintext never touches the database.

CREATE TABLE IF NOT EXISTS owner_setup_token (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash  TEXT NOT NULL,
  source      TEXT NOT NULL,              -- 'env' | 'file'
  issued_at   TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
