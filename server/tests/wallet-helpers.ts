import type { Db } from '../src/db/client.js';
import { generateSeed, addressFromSeed } from '../src/wallet/keys.js';
import { encryptSeed, serializeBlob } from '../src/wallet/keystore.js';
import { createWalletRow } from '../src/wallet/store.js';
import { decodeBase58, encodeBase58 } from '../src/wallet/base58.js';
import { JUPITER_PROGRAM_ID } from '../src/wallet/signer.js';

export const PASSPHRASE = 'test-passphrase-123';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

export function seedWallet(db: Db, passphrase = PASSPHRASE): { seed: Buffer; address: string } {
  const seed = generateSeed();
  const address = addressFromSeed(seed);
  createWalletRow(db, { label: 'test wallet', address, encryptedSeed: serializeBlob(encryptSeed(seed, passphrase)) });
  return { seed, address };
}

export function base58Of(bytes: Uint8Array): string {
  return encodeBase58(bytes);
}

export function bytesOf(address: string): Uint8Array {
  return decodeBase58(address);
}

function shortvec(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest >>= 7;
  }
  out.push(rest);
  return Buffer.from(out);
}

function keyBytes(address: string): Buffer {
  return Buffer.from(bytesOf(address));
}

export interface TxInstruction {
  programId: string;
  accounts?: string[];
  data?: number[];
}

export interface BuildTxOptions {
  feePayer: string;
  instructions: TxInstruction[];
  /** Extra static keys placed after the fee payer (excluding program ids). */
  extraKeys?: string[];
  /** v0 address lookup tables: table address plus the keys it contributes (writable then readonly). */
  lookups?: { tableKey: string; writable: string[]; readonly: string[] }[];
  signature?: Uint8Array;
  preSigned?: boolean;
}

/**
 * Build a minimal but wire-correct transaction: one signature slot, legacy or v0 message.
 * Enough for the signer's guards, which read exactly this structure.
 */
export function buildTransaction(opts: BuildTxOptions): string {
  const lookups = opts.lookups ?? [];
  const isV0 = lookups.length > 0;
  const extra = opts.extraKeys ?? [];
  const programIds = [...new Set(opts.instructions.map((ix) => ix.programId))].filter(
    (id) => !lookups.some((lookup) => [...lookup.writable, ...lookup.readonly].includes(id)),
  );
  const staticKeys = [opts.feePayer, ...extra, ...programIds];
  const lookupKeys = lookups.flatMap((lookup) => [...lookup.writable, ...lookup.readonly]);
  const indexOf = (address: string): number => {
    const staticIndex = staticKeys.indexOf(address);
    if (staticIndex >= 0) return staticIndex;
    const lookupIndex = lookupKeys.indexOf(address);
    if (lookupIndex >= 0) return staticKeys.length + lookupIndex;
    throw new Error(`Key ${address} is not in the transaction`);
  };

  const header = Buffer.from([1, 0, Math.max(0, programIds.length - (isV0 ? 0 : 0))]);
  const keysBuf = Buffer.concat([shortvec(staticKeys.length), ...staticKeys.map(keyBytes)]);
  const blockhash = Buffer.alloc(32, 1);
  const ixParts: Buffer[] = [shortvec(opts.instructions.length)];
  for (const ix of opts.instructions) {
    const accounts = [opts.feePayer, ...(ix.accounts ?? [])];
    const accountIndexes = Buffer.from(accounts.map(indexOf));
    const data = Buffer.from(ix.data ?? [0, 0, 0, 0]);
    ixParts.push(Buffer.from([indexOf(ix.programId)]), shortvec(accountIndexes.length), accountIndexes, shortvec(data.length), data);
  }
  const lookupParts: Buffer[] = [];
  if (isV0) {
    lookupParts.push(shortvec(lookups.length));
    for (const lookup of lookups) {
      lookupParts.push(
        keyBytes(lookup.tableKey),
        shortvec(lookup.writable.length),
        Buffer.from(lookup.writable.map((key) => lookupKeys.indexOf(key))),
        shortvec(lookup.readonly.length),
        Buffer.from(lookup.readonly.map((key) => lookupKeys.indexOf(key))),
      );
    }
  }
  const versionPrefix = isV0 ? Buffer.from([0x80]) : Buffer.alloc(0);
  const message = Buffer.concat([versionPrefix, header, keysBuf, blockhash, ...ixParts, ...lookupParts]);
  const signature = Buffer.from(opts.signature ?? (opts.preSigned ? new Uint8Array(64).fill(7) : new Uint8Array(64)));
  return Buffer.concat([shortvec(1), signature, message]).toString('base64');
}

/** Address lookup table account data: 56-byte header followed by 32-byte keys. */
export function lookupTableData(addresses: string[]): string {
  return Buffer.concat([Buffer.alloc(56), ...addresses.map(keyBytes)]).toString('base64');
}

export const JUPITER = JUPITER_PROGRAM_ID;
