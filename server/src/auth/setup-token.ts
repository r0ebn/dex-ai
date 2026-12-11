/**
 * One-time token that gates first-run owner setup.
 *
 * Creating the owner credential is the one action that must not be reachable by an anonymous
 * visitor of the preview URL: whoever arrives first would otherwise become the owner. So setup
 * demands a token that only exists on the server host or in the deployment secret store:
 *
 *  - `OWNER_SETUP_TOKEN` from the environment wins when present and at least
 *    `MIN_SETUP_TOKEN_LENGTH` characters long (Vault / host secret).
 *  - A present but unusable token — shorter than `MIN_SETUP_TOKEN_LENGTH`, or nothing but
 *    whitespace — is a configuration error: setup is cleared and stays locked, so a deployment that
 *    meant to gate setup with its own secret never falls back to another one.
 *  - An empty value (`OWNER_SETUP_TOKEN=`, or an empty placeholder injected by the secret store)
 *    counts as unset, because an empty environment value is indistinguishable from a missing one;
 *    it falls through to the generated file token rather than locking a fresh install out.
 *  - Otherwise a 32-byte token is generated at boot and written to `<db dir>/owner-setup-token`
 *    with mode 0600. The plaintext is never logged, never returned by the API, and never stored.
 *    When no host file can be written (in-memory or pathless database, unwritable directory) the
 *    generated token is discarded and setup stays locked.
 *
 * The database keeps only its SHA-256, the token is single-use (consumed by a successful setup)
 * and it expires after 24 h. Setup with no valid token is refused, so an unconfigured deployment is
 * closed and an anonymous visitor of the preview URL cannot claim ownership.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { hasOwnerPassphrase } from './owner.js';

export const SETUP_TOKEN_FILENAME = 'owner-setup-token';
export const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** An operator-supplied token shorter than this is rejected: setup stays locked rather than arming another token. */
export const MIN_SETUP_TOKEN_LENGTH = 24;

interface SetupTokenRow {
  token_hash: string;
  source: 'env' | 'file';
  issued_at: string;
  expires_at: string;
}

const digest = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();
const digestHex = (token: string): string => digest(token).toString('hex');

export function setupTokenPath(dbPath: string | undefined): string | undefined {
  if (!dbPath || dbPath === ':memory:') return undefined;
  return path.join(path.dirname(path.resolve(dbPath)), SETUP_TOKEN_FILENAME);
}

function readRow(db: Db): SetupTokenRow | undefined {
  try {
    return db.prepare('SELECT token_hash, source, issued_at, expires_at FROM owner_setup_token WHERE id = 1').get() as
      | SetupTokenRow
      | undefined;
  } catch {
    return undefined;
  }
}

function writeRow(db: Db, token: string, source: 'env' | 'file', at: Date): void {
  db.prepare(
    `INSERT INTO owner_setup_token (id, token_hash, source, issued_at, expires_at) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash, source = excluded.source,
       issued_at = excluded.issued_at, expires_at = excluded.expires_at`,
  ).run(digestHex(token), source, at.toISOString(), new Date(at.getTime() + SETUP_TOKEN_TTL_MS).toISOString());
}

function removeTokenFile(dbPath: string | undefined): void {
  const file = setupTokenPath(dbPath);
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* best effort: a token file that cannot be removed is still useless once its row is gone */
  }
}

export function clearSetupToken(db: Db): void {
  db.prepare('DELETE FROM owner_setup_token WHERE id = 1').run();
}

/** True when setup is closed: an owner exists, or no unexpired token is armed (fail closed). */
export function setupLocked(db: Db, at: Date = new Date()): boolean {
  if (hasOwnerPassphrase(db)) return true;
  const row = readRow(db);
  return !row || new Date(row.expires_at).getTime() <= at.getTime();
}

/** Constant-time check of a presented token against the stored hash. */
export function verifySetupToken(db: Db, provided: unknown, at: Date = new Date()): boolean {
  if (typeof provided !== 'string') return false;
  const row = readRow(db);
  if (!row || new Date(row.expires_at).getTime() <= at.getTime()) return false;
  const expected = Buffer.from(row.token_hash, 'hex');
  const actual = digest(provided);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** A successful setup burns the token, so a leaked copy cannot be replayed. */
export function consumeSetupToken(db: Db, dbPath: string | undefined): void {
  clearSetupToken(db);
  removeTokenFile(dbPath);
}

export interface BootstrapOptions {
  db: Db;
  logger: Logger;
  /** Database file path, used for the token file location; ':memory:' writes no file. */
  dbPath?: string;
  /** OWNER_SETUP_TOKEN from the environment. */
  envToken?: string;
  now?: () => Date;
}

/**
 * Makes sure an unconfigured owner has exactly one valid setup token. An owner passphrase that
 * already exists closes setup for good and deletes any leftover token.
 */
export function bootstrapSetupToken({ db, logger, dbPath, envToken, now }: BootstrapOptions): void {
  const at = now ? now() : new Date();
  if (hasOwnerPassphrase(db)) {
    clearSetupToken(db);
    removeTokenFile(dbPath);
    return;
  }

  const row = readRow(db);
  const file = setupTokenPath(dbPath);
  const fileUsable =
    row?.source === 'file' &&
    new Date(row.expires_at).getTime() > at.getTime() &&
    file !== undefined &&
    fs.existsSync(file);

  const env = envToken?.trim();
  if (env && env.length >= MIN_SETUP_TOKEN_LENGTH) {
    writeRow(db, env, 'env', at);
    removeTokenFile(dbPath);
    logger.info('auth', 'Owner setup is armed by OWNER_SETUP_TOKEN; first-run setup requires it');
    return;
  }
  if (envToken !== undefined && envToken !== '') {
    // Set to something that is not a usable token: too short, or only whitespace. That is a
    // misconfiguration, not a reason to arm a different token — falling back would gate setup with
    // a secret the operator never chose. Refuse until it is fixed. An empty value is the one case
    // that counts as unset, since `NAME=` and a missing name look the same to the process.
    const reason = env === '' ? 'is only whitespace' : `is shorter than ${MIN_SETUP_TOKEN_LENGTH} characters`;
    clearSetupToken(db);
    removeTokenFile(dbPath);
    logger.error('auth', `OWNER_SETUP_TOKEN ${reason}; first-run setup stays locked`);
    return;
  }
  if (fileUsable) return;

  const token = randomBytes(32).toString('base64url');
  writeRow(db, token, 'file', at);
  if (!file) {
    // No host file to deliver the token through (in-memory database or a pathless boot), so the
    // token would be unreachable: fail closed instead of leaving setup open to anyone.
    clearSetupToken(db);
    logger.warn('auth', 'Owner setup token has no delivery path; first-run setup stays locked');
    return;
  }
  try {
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    logger.info('auth', 'Owner setup token written for first-run setup (mode 0600)', { file });
  } catch (err) {
    // Fail closed: without a way to reach the token, setup stays locked.
    clearSetupToken(db);
    logger.error('auth', 'Could not write the owner setup token; first-run setup stays locked', {
      file,
      error: String(err),
    });
  }
}
