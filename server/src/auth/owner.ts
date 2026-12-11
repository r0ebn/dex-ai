/**
 * Single-owner credentials and sessions.
 *
 * The owner exists exactly once (a CHECK-enforced row), proves identity with a passphrase that is
 * only ever stored as a salted scrypt hash, and holds a server-side session whose cookie token is
 * stored as a SHA-256 digest. Nothing here is exported through the API: the only things a client
 * ever sees are the session cookie and its CSRF token.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/client.js';

/** Owner passphrases are longer than wallet passphrases: this one is the only door to the API. */
export const MIN_OWNER_PASSPHRASE_LENGTH = 12;
export const OWNER_COOKIE = 'dex_owner_session';
export const OWNER_CSRF_HEADER = 'x-csrf-token';

/** scrypt cost: ~100 ms per verification on this hardware, ~32 MB of memory. */
const SCRYPT_PARAMS = { N: 32_768, r: 8, p: 1, keylen: 32 } as const;
const MAXMEM = 96 * 1024 * 1024;

export const SESSION_TTL_MS = 12 * 60 * 60_000;
export const SESSION_IDLE_MS = 60 * 60_000;

/** Failed logins allowed per address inside the window before the door locks. */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60_000;

interface CredentialRow {
  algorithm: string;
  params_json: string;
  salt: string;
  passphrase_hash: string;
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function scryptHash(passphrase: string, saltHex: string): Buffer {
  const salt = Buffer.from(saltHex, 'hex');
  return scryptSync(passphrase.normalize('NFKC'), salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: MAXMEM,
  });
}

function equalDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function hasOwnerPassphrase(db: Db): boolean {
  const row = db.prepare('SELECT 1 AS present FROM owner_credentials WHERE id = 1').get() as
    | { present: number }
    | undefined;
  return Boolean(row);
}

/**
 * Creates or replaces the owner passphrase. Callers must already have proven ownership (the setup
 * route only works while no passphrase exists).
 */
export function setOwnerPassphrase(db: Db, passphrase: string, now = new Date()): void {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_OWNER_PASSPHRASE_LENGTH) {
    throw new Error(`owner passphrase must be at least ${MIN_OWNER_PASSPHRASE_LENGTH} characters`);
  }
  if (passphrase.length > 200) throw new Error('owner passphrase must be at most 200 characters');
  const salt = randomBytes(16).toString('hex');
  const hash = scryptHash(passphrase, salt).toString('hex');
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO owner_credentials (id, algorithm, params_json, salt, passphrase_hash, created_at, updated_at)
     VALUES (1, 'scrypt', ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       algorithm = excluded.algorithm,
       params_json = excluded.params_json,
       salt = excluded.salt,
       passphrase_hash = excluded.passphrase_hash,
       updated_at = excluded.updated_at`,
  ).run(
    JSON.stringify({ ...SCRYPT_PARAMS, maxmem: MAXMEM }),
    salt,
    hash,
    at,
    at,
  );
  // A passphrase change invalidates every existing session.
  db.prepare('DELETE FROM owner_sessions').run();
}

/** Constant-time verification. A missing credential is a failed verification, never an error path. */
export function verifyOwnerPassphrase(db: Db, passphrase: string): boolean {
  const row = db
    .prepare('SELECT algorithm, params_json, salt, passphrase_hash FROM owner_credentials WHERE id = 1')
    .get() as CredentialRow | undefined;
  if (!row || row.algorithm !== 'scrypt') return false;
  if (typeof passphrase !== 'string' || passphrase.length === 0 || passphrase.length > 200) return false;
  let candidate: string;
  try {
    candidate = scryptHash(passphrase, row.salt).toString('hex');
  } catch {
    return false;
  }
  return equalDigest(candidate, row.passphrase_hash);
}

export interface OwnerSession {
  /** sha256 digest of the cookie token; the primary key. */
  id: string;
  csrfToken: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface IssuedSession {
  /** Raw cookie token. Returned once, never stored. */
  token: string;
  session: OwnerSession;
}

interface SessionRow {
  id: string;
  csrf_token: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

const toSession = (row: SessionRow): OwnerSession => ({
  id: row.id,
  csrfToken: row.csrf_token,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  expiresAt: row.expires_at,
});

export function issueOwnerSession(
  db: Db,
  opts: { ip?: string | null; userAgent?: string | null; now?: Date; ttlMs?: number } = {},
): IssuedSession {
  const now = opts.now ?? new Date();
  const ttlMs = opts.ttlMs ?? SESSION_TTL_MS;
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  const row: SessionRow = {
    id: sha256(token),
    csrf_token: csrfToken,
    created_at: now.toISOString(),
    last_seen_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttlMs).toISOString(),
  };
  db.prepare(
    `INSERT INTO owner_sessions (id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.csrf_token,
    row.created_at,
    row.last_seen_at,
    row.expires_at,
    opts.ip ?? null,
    opts.userAgent ? opts.userAgent.slice(0, 300) : null,
  );
  db.prepare('DELETE FROM owner_sessions WHERE expires_at <= ?').run(now.toISOString());
  return { token, session: toSession(row) };
}

/**
 * Resolves a cookie token to a live session. Expired, idle and unknown tokens are deleted (when
 * known) and return null; `touch` advances last_seen_at so idle expiry is sliding.
 */
export function readOwnerSession(
  db: Db,
  token: string | undefined,
  opts: { now?: Date; idleMs?: number; touch?: boolean } = {},
): OwnerSession | null {
  if (!token || typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const now = opts.now ?? new Date();
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS;
  const id = sha256(token);
  const row = db.prepare('SELECT * FROM owner_sessions WHERE id = ?').get(id) as SessionRow | undefined;
  if (!row) return null;
  const expired = Date.parse(row.expires_at) <= now.getTime();
  const idle = now.getTime() - Date.parse(row.last_seen_at) > idleMs;
  if (expired || idle) {
    db.prepare('DELETE FROM owner_sessions WHERE id = ?').run(id);
    return null;
  }
  if (opts.touch !== false) {
    const at = now.toISOString();
    db.prepare('UPDATE owner_sessions SET last_seen_at = ? WHERE id = ?').run(at, id);
    row.last_seen_at = at;
  }
  return toSession(row);
}

export function revokeOwnerSession(db: Db, token: string | undefined): boolean {
  if (!token) return false;
  const result = db.prepare('DELETE FROM owner_sessions WHERE id = ?').run(sha256(token));
  return result.changes > 0;
}

export function revokeAllOwnerSessions(db: Db): number {
  return db.prepare('DELETE FROM owner_sessions').run().changes;
}

export function countActiveSessions(db: Db, now = new Date()): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM owner_sessions WHERE expires_at > ?').get(now.toISOString()) as {
    n: number;
  };
  return row.n;
}

export function csrfMatches(session: OwnerSession, headerValue: unknown): boolean {
  if (typeof headerValue !== 'string' || headerValue.length === 0) return false;
  const expected = Buffer.from(session.csrfToken, 'utf8');
  const provided = Buffer.from(headerValue, 'utf8');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export interface LockoutState {
  locked: boolean;
  failures: number;
  retryAfterSeconds: number;
}

/**
 * Brute-force guard persisted in SQLite (a restart does not clear it): failures since the last
 * successful login, inside the window, per address.
 */
export function loginLockout(db: Db, ip: string | undefined, now = new Date()): LockoutState {
  const since = new Date(now.getTime() - LOGIN_WINDOW_MS).toISOString();
  const lastSuccess = db
    .prepare(`SELECT MAX(attempted_at) AS at FROM owner_login_attempts WHERE ok = 1`)
    .get() as { at: string | null };
  const from = lastSuccess.at && lastSuccess.at > since ? lastSuccess.at : since;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n, MIN(attempted_at) AS first_at
         FROM owner_login_attempts
        WHERE ok = 0 AND ip = ? AND attempted_at > ?`,
    )
    .get(ip ?? '', from) as { n: number; first_at: string | null };
  const failures = row.n;
  if (failures < LOGIN_MAX_FAILURES) return { locked: false, failures, retryAfterSeconds: 0 };
  const oldest = row.first_at ? Date.parse(row.first_at) : now.getTime();
  const retryAfterSeconds = Math.max(1, Math.ceil((oldest + LOGIN_WINDOW_MS - now.getTime()) / 1000));
  return { locked: true, failures, retryAfterSeconds };
}

export function recordLoginAttempt(db: Db, ip: string | undefined, ok: boolean, now = new Date()): void {
  db.prepare('INSERT INTO owner_login_attempts (attempted_at, ip, ok) VALUES (?, ?, ?)').run(
    now.toISOString(),
    ip ?? '',
    ok ? 1 : 0,
  );
  db.prepare('DELETE FROM owner_login_attempts WHERE attempted_at < ?').run(
    new Date(now.getTime() - 7 * 24 * 60 * 60_000).toISOString(),
  );
}
