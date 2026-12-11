/**
 * Private-key import parsing. The one place user-supplied key material is read.
 *
 * Accepted, and nothing else:
 *   - base58 64-byte secret key (seed ‖ public key) — what Phantom/Solflare export;
 *   - JSON byte array of 64 numbers — the Solana CLI / Solflare file format;
 *   - a bare 32-byte seed (base58 or JSON array), clearly a seed, from which the public
 *     key is derived.
 * A 64-byte key is only accepted when its public half is exactly the key its seed derives:
 * a corrupted paste must fail here, not sign for a different wallet later. Mnemonic phrases
 * are refused on purpose (derivation paths differ per wallet; a guessed path is a wrong
 * wallet). Errors never echo the input, and callers zero every buffer this returns.
 */
import { decodeBase58 } from './base58.js';
import { addressFromSeed, derivePublicKey, zeroBuffer } from './keys.js';

export type ImportFormat = 'base58-64' | 'json-array-64' | 'base58-seed-32' | 'json-array-seed-32';

export interface ImportedKey {
  /** 32-byte seed. The caller owns it and must zero it. */
  seed: Buffer;
  address: string;
  format: ImportFormat;
}

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

const MAX_INPUT_LENGTH = 2_000;

function bytesFromJsonArray(text: string): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ImportError('That is not a valid JSON byte array.');
  }
  if (!Array.isArray(parsed) || parsed.some((v) => !Number.isInteger(v) || (v as number) < 0 || (v as number) > 255)) {
    throw new ImportError('A JSON key must be an array of byte values (0-255).');
  }
  return Uint8Array.from(parsed as number[]);
}

export function parseSecretKey(input: string): ImportedKey {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) throw new ImportError('Paste a private key first.');
  if (text.length > MAX_INPUT_LENGTH) throw new ImportError('That input is far longer than any Solana private key.');
  if (!text.startsWith('[') && /\s/.test(text)) {
    throw new ImportError(
      'That looks like a recovery phrase. DEX AI does not import phrases (wallets derive different accounts from them) — export the private key from Phantom or Solflare instead.',
    );
  }

  const json = text.startsWith('[');
  let bytes: Uint8Array;
  if (json) {
    bytes = bytesFromJsonArray(text);
  } else {
    try {
      bytes = decodeBase58(text);
    } catch {
      throw new ImportError('That is not valid base58. Export the private key again and paste it exactly.');
    }
  }

  try {
    if (bytes.length === 64) {
      const seed = Buffer.from(bytes.subarray(0, 32));
      const claimed = bytes.subarray(32);
      const derived = derivePublicKey(seed);
      if (!Buffer.from(derived).equals(Buffer.from(claimed))) {
        zeroBuffer(seed);
        throw new ImportError('This key is inconsistent: its public half does not match its seed. It was probably corrupted in copying — nothing was imported.');
      }
      return { seed, address: addressFromSeed(seed), format: json ? 'json-array-64' : 'base58-64' };
    }
    if (bytes.length === 32) {
      const seed = Buffer.from(bytes);
      return { seed, address: addressFromSeed(seed), format: json ? 'json-array-seed-32' : 'base58-seed-32' };
    }
    throw new ImportError(
      `A Solana private key is 64 bytes (or a 32-byte seed); this decoded to ${bytes.length} bytes. Nothing was imported.`,
    );
  } finally {
    zeroBuffer(bytes);
  }
}
