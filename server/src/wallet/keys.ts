/**
 * Ed25519 key handling for the trading wallet. A Solana address is the base58 of the 32-byte
 * Ed25519 public key; a seed is 32 random bytes. Private key material exists here only as a
 * 32-byte seed that callers keep in a Buffer they own and zero when done.
 */
import { createPrivateKey, createPublicKey, randomBytes, sign as edSign, verify as edVerify } from 'node:crypto';
import { decodeBase58, encodeBase58 } from './base58.js';

/** RFC 8410 DER prefixes: everything before the raw 32-byte seed / public key. */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export const PUBLIC_KEY_BYTES = 32;
export const SEED_BYTES = 32;
export const SIGNATURE_BYTES = 64;

export function generateSeed(): Buffer {
  return randomBytes(SEED_BYTES);
}

function privateKeyFromSeed(seed: Uint8Array): ReturnType<typeof createPrivateKey> {
  if (seed.length !== SEED_BYTES) throw new Error(`Seed must be ${SEED_BYTES} bytes`);
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed)]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function derivePublicKey(seed: Uint8Array): Uint8Array {
  const der = createPublicKey(privateKeyFromSeed(seed)).export({ format: 'der', type: 'spki' }) as Buffer;
  if (!der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) throw new Error('Unexpected Ed25519 public key encoding');
  return Uint8Array.from(der.subarray(SPKI_PREFIX.length));
}

export function addressFromSeed(seed: Uint8Array): string {
  return encodeBase58(derivePublicKey(seed));
}

export function signBytes(seed: Uint8Array, message: Uint8Array): Uint8Array {
  const signature = edSign(null, Buffer.from(message), privateKeyFromSeed(seed));
  if (signature.length !== SIGNATURE_BYTES) throw new Error('Unexpected Ed25519 signature length');
  return Uint8Array.from(signature);
}

export function verifyBytes(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey)]),
      format: 'der',
      type: 'spki',
    });
    return edVerify(null, Buffer.from(message), key, Buffer.from(signature));
  } catch {
    return false;
  }
}

export function decodeAddress(address: string): Uint8Array {
  const bytes = decodeBase58(address);
  if (bytes.length !== PUBLIC_KEY_BYTES) throw new Error('Not a Solana address');
  return bytes;
}

export function verifyAddressSignature(address: string, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return verifyBytes(decodeAddress(address), message, signature);
  } catch {
    return false;
  }
}

/** Overwrite key material in place. Node cannot guarantee this, but it shortens the window. */
export function zeroBuffer(buf: Buffer | Uint8Array | null | undefined): void {
  if (buf) buf.fill(0);
}
