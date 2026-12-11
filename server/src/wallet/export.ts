/**
 * One-time export tickets for the trading wallet's secret key.
 *
 * Export is the only flow that hands private key material to the owner, so the ticket is the whole
 * boundary around it: single use, 60 s lifetime, bound to the owner session that requested it, and
 * stored only as a SHA-256 digest. A stolen ticket alone still cannot decrypt anything — the reveal
 * step needs the server-side WALLET_PASSPHRASE, which never leaves the process.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/client.js';
import { encodeBase58 } from './base58.js';
import { derivePublicKey, SEED_BYTES } from './keys.js';

export const EXPORT_TICKET_TTL_MS = 60_000;

export type ExportTicketReason = 'invalid' | 'expired' | 'session_mismatch';

export interface IssuedExportTicket {
  ticket: string;
  expiresAt: string;
  ttlSeconds: number;
}

const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

/**
 * Issues a fresh ticket for one wallet and one session. Older unconsumed tickets for the same wallet
 * are dropped, so at most one key release is pending at a time.
 */
export function issueExportTicket(
  db: Db,
  input: { walletId: number; sessionId: string; now?: Date },
): IssuedExportTicket {
  const now = input.now ?? new Date();
  const ticket = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + EXPORT_TICKET_TTL_MS).toISOString();
  db.prepare('DELETE FROM wallet_export_tickets WHERE wallet_id = ? AND consumed_at IS NULL').run(input.walletId);
  db.prepare('DELETE FROM wallet_export_tickets WHERE expires_at <= ?').run(now.toISOString());
  db.prepare(
    `INSERT INTO wallet_export_tickets (wallet_id, session_id, token_hash, issued_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.walletId, input.sessionId, digest(ticket), now.toISOString(), expiresAt);
  return { ticket, expiresAt, ttlSeconds: Math.round(EXPORT_TICKET_TTL_MS / 1000) };
}

export type ConsumeResult =
  | { ok: true }
  | { ok: false; reason: ExportTicketReason };

/**
 * Consumes a ticket exactly once. A wrong session burns nothing: the caller still has to present the
 * original session to use it, so a guessed ticket neither works nor destroys the pending export.
 */
export function consumeExportTicket(
  db: Db,
  input: { ticket: string; walletId: number; sessionId: string; now?: Date },
): ConsumeResult {
  const now = input.now ?? new Date();
  if (typeof input.ticket !== 'string' || input.ticket.length < 20 || input.ticket.length > 200) {
    return { ok: false, reason: 'invalid' };
  }
  const row = db
    .prepare(
      `SELECT id, session_id, expires_at, consumed_at FROM wallet_export_tickets
        WHERE token_hash = ? AND wallet_id = ?`,
    )
    .get(digest(input.ticket), input.walletId) as
    | { id: number; session_id: string; expires_at: string; consumed_at: string | null }
    | undefined;
  if (!row || row.consumed_at !== null) return { ok: false, reason: 'invalid' };

  const expected = Buffer.from(row.session_id, 'utf8');
  const actual = Buffer.from(input.sessionId, 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: 'session_mismatch' };
  }
  const claimed = db
    .prepare('UPDATE wallet_export_tickets SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL')
    .run(now.toISOString(), row.id);
  if (claimed.changes !== 1) return { ok: false, reason: 'invalid' };
  if (Date.parse(row.expires_at) <= now.getTime()) return { ok: false, reason: 'expired' };
  return { ok: true };
}

/**
 * The 64-byte Solana secret key (seed ‖ public key) as base58 — the format Phantom and Solflare
 * import. Returns a string, so the caller keeps it only long enough to serialise one response.
 */
export function secretKeyBase58(seed: Uint8Array): string {
  if (seed.length !== SEED_BYTES) throw new Error('Seed must be 32 bytes');
  return encodeBase58(new Uint8Array([...seed, ...derivePublicKey(seed)]));
}
