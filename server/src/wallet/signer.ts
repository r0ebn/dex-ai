/**
 * Isolated signer for the trading wallet.
 *
 * The seed is decrypted into a private Buffer only long enough to sign one transaction, and it is
 * zeroed by `lock()`. Nothing in this module returns or logs key material: signing results carry
 * the signature and the public fee payer only.
 *
 * Capital protection is enforced here, at the last point before a signature exists. A transaction
 * is refused unless:
 *   - the wallet exists and was unlocked with the passphrase from the server environment;
 *   - it has exactly one signature slot, filled with zeros, and our wallet is the fee payer;
 *   - the caller presented a one-shot arming token issued by the live executor;
 *   - every instruction targets an allow-listed program, and at least one targets Jupiter;
 *   - the System Program may appear for exactly one thing: the SOL wrap transfer from the
 *     wallet into the wallet's OWN wSOL associated token account (live money is native SOL,
 *     so Jupiter wraps it inside the swap). Every other System instruction — a transfer
 *     anywhere else, an account assignment, anything — is refused;
 *   - any address-table lookups resolve, so no instruction can hide behind an unresolved key.
 * The signature is verified against the wallet address before it is handed back.
 */
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/client.js';
import { decryptSeed, KeystoreError } from './keystore.js';
import { signBytes, zeroBuffer } from './keys.js';
import { addressToBytes, assembleSignedTransaction, parseTransaction, signatureToBase58 } from './tx.js';
import { activeWallet, markUnlocked, type WalletRow } from './store.js';
import { decodeBase58, encodeBase58 } from './base58.js';
import { verifyBytes } from './keys.js';
import { associatedTokenAddress, SYSTEM_PROGRAM_ID } from './pda.js';
import { WSOL_MINT } from '../market-data/price-source.js';

/** Jupiter's aggregator program (v6). A swap transaction must call it. */
export const JUPITER_PROGRAM_ID = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

/** Programs a Jupiter swap legitimately calls. Everything else is refused. */
export const ALLOWED_PROGRAMS: ReadonlySet<string> = new Set([
  JUPITER_PROGRAM_ID,
  'ComputeBudget111111111111111111111111111111', // compute unit limit / price instructions
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // associated token account creation
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);

/**
 * Never signable, whatever else happens: the stake/vote/loader surfaces. The System Program is
 * not in this set only because of the one wrap transfer `isSolWrapTransfer` recognises; it is
 * not in ALLOWED_PROGRAMS either, so anything else it is asked to do is refused below.
 */
export const BLOCKED_PROGRAMS: ReadonlySet<string> = new Set([
  'Stake11111111111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111',
]);

export type SignerErrorCode =
  | 'NO_WALLET'
  | 'LOCKED'
  | 'NO_PASSPHRASE'
  | 'WRONG_PASSPHRASE'
  | 'NOT_ARMED'
  | 'INVALID_TRANSACTION'
  | 'GUARD_FAILED'
  | 'LOOKUP_UNAVAILABLE'
  | 'SIGNATURE_MISMATCH';

export class SignerError extends Error {
  constructor(
    message: string,
    readonly code: SignerErrorCode,
  ) {
    super(message);
    this.name = 'SignerError';
  }
}

export interface ArmToken {
  token: string;
  orderKey: string;
  expiresAt: number;
}

export interface SignedSwap {
  signedTxBase64: string;
  signature: string;
  feePayer: string;
  programIds: string[];
}

export interface SignerDeps {
  db: Db;
  /** Loads address lookup table data (base64 account data) by table address. */
  lookupLoader?: (tables: string[]) => Promise<Record<string, string>>;
  passphrase?: () => string | undefined;
  now?: () => Date;
  armTtlMs?: number;
}

const LOOKUP_TABLE_HEADER_BYTES = 56;

export class TradingSigner {
  /** Plaintext seed; null while locked. */
  private seed: Buffer | null = null;
  private walletId: number | null = null;
  private readonly arms = new Map<string, ArmToken>();

  constructor(private readonly deps: SignerDeps) {}

  address(): string | null {
    return this.wallet?.address ?? null;
  }

  private get wallet(): WalletRow | undefined {
    return activeWallet(this.deps.db);
  }

  status(): { address: string | null; unlocked: boolean; verified: boolean; custody: 'encrypted-keystore' | 'none' } {
    const wallet = this.wallet;
    return {
      address: wallet?.address ?? null,
      unlocked: this.seed !== null && wallet !== undefined && this.walletId === wallet.id,
      verified: Boolean(wallet?.verified_at),
      custody: wallet ? 'encrypted-keystore' : 'none',
    };
  }

  /** Unlock with the server-held passphrase. An HTTP caller cannot supply one. */
  unlock(passphrase?: string): { ok: boolean; reason?: SignerErrorCode } {
    const wallet = this.wallet;
    if (!wallet) return { ok: false, reason: 'NO_WALLET' };
    if (!wallet.encrypted_seed) return { ok: false, reason: 'NO_WALLET' };
    const secret = passphrase || (this.deps.passphrase ? this.deps.passphrase() : process.env.WALLET_PASSPHRASE);
    if (!secret) return { ok: false, reason: 'NO_PASSPHRASE' };
    let seed: Buffer;
    try {
      seed = decryptSeed(wallet.encrypted_seed, secret);
    } catch (err) {
      if (err instanceof KeystoreError && err.code === 'WRONG_PASSPHRASE') return { ok: false, reason: 'WRONG_PASSPHRASE' };
      throw err;
    }
    this.lock();
    this.seed = seed;
    this.walletId = wallet.id;
    markUnlocked(this.deps.db, wallet.id, (this.deps.now?.() ?? new Date()).toISOString());
    return { ok: true };
  }

  lock(): void {
    zeroBuffer(this.seed);
    this.seed = null;
    this.walletId = null;
    this.arms.clear();
  }

  /** One-shot permission to sign for one order. Issued by the live executor only. */
  arm(orderKey: string): ArmToken {
    const now = Date.now();
    const arm: ArmToken = {
      token: randomBytes(16).toString('hex'),
      orderKey,
      expiresAt: now + (this.deps.armTtlMs ?? 60_000),
    };
    this.arms.set(arm.token, arm);
    return arm;
  }

  private consumeArm(token: string): ArmToken {
    const arm = this.arms.get(token);
    if (!arm) throw new SignerError('Signing requires an arming token from the live executor', 'NOT_ARMED');
    this.arms.delete(token);
    if (arm.expiresAt < Date.now()) throw new SignerError('Arming token expired', 'NOT_ARMED');
    return arm;
  }

  /**
   * Sign a Jupiter swap transaction. Returns the signed wire transaction; the caller sends it.
   * Throws SignerError on every refusal so the executor records an honest reason.
   */
  async signSwap(txBase64: string, armToken: string): Promise<SignedSwap> {
    const wallet = this.wallet;
    if (!wallet) throw new SignerError('No trading wallet configured', 'NO_WALLET');
    if (!this.seed || this.walletId !== wallet.id) throw new SignerError('Signer is locked', 'LOCKED');
    this.consumeArm(armToken);

    let parsed;
    try {
      parsed = parseTransaction(txBase64);
    } catch (err) {
      throw new SignerError(`Unreadable transaction: ${(err as Error).message}`, 'INVALID_TRANSACTION');
    }

    if (parsed.numSignatures !== 1 || parsed.requiredSignatures !== 1) {
      throw new SignerError('Transaction must need exactly one signature', 'GUARD_FAILED');
    }
    if ((parsed.signatures[0] ?? new Uint8Array(0)).some((byte) => byte !== 0)) {
      throw new SignerError('Transaction arrives pre-signed', 'GUARD_FAILED');
    }
    if (parsed.feePayer !== wallet.address) {
      throw new SignerError('Fee payer is not the trading wallet', 'GUARD_FAILED');
    }

    const fullKeys = await this.resolveKeys(parsed);
    const programIds: string[] = [];
    for (const instruction of parsed.instructions) {
      const programId = fullKeys[instruction.accountIndexes[0] ?? -1];
      if (!programId) throw new SignerError('Instruction references an unknown program', 'GUARD_FAILED');
      if (BLOCKED_PROGRAMS.has(programId)) {
        throw new SignerError(`Refusing instruction to blocked program ${programId}`, 'GUARD_FAILED');
      }
      if (programId === SYSTEM_PROGRAM_ID) {
        const accounts = instruction.accountIndexes.slice(1).map((i) => fullKeys[i] ?? '');
        if (!isSolWrapTransfer(instruction.data, accounts, wallet.address)) {
          throw new SignerError(
            'Refusing System Program instruction: only the SOL wrap transfer into this wallet\'s own wSOL account may be signed',
            'GUARD_FAILED',
          );
        }
      } else if (!ALLOWED_PROGRAMS.has(programId)) {
        throw new SignerError(`Refusing instruction to non-allowlisted program ${programId}`, 'GUARD_FAILED');
      }
      programIds.push(programId);
    }
    if (!programIds.includes(JUPITER_PROGRAM_ID)) {
      throw new SignerError('Transaction does not call Jupiter', 'GUARD_FAILED');
    }
    if (this.seed === null) throw new SignerError('Signer is locked', 'LOCKED');
    const seed = this.seed;
    const signature = signBytes(seed, parsed.message);

    const signerPublicKey = addressToBytes(wallet.address);
    if (!verifyBytes(signerPublicKey, parsed.message, signature)) {
      throw new SignerError('Signature does not verify against the wallet address', 'SIGNATURE_MISMATCH');
    }

    return {
      signedTxBase64: assembleSignedTransaction(parsed, signature),
      signature: signatureToBase58(signature),
      feePayer: wallet.address,
      programIds: [...new Set(programIds)],
    };
  }

  /**
   * Sign the owner-verification challenge. Only a challenge text issued by this server can be
   * signed, so this cannot be turned into an arbitrary signing oracle.
   */
  signChallenge(message: Uint8Array): Uint8Array {
    const wallet = this.wallet;
    if (!wallet) throw new SignerError('No trading wallet configured', 'NO_WALLET');
    if (!this.seed || this.walletId !== wallet.id) throw new SignerError('Signer is locked', 'LOCKED');
    const text = Buffer.from(message).toString('utf8');
    if (!text.startsWith(`dexai-wallet-verify:${wallet.address}:`)) {
      throw new SignerError('Only the wallet verification challenge can be signed', 'GUARD_FAILED');
    }
    return signBytes(this.seed, message);
  }

  /** Static keys plus every key the address lookups contribute, in the order instructions index. */
  private async resolveKeys(parsed: ReturnType<typeof parseTransaction>): Promise<string[]> {
    const keys = [...parsed.staticKeys];
    if (parsed.lookups.length === 0) return keys;
    const loader = this.deps.lookupLoader;
    if (!loader) throw new SignerError('Address lookups cannot be resolved without an RPC client', 'LOOKUP_UNAVAILABLE');
    let data: Record<string, string>;
    try {
      data = await loader(parsed.lookups.map((lookup) => lookup.tableKey));
    } catch (err) {
      throw new SignerError(`Address lookup fetch failed: ${(err as Error).message}`, 'LOOKUP_UNAVAILABLE');
    }
    for (const lookup of parsed.lookups) {
      const raw = data[lookup.tableKey];
      if (!raw) throw new SignerError(`Address lookup table ${lookup.tableKey} is unavailable`, 'LOOKUP_UNAVAILABLE');
      const tableKeys = decodeLookupTable(raw);
      const wanted = [...lookup.writable, ...lookup.readonly];
      for (const index of wanted) {
        const key = tableKeys[index];
        if (!key) throw new SignerError(`Lookup index ${index} missing from ${lookup.tableKey}`, 'LOOKUP_UNAVAILABLE');
        keys.push(key);
      }
    }
    return keys;
  }
}

/**
 * Address lookup table account data: a 56-byte header (type index, deactivation slot, last
 * extended slot, start index, padding) followed by 32-byte addresses. Anything shorter is refused.
 */
export function decodeLookupTable(base64: string): string[] {
  const raw = Buffer.from(base64, 'base64');
  if (raw.length < LOOKUP_TABLE_HEADER_BYTES + 32) throw new Error('Address lookup table account is too short');
  const keys: string[] = [];
  for (let offset = LOOKUP_TABLE_HEADER_BYTES; offset + 32 <= raw.length; offset += 32) {
    keys.push(encodeBase58(raw.subarray(offset, offset + 32)));
  }
  return keys;
}

export function createSigner(deps: SignerDeps): TradingSigner {
  return new TradingSigner(deps);
}

/**
 * The single System Program instruction a SOL swap legitimately contains: `Transfer`
 * (discriminator 2, u32 little-endian, then u64 lamports) from the trading wallet into the
 * wallet's own wSOL associated token account. Source, destination, shape and a positive
 * amount are all checked; a transfer to any other address — however the transaction is
 * dressed up — is not this.
 */
export function isSolWrapTransfer(data: Uint8Array, accounts: string[], walletAddress: string): boolean {
  if (data.length !== 12) return false;
  const discriminator = Buffer.from(data).readUInt32LE(0);
  if (discriminator !== 2) return false;
  const lamports = Buffer.from(data).readBigUInt64LE(4);
  if (lamports <= 0n) return false;
  if (accounts.length !== 2) return false;
  return accounts[0] === walletAddress && accounts[1] === associatedTokenAddress(walletAddress, WSOL_MINT);
}
