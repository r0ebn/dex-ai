/**
 * Owner authentication API: first-run setup, login, logout and session probe.
 *
 * This router is mounted ahead of the owner gate because its routes must work without a session.
 * Anything that changes state here is throttled and audited; the passphrase itself never leaves the
 * request body and is never logged or returned.
 */
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { audit, rateLimit } from '../lib/security.js';
import {
  MIN_OWNER_PASSPHRASE_LENGTH,
  OWNER_COOKIE,
  OWNER_CSRF_HEADER,
  SESSION_TTL_MS,
  csrfMatches,
  hasOwnerPassphrase,
  issueOwnerSession,
  loginLockout,
  readOwnerSession,
  recordLoginAttempt,
  revokeOwnerSession,
  setOwnerPassphrase,
  verifyOwnerPassphrase,
} from '../auth/owner.js';
import { requestIsSecure, sessionTokenFrom } from '../auth/middleware.js';
import { consumeSetupToken, setupLocked, verifySetupToken } from '../auth/setup-token.js';

export interface AuthRouterDeps {
  db: Db;
  logger: Logger;
  /** Database file path, so a successful setup can delete the on-disk setup token. */
  dbPath?: string;
  now?: () => Date;
  ttlMs?: number;
  /** Owner sign-in on? Off by default; the session probe then says so plainly. */
  enabled?: boolean;
}

export const SETUP_TOKEN_HEADER = 'x-setup-token';

const setupSchema = z.object({
  passphrase: z.string().min(MIN_OWNER_PASSPHRASE_LENGTH).max(200),
});
const loginSchema = z.object({ passphrase: z.string().min(1).max(200) });
const rotateSchema = z.object({
  currentPassphrase: z.string().min(1).max(200),
  newPassphrase: z.string().min(MIN_OWNER_PASSPHRASE_LENGTH).max(200),
});

function cookieAttributes(req: Request): string {
  const secure = requestIsSecure(req) ? '; Secure' : '';
  return `Path=/; HttpOnly; SameSite=Strict${secure}`;
}

function setSessionCookie(req: Request, res: Response, token: string, ttlMs: number): void {
  res.setHeader('Set-Cookie', `${OWNER_COOKIE}=${token}; ${cookieAttributes(req)}; Max-Age=${Math.floor(ttlMs / 1000)}`);
}

function clearSessionCookie(req: Request, res: Response): void {
  res.setHeader('Set-Cookie', `${OWNER_COOKIE}=; ${cookieAttributes(req)}; Max-Age=0`);
}

const clientIp = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? 'unknown';

export function createAuthRouter({ db, logger, dbPath, now, ttlMs = SESSION_TTL_MS, enabled = true }: AuthRouterDeps): express.Router {
  const router = express.Router();
  const at = (): Date => (now ? now() : new Date());
  // Coarse flood guard in front of the per-address lockout below.
  const loginLimit = rateLimit({ name: 'owner-login', windowMs: 60_000, max: 10 });
  const setupLimit = rateLimit({ name: 'owner-setup', windowMs: 60_000, max: 5 });

  router.get('/auth/session', (req, res) => {
    if (!enabled) {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ configured: hasOwnerPassphrase(db), authenticated: true, authEnabled: false, csrfToken: null, expiresAt: null, setupLocked: true });
      return;
    }
    const session = readOwnerSession(db, sessionTokenFrom(req), { now: at() });
    res.setHeader('Cache-Control', 'no-store');
    const configured = hasOwnerPassphrase(db);
    res.json(
      session
        ? { configured, authenticated: true, authEnabled: true, csrfToken: session.csrfToken, expiresAt: session.expiresAt, setupLocked: true }
        : {
            configured,
            authenticated: false,
            authEnabled: true,
            csrfToken: null,
            expiresAt: null,
            // Setup needs a one-time token from the server host, so an anonymous visitor of the
            // preview URL cannot claim ownership.
            setupLocked: configured ? true : setupLocked(db, at()),
          },
    );
  });

  /**
   * First run only, and only with the one-time setup token. The token proves the caller can reach
   * the server host (file, mode 0600) or the deployment secret store; without it the route refuses,
   * so an unconfigured deployment stays closed to anonymous visitors.
   */
  router.post('/auth/setup', setupLimit, (req, res) => {
    if (hasOwnerPassphrase(db)) {
      res.status(409).json({ error: 'already_configured', message: 'An owner passphrase already exists. Sign in instead.' });
      return;
    }
    const presented = req.headers[SETUP_TOKEN_HEADER] ?? (req.body as { setupToken?: unknown } | undefined)?.setupToken;
    if (presented === undefined || presented === '') {
      res.status(401).json({
        error: 'setup_token_required',
        message: 'First-run setup needs the one-time setup token from the server host.',
      });
      return;
    }
    if (!verifySetupToken(db, presented, at())) {
      audit(db, 'Owner setup rejected: invalid setup token', { ip: clientIp(req) });
      logger.warn('auth', 'Owner setup rejected: invalid or expired setup token', { ip: clientIp(req) });
      res.status(403).json({
        error: 'setup_token_invalid',
        message: 'The setup token is invalid or expired.',
      });
      return;
    }
    const parsed = setupSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'weak_passphrase',
        message: `The owner passphrase must be ${MIN_OWNER_PASSPHRASE_LENGTH}-200 characters.`,
      });
      return;
    }
    setOwnerPassphrase(db, parsed.data.passphrase, at());
    consumeSetupToken(db, dbPath);
    const issued = issueOwnerSession(db, { ip: clientIp(req), userAgent: req.headers['user-agent'] ?? null, now: at(), ttlMs });
    setSessionCookie(req, res, issued.token, ttlMs);
    audit(db, 'Owner passphrase created', { ip: clientIp(req) });
    logger.info('auth', 'Owner passphrase created on first run; setup token consumed', { ip: clientIp(req) });
    res.status(201).json({
      configured: true,
      authenticated: true,
      csrfToken: issued.session.csrfToken,
      expiresAt: issued.session.expiresAt,
    });
  });

  router.post('/auth/login', loginLimit, (req, res) => {
    const ip = clientIp(req);
    const lock = loginLockout(db, ip, at());
    if (lock.locked) {
      res.setHeader('Retry-After', String(lock.retryAfterSeconds));
      audit(db, 'Owner login blocked by lockout', { ip, failures: lock.failures });
      res.status(429).json({
        error: 'locked_out',
        message: `Too many failed sign-ins. Try again in ${lock.retryAfterSeconds}s.`,
        retryAfterSeconds: lock.retryAfterSeconds,
      });
      return;
    }
    if (!hasOwnerPassphrase(db)) {
      res.status(409).json({ error: 'not_configured', message: 'No owner passphrase has been set yet.' });
      return;
    }
    const parsed = loginSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'A passphrase is required.' });
      return;
    }
    if (!verifyOwnerPassphrase(db, parsed.data.passphrase)) {
      recordLoginAttempt(db, ip, false, at());
      audit(db, 'Owner sign-in failed', { ip });
      logger.warn('auth', 'Owner sign-in failed', { ip });
      res.status(401).json({ error: 'invalid_credentials', message: 'Incorrect passphrase.' });
      return;
    }
    recordLoginAttempt(db, ip, true, at());
    const issued = issueOwnerSession(db, { ip, userAgent: req.headers['user-agent'] ?? null, now: at(), ttlMs });
    setSessionCookie(req, res, issued.token, ttlMs);
    audit(db, 'Owner signed in', { ip });
    logger.info('auth', 'Owner signed in', { ip });
    res.json({ configured: true, authenticated: true, csrfToken: issued.session.csrfToken, expiresAt: issued.session.expiresAt });
  });

  /**
   * Rotation: authenticated owner + valid CSRF token + the current passphrase. Every other session is
   * invalidated, because a passphrase change means the old one may have leaked.
   */
  router.post('/auth/passphrase', (req, res) => {
    const ip = clientIp(req);
    const token = sessionTokenFrom(req);
    const session = readOwnerSession(db, token, { now: at(), touch: false });
    if (!session) {
      res.status(401).json({ error: 'unauthorized', message: 'Owner sign-in required' });
      return;
    }
    if (!csrfMatches(session, req.headers[OWNER_CSRF_HEADER])) {
      res.status(403).json({ error: 'csrf_failed', message: 'Missing or invalid CSRF token' });
      return;
    }
    const lock = loginLockout(db, ip, at());
    if (lock.locked) {
      res.setHeader('Retry-After', String(lock.retryAfterSeconds));
      res.status(429).json({ error: 'locked_out', message: 'Too many failed attempts. Try again later.' });
      return;
    }
    const parsed = rotateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'weak_passphrase', message: `The new passphrase must be ${MIN_OWNER_PASSPHRASE_LENGTH}-200 characters.` });
      return;
    }
    if (!verifyOwnerPassphrase(db, parsed.data.currentPassphrase)) {
      recordLoginAttempt(db, ip, false, at());
      audit(db, 'Owner passphrase change rejected', { ip });
      res.status(401).json({ error: 'invalid_credentials', message: 'The current passphrase is incorrect.' });
      return;
    }
    setOwnerPassphrase(db, parsed.data.newPassphrase, at());
    const issued = issueOwnerSession(db, { ip, userAgent: req.headers['user-agent'] ?? null, now: at(), ttlMs });
    setSessionCookie(req, res, issued.token, ttlMs);
    audit(db, 'Owner passphrase changed', { ip });
    logger.info('auth', 'Owner passphrase changed; other sessions revoked', { ip });
    res.json({ configured: true, authenticated: true, csrfToken: issued.session.csrfToken, expiresAt: issued.session.expiresAt });
  });

  router.post('/auth/logout', (req, res) => {
    const token = sessionTokenFrom(req);
    const session = readOwnerSession(db, token, { now: at(), touch: false });
    revokeOwnerSession(db, token);
    clearSessionCookie(req, res);
    if (session) {
      audit(db, 'Owner signed out', { ip: clientIp(req) });
      logger.info('auth', 'Owner signed out', { ip: clientIp(req) });
    }
    res.status(204).end();
  });

  return router;
}
