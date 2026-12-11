import { describe, expect, it } from 'vitest';
import { decodeBase58, encodeBase58, isSolanaAddress } from '../src/wallet/base58.js';
import { addressFromSeed, derivePublicKey, generateSeed, signBytes, verifyBytes } from '../src/wallet/keys.js';
import { decryptSeed, encryptSeed, KeystoreError, serializeBlob } from '../src/wallet/keystore.js';
import { assembleSignedTransaction, parseTransaction, signatureToBase58 } from '../src/wallet/tx.js';
import { makeDb } from './helpers.js';
import { buildTransaction, JUPITER, PASSPHRASE, seedWallet, SYSTEM_PROGRAM } from './wallet-helpers.js';
import { createSigner } from '../src/wallet/signer.js';

describe('base58', () => {
  it('matches the standard vectors', () => {
    expect(encodeBase58(new Uint8Array())).toBe('');
    expect(encodeBase58(Buffer.from('Hello World!', 'utf8'))).toBe('2NEpo7TZRRrLZSi2U');
    expect(encodeBase58(new Uint8Array(32))).toBe('11111111111111111111111111111111');
    expect(Buffer.from(decodeBase58('2NEpo7TZRRrLZSi2U')).toString('utf8')).toBe('Hello World!');
  });

  it('round-trips random 32-byte keys', () => {
    for (let i = 0; i < 20; i += 1) {
      const bytes = new Uint8Array(generateSeed());
      expect(Array.from(decodeBase58(encodeBase58(bytes)))).toEqual(Array.from(bytes));
      expect(isSolanaAddress(encodeBase58(bytes))).toBe(true);
    }
    expect(isSolanaAddress('not-a-key')).toBe(false);
  });
});

describe('ed25519 wallet keys', () => {
  it('derives a stable 32-byte address per seed', () => {
    const seed = generateSeed();
    const address = addressFromSeed(seed);
    expect(address).toBe(addressFromSeed(seed));
    expect(decodeBase58(address).length).toBe(32);
    expect(addressFromSeed(generateSeed())).not.toBe(address);
  });

  it('signs and verifies, and rejects a changed message or key', () => {
    const seed = generateSeed();
    const message = Buffer.from('dexai-wallet-verify:test');
    const signature = signBytes(seed, message);
    expect(signature.length).toBe(64);
    expect(verifyBytes(derivePublicKey(seed), message, signature)).toBe(true);
    expect(verifyBytes(derivePublicKey(seed), Buffer.from('dexai-wallet-verify:tests'), signature)).toBe(false);
    expect(verifyBytes(derivePublicKey(generateSeed()), message, signature)).toBe(false);
    expect(signatureToBase58(signature).length).toBeGreaterThan(60);
  });
});

describe('encrypted keystore', () => {
  it('round-trips the seed and hides it in the blob', () => {
    const seed = generateSeed();
    const blob = encryptSeed(seed, PASSPHRASE);
    const recovered = decryptSeed(serializeBlob(blob), PASSPHRASE);
    expect(Array.from(recovered)).toEqual(Array.from(seed));
    const serialized = serializeBlob(blob);
    expect(serialized).not.toContain(encodeBase58(seed));
    expect(serialized).not.toContain(seed.toString('hex'));
    expect(serialized).not.toContain(seed.toString('base64'));
  });

  it('rejects a wrong passphrase and a weak one', () => {
    const blob = encryptSeed(generateSeed(), PASSPHRASE);
    expect(() => decryptSeed(blob, 'wrong-passphrase-1')).toThrowError(/did not decrypt/);
    try {
      decryptSeed(blob, 'wrong-passphrase-1');
    } catch (err) {
      expect((err as KeystoreError).code).toBe('WRONG_PASSPHRASE');
    }
    expect(() => encryptSeed(generateSeed(), 'short')).toThrowError(/at least/);
  });

  it('rejects a corrupted blob instead of guessing', () => {
    const blob = encryptSeed(generateSeed(), PASSPHRASE);
    expect(() => decryptSeed({ ...blob, ciphertext: 'AAAA' }, PASSPHRASE)).toThrow(KeystoreError);
    expect(() => decryptSeed('{not json', PASSPHRASE)).toThrowError(/valid JSON/);
  });

  it('refuses a truncated authentication tag and a tampered one', () => {
    const blob = encryptSeed(generateSeed(), PASSPHRASE);
    const tag = Buffer.from(blob.tag, 'base64');
    expect(tag).toHaveLength(16);

    expect(() => decryptSeed({ ...blob, tag: tag.subarray(0, 8).toString('base64') }, PASSPHRASE)).toThrowError(
      /authentication tag/,
    );
    try {
      decryptSeed({ ...blob, tag: tag.subarray(0, 8).toString('base64') }, PASSPHRASE);
    } catch (err) {
      expect((err as KeystoreError).code).toBe('CORRUPT_KEYSTORE');
    }

    const flipped = Buffer.from(tag);
    flipped[0] ^= 0xff;
    expect(() => decryptSeed({ ...blob, tag: flipped.toString('base64') }, PASSPHRASE)).toThrowError(
      /did not decrypt/,
    );
  });
});

describe('transaction wire format', () => {
  it('reads fee payer, instructions and signature slots', () => {
    const db = makeDb();
    const { address } = seedWallet(db);
    const base64 = buildTransaction({
      feePayer: address,
      instructions: [{ programId: JUPITER, data: [1, 2, 3] }],
    });
    const parsed = parseTransaction(base64);
    expect(parsed.numSignatures).toBe(1);
    expect(parsed.requiredSignatures).toBe(1);
    expect(parsed.feePayer).toBe(address);
    expect(parsed.instructions).toHaveLength(1);
    expect(parsed.instructions[0]?.programId).toBe(JUPITER);
    expect(Array.from(parsed.instructions[0]?.data ?? [])).toEqual([1, 2, 3]);
    expect(parsed.signatures[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it('keeps the signed message identical when a signature is inserted', () => {
    const db = makeDb();
    const { seed, address } = seedWallet(db);
    const base64 = buildTransaction({ feePayer: address, instructions: [{ programId: JUPITER }] });
    const parsed = parseTransaction(base64);
    const signature = signBytes(seed, parsed.message);
    const signed = parseTransaction(assembleSignedTransaction(parsed, signature));
    expect(signed.message.equals(parsed.message)).toBe(true);
    expect(Array.from(signed.signatures[0] ?? [])).toEqual(Array.from(signature));
    expect(verifyBytes(derivePublicKey(seed), signed.message, signature)).toBe(true);
  });
});

describe('signer unlock lifecycle', () => {
  it('stays locked without the environment passphrase and unlocks with it', () => {
    const db = makeDb();
    seedWallet(db);
    const locked = createSigner({ db, passphrase: () => undefined });
    expect(locked.unlock().reason).toBe('NO_PASSPHRASE');
    expect(locked.status().unlocked).toBe(false);
    const signer = createSigner({ db, passphrase: () => PASSPHRASE });
    expect(signer.unlock().ok).toBe(true);
    expect(signer.status().unlocked).toBe(true);
    signer.lock();
    expect(signer.status().unlocked).toBe(false);
  });

  it('reports a wrong environment passphrase instead of throwing', () => {
    const db = makeDb();
    seedWallet(db, 'a-different-passphrase');
    const signer = createSigner({ db, passphrase: () => PASSPHRASE });
    expect(signer.unlock().reason).toBe('WRONG_PASSPHRASE');
  });

  it('signs only the verification challenge text', () => {
    const db = makeDb();
    const { address } = seedWallet(db);
    const signer = createSigner({ db, passphrase: () => PASSPHRASE });
    signer.unlock();
    expect(() => signer.signChallenge(Buffer.from('some other message'))).toThrowError(/verification challenge/);
    expect(() => signer.signChallenge(Buffer.from(`dexai-wallet-verify:${address}:nonce:now`))).not.toThrow();
  });

  it('refuses any System Program instruction except the own-wSOL wrap transfer', () => {
    const db = makeDb();
    const { address } = seedWallet(db);
    const signer = createSigner({ db, passphrase: () => PASSPHRASE });
    signer.unlock();
    const tx = buildTransaction({
      feePayer: address,
      instructions: [{ programId: SYSTEM_PROGRAM }, { programId: JUPITER }],
    });
    const arm = signer.arm('order-1');
    return expect(signer.signSwap(tx, arm.token)).rejects.toThrowError(/only the SOL wrap transfer/);
  });
});
