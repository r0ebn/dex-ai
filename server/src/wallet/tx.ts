/**
 * Solana transaction wire format, parsed just far enough to inspect what is about to be signed.
 *
 * A serialized transaction is: shortvec(numSignatures), 64-byte signatures, then the message.
 * The message is header(3), shortvec account keys, 32-byte blockhash, shortvec instructions and
 * (v0 only) shortvec address-table lookups. The Ed25519 signature covers the message bytes
 * exactly, so signing is a byte-level operation with no re-serialization.
 */
import { decodeBase58, encodeBase58 } from './base58.js';
import { SIGNATURE_BYTES } from './keys.js';

export interface ParsedInstruction {
  programId: string;
  accountIndexes: number[];
  data: Uint8Array;
}

export interface AddressLookup {
  tableKey: string;
  writable: number[];
  readonly: number[];
}

export interface ParsedTransaction {
  numSignatures: number;
  signatures: Uint8Array[];
  /** The exact bytes that are signed. */
  message: Buffer;
  version: 'legacy' | 0;
  requiredSignatures: number;
  readonlySigned: number;
  readonlyUnsigned: number;
  staticKeys: string[];
  feePayer: string | null;
  instructions: ParsedInstruction[];
  lookups: AddressLookup[];
  /** Static keys followed by every key an address lookup contributes, in canonical order. */
  allKeys(): string[];
}

class Reader {
  private offset = 0;
  constructor(private readonly buf: Buffer) {}

  get done(): boolean {
    return this.offset >= this.buf.length;
  }

  get position(): number {
    return this.offset;
  }

  u8(): number {
    if (this.offset + 1 > this.buf.length) throw new Error('Transaction truncated');
    return this.buf[this.offset++] ?? 0;
  }

  bytes(n: number): Buffer {
    if (n < 0 || this.offset + n > this.buf.length) throw new Error('Transaction truncated');
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  shortvec(): number {
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 3; i += 1) {
      const byte = this.u8();
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
    throw new Error('Invalid shortvec length');
  }
}

function writeShortvec(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest >>= 7;
  }
  out.push(rest);
  return Buffer.from(out);
}

export function parseTransaction(base64: string): ParsedTransaction {
  const raw = Buffer.from(base64, 'base64');
  if (raw.length === 0) throw new Error('Empty transaction');
  const reader = new Reader(raw);
  const numSignatures = reader.shortvec();
  if (numSignatures === 0) throw new Error('Transaction has no signature slots');
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < numSignatures; i += 1) signatures.push(Uint8Array.from(reader.bytes(64)));

  const messageOffset = reader.position;
  const firstByte = reader.u8();
  let version: 'legacy' | 0 = 'legacy';
  let headerFirst = firstByte;
  if ((firstByte & 0x80) !== 0) {
    const v = firstByte & 0x7f;
    if (v !== 0) throw new Error(`Unsupported transaction version ${v}`);
    version = 0;
    headerFirst = reader.u8();
  }
  const header = { requiredSignatures: headerFirst, readonlySigned: reader.u8(), readonlyUnsigned: reader.u8() };
  const keyCount = reader.shortvec();
  const staticKeys: string[] = [];
  for (let i = 0; i < keyCount; i += 1) staticKeys.push(encodeBase58(reader.bytes(32)));
  reader.bytes(32); // recent blockhash
  const ixCount = reader.shortvec();
  const instructions: ParsedInstruction[] = [];
  for (let i = 0; i < ixCount; i += 1) {
    const programIdIndex = reader.u8();
    const accounts = Array.from(reader.bytes(reader.shortvec()));
    const data = Uint8Array.from(reader.bytes(reader.shortvec()));
    instructions.push({
      programId: staticKeys[programIdIndex] ?? `lookup:${programIdIndex}`,
      accountIndexes: [programIdIndex, ...accounts],
      data,
    });
  }
  const lookups: AddressLookup[] = [];
  if (version === 0 && !reader.done) {
    const lookupCount = reader.shortvec();
    for (let i = 0; i < lookupCount; i += 1) {
      const tableKey = encodeBase58(reader.bytes(32));
      const writable = Array.from(reader.bytes(reader.shortvec()));
      const readonly = Array.from(reader.bytes(reader.shortvec()));
      lookups.push({ tableKey, writable, readonly });
    }
  }
  if (!reader.done) throw new Error('Unexpected trailing bytes after transaction message');

  const message = Buffer.from(raw.subarray(messageOffset, raw.length));

  return {
    numSignatures,
    signatures,
    message,
    version,
    requiredSignatures: header.requiredSignatures,
    readonlySigned: header.readonlySigned,
    readonlyUnsigned: header.readonlyUnsigned,
    staticKeys,
    feePayer: staticKeys[0] ?? null,
    instructions,
    lookups,
    allKeys() {
      const keys = [...staticKeys];
      for (const lookup of lookups) for (const index of [...lookup.writable, ...lookup.readonly]) keys.push(`lookup:${index}`);
      return keys;
    },
  };
}

/**
 * Replace signature slot 0 with `signature` and return the base64 wire transaction. The message
 * bytes are copied unchanged: signing anything but the original message would be a different tx.
 */
export function assembleSignedTransaction(parsed: ParsedTransaction, signature: Uint8Array): string {
  if (signature.length !== SIGNATURE_BYTES) throw new Error('Signature must be 64 bytes');
  if (parsed.signatures.length === 0) throw new Error('Transaction has no signature slots');
  const header = writeShortvec(parsed.signatures.length);
  const sigs = Buffer.concat(parsed.signatures.map((sig, i) => (i === 0 ? Buffer.from(signature) : Buffer.from(sig))));
  return Buffer.concat([header, sigs, parsed.message]).toString('base64');
}

export function signatureToBase58(signature: Uint8Array): string {
  return encodeBase58(signature);
}

export function addressToBytes(address: string): Uint8Array {
  return decodeBase58(address);
}
