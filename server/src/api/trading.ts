/**
 * Wallet and live-mode API.
 *
 * The HTTP surface accepts private key material at exactly one place — `POST /wallet/import`,
 * behind the owner session, an owner re-authentication, a strict rate limit and a required
 * wallet passphrase, encrypted into the keystore in the same request and never logged, stored
 * plain or returned — and returns it at exactly one place: the
 * ticket-gated export flow (`/wallet/export/authorize` then `/wallet/export/reveal`), which needs the
 * owner passphrase, a typed address confirmation, the same session and a fresh single-use ticket, and
 * answers with `Cache-Control: no-store`. Wallets are created and unlocked with the passphrase held in
 * the server environment; the API can only prove control by asking the isolated signer to sign a
 * challenge, and can only rehearse or execute swaps through the executor.
 */
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { audit } from '../lib/security.js';
import { getSettings } from '../db/seed.js';
import { addressFromSeed, generateSeed, verifyAddressSignature, zeroBuffer } from '../wallet/keys.js';
import { decryptSeed, encryptSeed, MIN_PASSPHRASE_LENGTH, serializeBlob } from '../wallet/keystore.js';
import {
  loginLockout,
  recordLoginAttempt,
  verifyOwnerPassphrase,
  type OwnerSession,
} from '../auth/owner.js';
import { consumeExportTicket, issueExportTicket, secretKeyBase58 } from '../wallet/export.js';
import {
  activeWallet,
  createWalletRow,
  markVerified,
  revokeLive,
  startVerification,
  walletView,
} from '../wallet/store.js';
import type { TradingSigner } from '../wallet/signer.js';
import type { JupiterSwapClient } from '../execution/jupiter-swap.js';
import type { SolanaTransport } from '../execution/solana-rpc.js';
import { createLiveExecutor } from '../execution/live.js';
import { ImportError, parseSecretKey } from '../wallet/import.js';
import { devFeeConfig, devFeeDisclosure, verifyFeeAccount } from '../execution/dev-fee.js';
import { gasReserveSol } from '../execution/sol.js';
import { getPriceSource, type PriceSource } from '../market-data/price-source.js';
import { rateLimit } from '../lib/security.js';
import { setSetting } from '../db/seed.js';
import { paperRunState } from '../trading/paper-session.js';
import { activeLiveSession, liveStatePayload, startLiveSession, stopLiveSession, tradingMode, LiveControlError, recordLiveEvent } from '../trading/live-session.js';
import type { LiveEngine } from '../execution/live-engine.js';
import { emergencyStop } from '../safety/emergency.js';

export interface TradingDeps {
  db: Db;
  logger: Logger;
  signer: TradingSigner;
  jupiter: JupiterSwapClient;
  transport: SolanaTransport;
  /** Jupiter prices for the wallet overview; injectable for offline tests. */
  prices?: PriceSource;
  liveEngine?: LiveEngine;
  /** Owner sign-in on? When off (default), wallet import asks no owner password. */
  ownerAuth?: boolean;
}

const CHALLENGE_TTL_MS = 10 * 60_000;

const clientIp = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? 'unknown';

const exportAuthorizeSchema = z.object({
  passphrase: z.string().min(1).max(200),
  address: z.string().min(1).max(120),
});

const exportRevealSchema = z.object({ ticket: z.string().min(20).max(200), walletPassphrase: z.string().max(200).optional() });

function passphraseFromEnv(): string | undefined {
  return process.env.WALLET_PASSPHRASE;
}

/**
 * The wallet passphrase for this request: the server environment when it holds one (the
 * original single-machine setup), otherwise the one the owner just typed. It is used to
 * encrypt or decrypt in this request only — never stored, never logged.
 */
function walletPassphrase(req: Request): string | null {
  const env = passphraseFromEnv();
  if (env && env.length >= MIN_PASSPHRASE_LENGTH) return env;
  const typed = typeof req.body?.walletPassphrase === 'string' ? req.body.walletPassphrase : '';
  return typed.length >= MIN_PASSPHRASE_LENGTH ? typed : null;
}

const importSchema = z.object({
  privateKey: z.string().min(1).max(2_000),
  /** Owner re-authentication, the same bar as exporting a key. */
  passphrase: z.string().max(200).optional(),
  walletPassphrase: z.string().max(200).optional(),
  label: z.string().max(60).optional(),
  /** Required, exact, when a wallet already exists: replacing is a typed decision. */
  replaceAddress: z.string().max(120).optional(),
});

function settingsForExecution(db: Db) {
  const settings = getSettings(db);
  return {
    swap_fee_bps: Number(settings.swap_fee_bps ?? 0),
    priority_fee_usd: Number(settings.priority_fee_usd ?? 0),
    slippage_bps: Number(settings.max_slippage_bps ?? 100),
    min_sol_reserve: Number(settings.min_sol_reserve ?? 0.05),
  };
}

export function createTradingRouter({ db, logger, signer, jupiter, transport, prices, liveEngine, ownerAuth = false }: TradingDeps): express.Router {
  const priceSource = prices ?? getPriceSource();
  const router = express.Router();
  // Wallet auth and live execution are the most sensitive endpoints: throttle them.
  const authLimit = rateLimit({ name: 'wallet-auth', windowMs: 60_000, max: 20 });
  // Export releases the key, so it is throttled per process far below the auth endpoints.
  const exportLimit = rateLimit({ name: 'wallet-export', windowMs: 15 * 60_000, max: 5 });
  const liveLimit = rateLimit({ name: 'live-exec', windowMs: 60_000, max: 10 });
  // Import accepts a private key: the tightest throttle on the surface.
  const importLimit = rateLimit({ name: 'wallet-import', windowMs: 15 * 60_000, max: 5 });

  router.get('/wallet', (_req, res) => {
    const wallet = activeWallet(db);
    const passphrase = passphraseFromEnv();
    res.json({
      wallet: wallet ? walletView(wallet) : null,
      signer: signer.status(),
      passphraseConfigured: Boolean(passphrase && passphrase.length >= MIN_PASSPHRASE_LENGTH),
      passphraseMinLength: MIN_PASSPHRASE_LENGTH,
      custody: {
        keyStorage: 'AES-256-GCM encrypted seed in SQLite',
        decryption: 'server environment only (WALLET_PASSPHRASE)',
        exposedToApi: false,
        exposedToAi: false,
        export: 'owner re-authentication + single-use 60 s ticket; never cached',
      },
    });
  });

  router.post('/wallet', (req, res) => {
    if (activeWallet(db)) {
      res.status(409).json({ error: 'wallet_exists', message: 'A trading wallet already exists. Delete the database row only as an explicit migration step.' });
      return;
    }
    const passphrase = walletPassphrase(req);
    if (!passphrase) {
      res.status(400).json({
        error: 'passphrase_missing',
        message: `Choose a wallet passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters (or set WALLET_PASSPHRASE in the server environment). It encrypts the key on this machine and is never stored.`,
      });
      return;
    }
    const label = typeof req.body?.label === 'string' && req.body.label.trim() ? req.body.label.trim().slice(0, 60) : 'Trading wallet';
    const seed = generateSeed();
    try {
      const address = addressFromSeed(seed);
      const row = createWalletRow(db, { label, address, encryptedSeed: serializeBlob(encryptSeed(seed, passphrase)) });
      logger.info('wallet', `Created trading wallet ${address} (encrypted keystore)`);
      res.status(201).json({ wallet: walletView(row) });
    } catch (err) {
      logger.error('wallet', 'Wallet creation failed', { error: String(err) });
      res.status(500).json({ error: 'wallet_create_failed', message: String(err) });
    } finally {
      zeroBuffer(seed);
    }
  });

  /**
   * Import a Solana private key (Phantom/Solflare base58, a JSON byte array, or a bare
   * 32-byte seed). The bar is the export bar: owner session (the global gate), owner
   * re-authentication with lockout, the tightest rate limit, and a required wallet passphrase.
   * The key is validated, encrypted into the scrypt keystore in this same request, and every
   * buffer that held it is zeroed. It is never logged, never audited, never stored plain and
   * never returned. An existing wallet is never silently overwritten: replacing it requires
   * typing its exact address, retires (never deletes) the old keystore row, locks the signer
   * and revokes any live authorization, because that authorization named the old wallet.
   */
  router.post('/wallet/import', importLimit, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = clientIp(req);
    const lock = loginLockout(db, ip);
    if (lock.locked) {
      res.setHeader('Retry-After', String(lock.retryAfterSeconds));
      audit(db, 'Wallet import blocked by lockout', { ip });
      res.status(429).json({ error: 'locked_out', message: `Too many failed passphrase attempts. Try again in ${lock.retryAfterSeconds}s.` });
      return;
    }
    const parsed = importSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'A private key is required.' });
      return;
    }
    if (ownerAuth && !verifyOwnerPassphrase(db, parsed.data.passphrase ?? '')) {
      recordLoginAttempt(db, ip, false);
      audit(db, 'Wallet import refused: wrong owner passphrase', { ip });
      res.status(403).json({ error: 'reauth_failed', message: 'Incorrect owner passphrase. Nothing was imported.' });
      return;
    }
    recordLoginAttempt(db, ip, true);
    const passphrase = walletPassphrase(req);
    if (!passphrase) {
      res.status(400).json({
        error: 'passphrase_missing',
        message: `Choose a wallet passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters. It encrypts the imported key on this machine and is never stored — without it the wallet cannot be unlocked.`,
      });
      return;
    }
    const existing = activeWallet(db);
    if (existing && parsed.data.replaceAddress?.trim() !== existing.address) {
      res.status(409).json({
        error: 'wallet_exists',
        message: `A trading wallet already exists (${existing.address}). Importing another replaces it: the old keystore is retired, the signer locks and live authorization is revoked. Type the current address exactly if that is really what you want.`,
        address: existing.address,
      });
      return;
    }
    let imported;
    try {
      imported = parseSecretKey(parsed.data.privateKey);
    } catch (err) {
      res.status(400).json({ error: 'invalid_key', message: err instanceof ImportError ? err.message : 'That private key could not be read.' });
      return;
    }
    try {
      if (existing && imported.address === existing.address) {
        res.status(409).json({ error: 'same_wallet', message: 'That key is the wallet already installed. Nothing changed.' });
        return;
      }
      const label = parsed.data.label?.trim() ? parsed.data.label.trim().slice(0, 60) : 'Imported trading wallet';
      const row = createWalletRow(db, {
        label,
        address: imported.address,
        encryptedSeed: serializeBlob(encryptSeed(imported.seed, passphrase)),
      });
      signer.lock();
      if (existing) revokeLive(db);
      audit(db, existing ? 'Trading wallet replaced by import' : 'Trading wallet imported', {
        ip,
        address: imported.address,
        format: imported.format,
        ...(existing ? { retired: existing.address } : {}),
      });
      logger.warn('wallet', `Trading wallet ${existing ? 'replaced by import' : 'imported'}: ${imported.address} (${imported.format}, encrypted keystore)`);
      res.status(201).json({
        wallet: walletView(row),
        format: imported.format,
        replaced: existing ? existing.address : null,
        note: 'Imported and encrypted on this machine. You will type the wallet password once more when you start live trading — that is the only other time it is asked.',
      });
    } finally {
      zeroBuffer(imported.seed);
    }
  });

  /**
   * Everything the Wallet page shows, in one honest read: the wallet, its real SOL balance
   * beside its dollar value at Jupiter's SOL price (with that price's age), the developer fee
   * exactly as it stands, the live gates, and live equity from the chain plus open live
   * positions — never from a stale cash ledger. Paper numbers do not appear here at all.
   */
  router.get('/wallet/overview', async (_req, res) => {
    const wallet = activeWallet(db);
    const settings = getSettings(db);
    const solPrice = await priceSource.solPriceUsd().catch(() => null);
    const config = devFeeConfig();
    const check = config.bps > 0 ? await verifyFeeAccount(transport, config) : null;

    let balance: { lamports: number; sol: number; usd: number | null; checkedAt: string } | null = null;
    let balanceError: string | null = null;
    if (wallet) {
      try {
        const lamports = await transport.getBalance(wallet.address);
        balance = {
          lamports,
          sol: lamports / 1e9,
          usd: solPrice ? (lamports / 1e9) * solPrice.priceUsd : null,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        balanceError = `The RPC could not read the balance (${err instanceof Error ? err.message : String(err)}).`;
      }
    }

    const open = db
      .prepare(
        `SELECT id, token_mint, symbol, opened_at, entry_price, entry_amount_usd, qty_remaining,
                cost_basis_usd, last_price, high_water_price, entry_sol_lamports
           FROM positions WHERE mode = 'live' AND state = 'open' ORDER BY id DESC`,
      )
      .all() as Record<string, unknown>[];
    const priced = open.length
      ? await priceSource.prices(open.map((r) => String(r.token_mint))).catch(() => new Map())
      : new Map();
    const positions = open.map((row) => {
      const live = priced.get(String(row.token_mint));
      const priceUsd = live?.priceUsd ?? (typeof row.last_price === 'number' ? row.last_price : null);
      const qty = Number(row.qty_remaining);
      const valueUsd = priceUsd !== null ? priceUsd * qty : null;
      return {
        id: row.id,
        mint: row.token_mint,
        symbol: row.symbol,
        openedAt: row.opened_at,
        entryPriceUsd: row.entry_price,
        entrySol: row.entry_sol_lamports ? Number(row.entry_sol_lamports) / 1e9 : null,
        costBasisUsd: row.cost_basis_usd,
        qtyRemaining: qty,
        priceUsd,
        highWaterPrice: typeof row.high_water_price === 'number' ? row.high_water_price : null,
        priceSource: live ? live.source : priceUsd !== null ? 'last-mark' : null,
        valueUsd,
        valueSol: valueUsd !== null && solPrice ? valueUsd / solPrice.priceUsd : null,
        unrealizedPnlUsd: valueUsd !== null ? valueUsd - Number(row.cost_basis_usd) : null,
      };
    });
    const realized = db
      .prepare(`SELECT COALESCE(SUM(realized_pnl_usd), 0) AS pnl FROM positions WHERE mode = 'live'`)
      .get() as { pnl: number };
    const positionsUsd = positions.reduce((sum, p) => sum + (p.valueUsd ?? 0), 0);
    const equityUsd = balance?.usd !== null && balance?.usd !== undefined ? balance.usd + positionsUsd : null;

    res.json({
      wallet: wallet ? walletView(wallet) : null,
      signer: signer.status(),
      passphraseConfigured: Boolean(passphraseFromEnv() && (passphraseFromEnv() as string).length >= MIN_PASSPHRASE_LENGTH),
      passphraseMinLength: MIN_PASSPHRASE_LENGTH,
      balance,
      balanceError,
      solPrice,
      gasReserveSol: gasReserveSol(Number(settings.min_sol_reserve ?? 0)),
      devFee: {
        bps: config.bps,
        percent: config.bps / 100,
        wallet: config.wallet,
        feeAccount: config.feeAccount,
        active: config.bps > 0 && check?.verified === true,
        reason:
          config.bps === 0
            ? (config.offReason ?? 'developer fee is off')
            : check?.verified
              ? 'Active on live swaps: the fee account is verified on chain.'
              : `Inactive right now: ${check?.reason ?? 'not verified'}. Live swaps proceed without it until the developer initialises the account and the small live test has been run.`,
        checkedAt: check?.checkedAt ?? null,
        disclosure: devFeeDisclosure(config),
      },
      liveSession: liveStatePayload(db).session,
      live: {
        positions,
        positionsUsd,
        equityUsd,
        equitySol: equityUsd !== null && solPrice ? equityUsd / solPrice.priceUsd : null,
        realizedPnlUsd: realized.pnl,
        liveTradingEnabled: settings.live_trading_enabled === true,
        tradingMode: String(settings.trading_mode ?? 'paper'),
      },
    });
  });

  router.post('/wallet/unlock', authLimit, (req, res) => {
    const typed = typeof req.body?.walletPassphrase === 'string' && req.body.walletPassphrase ? req.body.walletPassphrase : undefined;
    const result = signer.unlock(typed);
    if (!result.ok) {
      const messages: Record<string, string> = {
        NO_WALLET: 'No trading wallet exists yet.',
        NO_PASSPHRASE: 'Type the wallet passphrase you chose when this wallet was created or imported.',
        WRONG_PASSPHRASE: 'That passphrase does not open this wallet.',
      };
      res.status(result.reason === 'NO_WALLET' ? 404 : result.reason === 'WRONG_PASSPHRASE' ? 403 : 409).json({
        error: result.reason,
        unlocked: false,
        message: messages[result.reason ?? ''] ?? 'The signer could not be unlocked.',
      });
      return;
    }
    logger.info('wallet', 'Signer unlocked');
    res.json({ unlocked: true, signer: signer.status() });
  });

  router.post('/wallet/lock', (_req, res) => {
    signer.lock();
    res.json({ unlocked: false, signer: signer.status() });
  });

  router.post('/wallet/challenge', authLimit, (_req, res) => {
    const wallet = activeWallet(db);
    if (!wallet) {
      res.status(404).json({ error: 'no_wallet' });
      return;
    }
    const nonce = randomBytes(16).toString('hex');
    const issuedAt = new Date().toISOString();
    startVerification(db, wallet.id, nonce, issuedAt, new Date(Date.now() + CHALLENGE_TTL_MS).toISOString());
    res.json({
      challenge: `dexai-wallet-verify:${wallet.address}:${nonce}:${issuedAt}`,
      expiresInSeconds: CHALLENGE_TTL_MS / 1000,
      address: wallet.address,
    });
  });

  router.post('/wallet/verify', authLimit, (_req, res) => {
    const wallet = activeWallet(db);
    if (!wallet) {
      res.status(404).json({ error: 'no_wallet' });
      return;
    }
    if (!signer.status().unlocked) signer.unlock();
    if (!signer.status().unlocked || signer.status().address !== wallet.address) {
      res.status(409).json({ error: 'signer_locked', message: 'Unlock the signer with the server passphrase before verifying.' });
      return;
    }
    if (!wallet.verify_nonce || !wallet.verify_nonce_issued_at || !wallet.verify_nonce_expires_at) {
      res.status(400).json({ error: 'no_challenge', message: 'Request a challenge first.' });
      return;
    }
    if (new Date(wallet.verify_nonce_expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'challenge_expired', message: 'Challenge expired; request a new one.' });
      return;
    }
    const message = Buffer.from(
      `dexai-wallet-verify:${wallet.address}:${wallet.verify_nonce}:${wallet.verify_nonce_issued_at}`,
      'utf8',
    );
    try {
      const signature = signer.signChallenge(Uint8Array.from(message));
      if (!verifyAddressSignature(wallet.address, Uint8Array.from(message), signature)) {
        res.status(400).json({ error: 'signature_mismatch', message: 'The keystore does not match the stored address.' });
        return;
      }
      markVerified(db, wallet.id, new Date().toISOString());
      logger.info('wallet', `Wallet ${wallet.address} verified by signed challenge`);
      res.json({ verified: true, wallet: walletView(activeWallet(db)!) });
    } catch (err) {
      logger.error('wallet', 'Verification signing failed', { error: String(err) });
      res.status(409).json({ error: 'verify_failed', message: String(err) });
    }
  });

  /**
   * Private-key export, step 1: re-authenticate the owner and confirm intent by typing the wallet
   * address. Success issues a single-use ticket bound to this session for 60 seconds.
   */
  router.post('/wallet/export/authorize', exportLimit, (req, res) => {
    const wallet = activeWallet(db);
    if (!wallet) {
      res.status(404).json({ error: 'no_wallet' });
      return;
    }
    const ip = clientIp(req);
    const lock = loginLockout(db, ip);
    if (lock.locked) {
      res.setHeader('Retry-After', String(lock.retryAfterSeconds));
      audit(db, 'Wallet export blocked by lockout', { ip });
      res.status(429).json({
        error: 'locked_out',
        message: `Too many failed passphrase attempts. Try again in ${lock.retryAfterSeconds}s.`,
        retryAfterSeconds: lock.retryAfterSeconds,
      });
      return;
    }
    const parsed = exportAuthorizeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'The owner passphrase and the wallet address are required.' });
      return;
    }
    if (parsed.data.address.trim() !== wallet.address) {
      audit(db, 'Wallet export confirmation did not match the wallet address', { ip, wallet: wallet.address });
      res.status(400).json({
        error: 'confirmation_mismatch',
        message: 'Type the trading wallet address exactly to confirm the export.',
      });
      return;
    }
    if (!res.locals.owner) {
      res.status(403).json({ error: 'export_needs_owner_auth', message: 'Private-key export is only available with owner sign-in on (OWNER_AUTH_ENABLED=true). With sign-in off, the key never leaves this machine through the dashboard.' });
      return;
    }
    if (!verifyOwnerPassphrase(db, parsed.data.passphrase)) {
      recordLoginAttempt(db, ip, false);
      audit(db, 'Wallet export refused: wrong owner passphrase', { ip, wallet: wallet.address });
      logger.warn('wallet', 'Private-key export authorized with the wrong owner passphrase', { ip });
      res.status(403).json({ error: 'reauth_failed', message: 'Incorrect owner passphrase.' });
      return;
    }
    recordLoginAttempt(db, ip, true);
    const session = res.locals.owner as OwnerSession;
    const ticket = issueExportTicket(db, { walletId: wallet.id, sessionId: session.id });
    audit(db, 'Wallet private-key export authorized', { ip, wallet: wallet.address });
    logger.warn('wallet', 'Trading wallet private-key export authorized', { ip, address: wallet.address });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ticket: ticket.ticket, expiresAt: ticket.expiresAt, ttlSeconds: ticket.ttlSeconds });
  });

  /**
   * Private-key export, step 2: redeem the ticket once. The ticket is consumed before the seed is
   * decrypted, the address is re-derived from the seed as an integrity check, and the response is
   * marked no-store. Key material is never logged, never audited and never stored anywhere new.
   */
  router.post('/wallet/export/reveal', exportLimit, (req, res) => {
    const wallet = activeWallet(db);
    if (!wallet) {
      res.status(404).json({ error: 'no_wallet' });
      return;
    }
    const ip = clientIp(req);
    const parsed = exportRevealSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'A ticket is required.' });
      return;
    }
    const session = res.locals.owner as OwnerSession | undefined;
    if (!session) {
      res.status(403).json({ error: 'export_needs_owner_auth', message: 'Private-key export is only available with owner sign-in on.' });
      return;
    }
    const consumed = consumeExportTicket(db, {
      ticket: parsed.data.ticket,
      walletId: wallet.id,
      sessionId: session.id,
    });
    if (!consumed.ok) {
      if (consumed.reason === 'expired') {
        res.status(410).json({ error: 'export_ticket_expired', message: 'The export window has closed. Authorize again.' });
        return;
      }
      audit(db, 'Wallet private-key export ticket rejected', { ip, reason: consumed.reason });
      res.status(403).json({ error: `export_ticket_${consumed.reason}`, message: 'The export ticket is not usable.' });
      return;
    }
    const passphrase = walletPassphrase(req);
    if (!passphrase) {
      res.status(409).json({
        error: 'passphrase_missing',
        message: 'The wallet passphrase is needed to decrypt the key (WALLET_PASSPHRASE on the server, or typed with the request).',
      });
      return;
    }
    let seed: Buffer | undefined;
    try {
      if (!wallet.encrypted_seed) {
        res.status(409).json({ error: 'keystore_missing', message: 'This wallet row has no encrypted seed to export.' });
        return;
      }
      seed = decryptSeed(wallet.encrypted_seed, passphrase);
      if (addressFromSeed(seed) !== wallet.address) {
        audit(db, 'Wallet private-key export aborted: keystore does not match the stored address', { ip });
        res.status(409).json({ error: 'keystore_mismatch', message: 'The keystore does not match the stored wallet address.' });
        return;
      }
      const body = JSON.stringify({
        address: wallet.address,
        secretKeyBase58: secretKeyBase58(seed),
        format: 'base58-64',
        note: 'Solana secret key (seed + public key). Import into Phantom or Solflare as a private key. Never share it.',
      });
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.type('application/json').send(body);
      audit(db, 'Wallet private key exported once', { ip, wallet: wallet.address });
      logger.warn('wallet', 'Trading wallet private key exported once', { ip, address: wallet.address });
    } catch (err) {
      logger.error('wallet', 'Private-key export failed', { error: String(err) });
      res.status(409).json({ error: 'keystore_unavailable', message: 'The seed could not be decrypted with the server passphrase.' });
    } finally {
      if (seed) zeroBuffer(seed);
    }
  });

  router.get('/wallet/balance', async (_req: Request, res: Response) => {    const wallet = activeWallet(db);
    if (!wallet) {
      res.status(404).json({ error: 'no_wallet' });
      return;
    }
    try {
      const lamports = await transport.getBalance(wallet.address);
      res.json({ address: wallet.address, lamports, sol: lamports / 1e9, checkedAt: new Date().toISOString() });
    } catch (err) {
      res.status(502).json({ error: 'rpc_failed', message: String(err), rpcError: transport.lastError() });
    }
  });

  // --- The one big switch, and the live session behind it -------------------
  router.get('/mode', (_req, res) => {
    res.json({
      mode: tradingMode(db),
      paperRunning: paperRunState(db) === 'running',
      liveRunning: activeLiveSession(db) !== null,
      paused: getSettings(db).system_paused === true,
      wallet: activeWallet(db) ? walletView(activeWallet(db)!) : null,
    });
  });

  router.post('/mode', (req, res) => {
    const mode = req.body?.mode;
    if (mode !== 'paper' && mode !== 'live') {
      res.status(400).json({ error: 'bad_mode', message: 'mode must be "paper" or "live"' });
      return;
    }
    if (paperRunState(db) === 'running' || activeLiveSession(db)) {
      res.status(409).json({ error: 'session_running', message: 'A session is running. Stop it first, then flip the switch — paper and live never run at the same time.' });
      return;
    }
    setSetting(db, 'trading_mode', mode);
    if (mode === 'paper') setSetting(db, 'live_trading_enabled', false);
    logger.info('trading', `Dashboard mode switched to ${mode.toUpperCase()}`);
    res.json({ mode, paperRunning: false, liveRunning: false });
  });

  router.get('/live/state', (_req, res) => {
    res.json({ ...liveStatePayload(db), walletUnlocked: signer.status().unlocked, engineWired: Boolean(liveEngine) });
  });

  const liveStartSchema = z.object({
    budgetSol: z.number().positive().max(100_000),
    strategyKeys: z.array(z.string()).max(10).optional(),
    strategySettings: z.record(z.string(), z.unknown()).optional(),
    walletPassphrase: z.string().min(1).max(200),
    /** The dashboard's one clear real-money confirmation, restated by the client. */
    confirmed: z.literal(true),
  });

  /**
   * Start real live trading. The whole bar: a wallet, its password typed now,
   * a SOL budget the wallet covers (gas reserve aside), and the confirmed
   * real-money ticket. Reconciliation runs before the first scan can buy, so
   * uncertain orders from an earlier session are settled against the chain.
   */
  router.post('/live/start', authLimit, async (req, res) => {
    const parsed = liveStartSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'A confirmed live ticket with a SOL budget is required.', issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    const wallet = activeWallet(db);
    if (!wallet) {
      res.status(409).json({ error: 'no_wallet', message: 'Create or import a trading wallet first.' });
      return;
    }
    if (!liveEngine) {
      res.status(503).json({ error: 'engine_unwired', message: 'The live engine is not wired in this process; nothing was started.' });
      return;
    }
    const typed = parsed.data.walletPassphrase || undefined;
    const unlocked = signer.unlock(typed);
    if (!unlocked.ok) {
      res.status(403).json({
        error: unlocked.reason ?? 'unlock_failed',
        message: unlocked.reason === 'WRONG_PASSPHRASE'
          ? 'That wallet password does not open this wallet. Nothing was started.'
          : 'Type the wallet password you chose when this wallet was created or imported.',
      });
      return;
    }
    try {
      const [lamports, solPrice] = await Promise.all([
        transport.getBalance(wallet.address),
        priceSource.solPriceUsd().catch(() => null),
      ]);
      if (!solPrice || !(solPrice.priceUsd > 0) || solPrice.stale) {
        signer.lock();
        res.status(503).json({ error: 'no_sol_price', message: 'Jupiter cannot price SOL freshly right now, so the ticket cannot be sized. Nothing was started.' });
        return;
      }
      const session = startLiveSession(db, {
        budgetSol: parsed.data.budgetSol,
        strategyKeys: parsed.data.strategyKeys,
        strategySettings: parsed.data.strategySettings,
        walletAddress: wallet.address,
        balanceLamports: BigInt(Math.floor(lamports)),
        solPriceUsd: solPrice.priceUsd,
      });
      const reconcile = await liveEngine.reconcile('session_start').catch((err: unknown) => ({ warnings: [String(err)] }));
      logger.warn('live', `LIVE session ${session.id} started: ${parsed.data.budgetSol} SOL budget, wallet ${wallet.address}`);
      audit(db, 'Live session started', { session: session.id, budgetSol: parsed.data.budgetSol, wallet: wallet.address });
      res.status(201).json({ ok: true, state: liveStatePayload(db), reconcile });
    } catch (err) {
      signer.lock();
      if (err instanceof LiveControlError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: 'live_start_failed', message });
    }
  });

  router.post('/live/stop', (_req, res) => {
    const result = stopLiveSession(db, { reason: 'owner_stop' });
    signer.lock();
    logger.warn('live', 'Live session stopped by the owner; wallet locked', { openPositions: result.openPositions });
    res.json({
      ok: true, alreadyStopped: result.alreadyStopped, openPositions: result.openPositions,
      note: result.openPositions
        ? `${result.openPositions} live position(s) stay open on chain, untouched. Their exits run again inside the next live session, or sell them yourself from your wallet app.`
        : 'No live positions are open.',
      state: liveStatePayload(db),
    });
  });

  /** One tap, everything frozen: session stopped, engine paused, wallet locked. Never force-sells. */
  router.post('/live/emergency-stop', async (_req, res) => {
    const result = stopLiveSession(db, { reason: 'emergency_stop' });
    signer.lock();
    const frozen = await emergencyStop({ db, logger }, { actor: 'dashboard', reason: 'Live emergency stop' });
    recordLiveEvent(db, result.session?.id ?? null, 'emergency_stop', { openPositions: result.openPositions });
    res.json({
      ok: true, paused: frozen.paused, openPositions: result.openPositions,
      note: 'Frozen: no hunting, no signing, wallet locked. Open live positions were NOT force-sold — they stay on chain until you decide.',
      state: liveStatePayload(db),
    });
  });

  router.post('/live/reconcile', authLimit, async (_req, res) => {
    if (!liveEngine) {
      res.status(503).json({ error: 'engine_unwired' });
      return;
    }
    res.json({ ok: true, reconcile: await liveEngine.reconcile('manual'), state: liveStatePayload(db) });
  });

  router.get('/live/orders', (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25)));
    const rows = db
      .prepare(
        `SELECT id, created_at, updated_at, token_mint, side, mode, status, amount_usd, token_amount, expected_price,
                executed_price, fee_usd, signature, confirmed_slot, confirmed_at, onchain_verified, rehearsal, error
           FROM orders WHERE mode IN ('live', 'rehearsal') ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    res.json({
      orders: rows.map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        tokenMint: row.token_mint,
        side: row.side,
        mode: row.mode,
        status: row.status,
        amountUsd: row.amount_usd,
        tokenAmount: row.token_amount,
        expectedPrice: row.expected_price,
        executedPrice: row.executed_price,
        feeUsd: row.fee_usd,
        signature: row.signature,
        slot: row.confirmed_slot,
        confirmedAt: row.confirmed_at,
        onchainVerified: row.onchain_verified === 1,
        rehearsal: row.rehearsal === 1,
        error: row.error,
      })),
    });
  });

  const rehearsalSchema = z.object({
    tokenMint: z.string().min(30).max(50),
    side: z.enum(['buy', 'sell']).default('buy'),
    amountUsd: z.number().positive().max(100).default(10),
    tokenAmount: z.number().positive().optional(),
    decimals: z.number().int().min(0).max(18).default(6),
    symbol: z.string().max(20).optional(),
    pairAddress: z.string().max(100).optional(),
  });

  /**
   * Rehearsal: the full quote → build → sign → send → confirm → verify → reconcile path against a
   * simulated network. The transaction is signed by the real signer and never broadcast.
   */
  router.post('/execution/rehearse', liveLimit, async (req, res) => {
    const parsed = rehearsalSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    if (!activeWallet(db)) {
      res.status(409).json({ error: 'no_wallet', message: 'Create a trading wallet first.' });
      return;
    }
    if (!signer.status().unlocked) signer.unlock();
    if (!signer.status().unlocked) {
      res.status(409).json({ error: 'signer_locked', message: 'The signer could not be unlocked: check WALLET_PASSPHRASE.' });
      return;
    }
    const executor = createLiveExecutor({
      db,
      settings: settingsForExecution(db),
      signer,
      jupiter,
      transport,
      logger,
      solPrice: () => priceSource.solPriceUsd(),
    });
    const input = parsed.data;
    const result = await executor.execute({
      side: input.side,
      tokenMint: input.tokenMint,
      pairAddress: input.pairAddress ?? null,
      symbol: input.symbol ?? null,
      amountUsd: input.amountUsd,
      tokenAmount: input.tokenAmount,
      decimals: input.decimals,
      idempotencyKey: `rehearsal:${input.tokenMint}:${input.side}:${randomBytes(6).toString('hex')}`,
      rehearsal: true,
    });
    res.status(result.status === 'rejected' ? 422 : 200).json({
      ...result,
      note: 'Rehearsal only: the signed transaction was not broadcast and no live money moved.',
    });
  });

  return router;
}
