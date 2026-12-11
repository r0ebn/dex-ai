/**
 * Persistence for the trading wallet and the live-mode gate inputs. Every value returned here is
 * a database row; only `walletView` is safe to hand to an HTTP response, and it excludes the
 * encrypted seed on purpose.
 */
import type { Db } from '../db/client.js';

export interface WalletRow {
  id: number;
  label: string;
  address: string;
  encrypted_seed: string | null;
  created_at: string;
  verified_at: string | null;
  verify_nonce: string | null;
  verify_nonce_issued_at: string | null;
  verify_nonce_expires_at: string | null;
  last_unlock_at: string | null;
  is_active: number;
}

export interface WalletView {
  id: number;
  label: string;
  address: string;
  createdAt: string;
  verifiedAt: string | null;
  custody: 'encrypted-keystore';
  keyExposure: 'none';
  signing: 'server-side-isolated';
}

export interface SecurityCheckRow {
  id: number;
  run_at: string;
  passed: number;
  total: number;
  failed: number;
  details: string | null;
}

export interface LiveAuthorizationRow {
  id: number;
  authorized_at: string;
  revoked_at: string | null;
  wallet_address: string;
  phrase: string;
}

export function activeWallet(db: Db): WalletRow | undefined {
  return db.prepare('SELECT * FROM wallets WHERE is_active = 1 ORDER BY id DESC LIMIT 1').get() as WalletRow | undefined;
}

export function walletByAddress(db: Db, address: string): WalletRow | undefined {
  return db.prepare('SELECT * FROM wallets WHERE address = ?').get(address) as WalletRow | undefined;
}

/** One active wallet at a time: creating a new one retires the previous keystore row. */
export function createWalletRow(
  db: Db,
  input: { label: string; address: string; encryptedSeed: string; now?: string },
): WalletRow {
  const at = input.now ?? new Date().toISOString();
  const write = db.transaction((): WalletRow => {
    db.prepare('UPDATE wallets SET is_active = 0 WHERE is_active = 1').run();
    db.prepare(
      `INSERT INTO wallets (label, address, encrypted_seed, created_at, is_active)
       VALUES (?, ?, ?, ?, 1)`,
    ).run(input.label, input.address, input.encryptedSeed, at);
    return activeWallet(db)!;
  });
  return write();
}

export function startVerification(db: Db, id: number, nonce: string, issuedAt: string, expiresAt: string): void {
  db.prepare(
    'UPDATE wallets SET verify_nonce = ?, verify_nonce_issued_at = ?, verify_nonce_expires_at = ? WHERE id = ?',
  ).run(nonce, issuedAt, expiresAt, id);
}

export function markVerified(db: Db, id: number, at: string): void {
  db.prepare(
    'UPDATE wallets SET verified_at = ?, verify_nonce = NULL, verify_nonce_expires_at = NULL WHERE id = ?',
  ).run(at, id);
}

export function markUnlocked(db: Db, id: number, at: string): void {
  db.prepare('UPDATE wallets SET last_unlock_at = ? WHERE id = ?').run(at, id);
}

export function walletView(row: WalletRow): WalletView {
  return {
    id: row.id,
    label: row.label,
    address: row.address,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
    custody: 'encrypted-keystore',
    keyExposure: 'none',
    signing: 'server-side-isolated',
  };
}

export function latestSecurityCheck(db: Db): SecurityCheckRow | undefined {
  return db.prepare('SELECT * FROM security_checks ORDER BY run_at DESC, id DESC LIMIT 1').get() as
    | SecurityCheckRow
    | undefined;
}

export function recordSecurityCheck(
  db: Db,
  input: { total: number; failed: number; details?: unknown; runAt?: string },
): SecurityCheckRow {
  const at = input.runAt ?? new Date().toISOString();
  db.prepare('INSERT INTO security_checks (run_at, passed, total, failed, details) VALUES (?, ?, ?, ?, ?)').run(
    at,
    input.failed === 0 && input.total > 0 ? 1 : 0,
    input.total,
    input.failed,
    input.details === undefined ? null : JSON.stringify(input.details),
  );
  return latestSecurityCheck(db)!;
}

export function latestAuthorization(db: Db): LiveAuthorizationRow | undefined {
  return db.prepare('SELECT * FROM live_authorizations WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1').get() as
    | LiveAuthorizationRow
    | undefined;
}

export function authorizeLive(
  db: Db,
  input: { walletAddress: string; phrase: string; now?: string },
): LiveAuthorizationRow {
  const at = input.now ?? new Date().toISOString();
  db.prepare('INSERT INTO live_authorizations (authorized_at, wallet_address, phrase) VALUES (?, ?, ?)').run(
    at,
    input.walletAddress,
    input.phrase,
  );
  return latestAuthorization(db)!;
}

export function revokeLive(db: Db, now = new Date().toISOString()): void {
  db.prepare('UPDATE live_authorizations SET revoked_at = ? WHERE revoked_at IS NULL').run(now);
}
