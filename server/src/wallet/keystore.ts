/**
 * Encrypted keystore for the trading wallet's seed.
 *
 * AES-256-GCM with a scrypt-derived key. The stored blob is self-describing so parameters can be
 * raised later without invalidating existing wallets. The passphrase comes from the server
 * environment (Vault), never from an HTTP request, and is never written to the database or logs.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { SEED_BYTES } from './keys.js';

export const KDF_N = 16_384;
export const KDF_R = 8;
export const KDF_P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
/** AES-GCM authentication tag is always 16 bytes; a shorter tag must never be accepted. */
const TAG_BYTES = 16;
const AAD = Buffer.from('dexai-wallet-keystore-v1', 'utf8');

export interface KeystoreBlob {
  v: 1;
  kdf: 'scrypt';
  n: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export type KeystoreErrorCode = 'WRONG_PASSPHRASE' | 'CORRUPT_KEYSTORE' | 'WEAK_PASSPHRASE';

export class KeystoreError extends Error {
  constructor(
    message: string,
    readonly code: KeystoreErrorCode,
  ) {
    super(message);
    this.name = 'KeystoreError';
  }
}

/** Minimum length for the wallet passphrase; a short one makes the encrypted seed guessable. */
export const MIN_PASSPHRASE_LENGTH = 12;

function deriveKey(passphrase: string, salt: Buffer, n = KDF_N, r = KDF_R, p = KDF_P): Buffer {
  return scryptSync(passphrase.normalize('NFKC'), salt, KEY_BYTES, { N: n, r, p, maxmem: 128 * 1024 * 1024 });
}

export function encryptSeed(seed: Uint8Array, passphrase: string): KeystoreBlob {
  if (seed.length !== SEED_BYTES) throw new Error(`Seed must be ${SEED_BYTES} bytes`);
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new KeystoreError(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`, 'WEAK_PASSPHRASE');
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveKey(passphrase, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(seed)), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      kdf: 'scrypt',
      n: KDF_N,
      r: KDF_R,
      p: KDF_P,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    key.fill(0);
  }
}

export function decryptSeed(blob: KeystoreBlob | string, passphrase: string): Buffer {
  const parsed = parseBlob(blob);
  let key: Buffer;
  try {
    key = deriveKey(passphrase, Buffer.from(parsed.salt, 'base64'), parsed.n, parsed.r, parsed.p);
  } catch {
    throw new KeystoreError('Keystore parameters are corrupt', 'CORRUPT_KEYSTORE');
  }
  try {
    const tag = Buffer.from(parsed.tag, 'base64');
    if (tag.length !== TAG_BYTES) throw new KeystoreError('Keystore authentication tag is corrupt', 'CORRUPT_KEYSTORE');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const seed = Buffer.concat([decipher.update(Buffer.from(parsed.ciphertext, 'base64')), decipher.final()]);
    if (seed.length !== SEED_BYTES) throw new KeystoreError('Keystore does not hold a wallet seed', 'CORRUPT_KEYSTORE');
    return seed;
  } catch (err) {
    if (err instanceof KeystoreError) throw err;
    throw new KeystoreError('Passphrase did not decrypt this wallet', 'WRONG_PASSPHRASE');
  } finally {
    key.fill(0);
  }
}

export function serializeBlob(blob: KeystoreBlob): string {
  return JSON.stringify(blob);
}

function parseBlob(blob: KeystoreBlob | string): KeystoreBlob {
  let value: unknown;
  try {
    value = typeof blob === 'string' ? JSON.parse(blob) : blob;
  } catch {
    throw new KeystoreError('Keystore is not valid JSON', 'CORRUPT_KEYSTORE');
  }
  const b = value as Partial<KeystoreBlob>;
  if (
    !b ||
    b.v !== 1 ||
    b.kdf !== 'scrypt' ||
    typeof b.salt !== 'string' ||
    typeof b.iv !== 'string' ||
    typeof b.tag !== 'string' ||
    typeof b.ciphertext !== 'string' ||
    typeof b.n !== 'number' ||
    typeof b.r !== 'number' ||
    typeof b.p !== 'number'
  ) {
    throw new KeystoreError('Keystore blob is incomplete', 'CORRUPT_KEYSTORE');
  }
  return b as KeystoreBlob;
}
