/**
 * Program-derived addresses and associated token accounts, written out rather than pulled from
 * a dependency so the wallet layer keeps its small trust base (same reasoning as base58.ts).
 *
 * A PDA is sha256(seeds ‖ bump ‖ programId ‖ "ProgramDerivedAddress") for the highest bump
 * whose hash is NOT a valid Ed25519 point. The curve check is the real equation, not a guess:
 * a wrong "off-curve" answer would derive a different account than every other Solana client.
 */
import { createHash } from 'node:crypto';
import { decodeBase58, encodeBase58 } from './base58.js';

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';

const P = (1n << 255n) - 19n;
// Ed25519 d = -121665/121666 mod p.
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** True when the 32 bytes decode to a point on the Ed25519 curve (-x² + y² = 1 + d·x²·y²). */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) y = (y << 8n) | BigInt(bytes[i] ?? 0);
  const sign = Number(y >> 255n);
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  if (v === 0n) return false;
  const x2 = (u * modPow(v, P - 2n, P)) % P;
  if (x2 === 0n) return sign === 0;
  // Legendre symbol: x² is a quadratic residue exactly when a point exists.
  return modPow(x2, (P - 1n) / 2n, P) === 1n;
}

export function findProgramAddress(seeds: Uint8Array[], programId: string): { address: string; bump: number } {
  const program = decodeBase58(programId);
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash('sha256');
    for (const seed of seeds) hash.update(seed);
    hash.update(Uint8Array.from([bump]));
    hash.update(program);
    hash.update('ProgramDerivedAddress', 'utf8');
    const digest = hash.digest();
    if (!isOnCurve(digest)) return { address: encodeBase58(digest), bump };
  }
  throw new Error('No off-curve bump exists for these seeds');
}

/** The associated token account for (owner, mint) — deterministic, same answer as every wallet. */
export function associatedTokenAddress(owner: string, mint: string, tokenProgramId = TOKEN_PROGRAM_ID): string {
  return findProgramAddress(
    [decodeBase58(owner), decodeBase58(tokenProgramId), decodeBase58(mint)],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).address;
}
