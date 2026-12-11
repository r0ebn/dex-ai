/**
 * The owner gate in front of every sensitive /api route.
 *
 * Layered exactly as the threat model needs: a server-side session cookie (HttpOnly, SameSite=Strict,
 * Secure when the request arrived over TLS) identifies the owner; a per-session CSRF token echoed in
 * a header closes the remaining cross-site write path; an Origin/Sec-Fetch-Site check rejects writes
 * that did not come from this application.
 */
import type { NextFunction, Request, Response } from 'express';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { OWNER_COOKIE, OWNER_CSRF_HEADER, readOwnerSession, revokeOwnerSession, type OwnerSession } from './owner.js';

/** The only /api paths reachable without a session. Both health probes are dependency-free reads. */
export const PUBLIC_API_PATHS = new Set(['/health', '/healthz', '/ready']);

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface OwnerGateOptions {
  db: Db;
  logger: Logger;
  now?: () => Date;
  idleMs?: number;
  /** False (the default product shape): no sign-in at all. Cross-site write
   *  rejection still runs, so a random website in the owner's browser cannot
   *  POST to the loopback dashboard behind their back. */
  enabled?: boolean;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    const value = part.slice(index + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function sessionTokenFrom(req: Request): string | undefined {
  return parseCookies(req.headers.cookie)[OWNER_COOKIE];
}

/** True when the browser reached us over TLS, directly or through a proxy that says so. */
export function requestIsSecure(req: Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && (proto.split(',')[0] ?? '').trim().toLowerCase() === 'https') return true;
  return Boolean(req.secure);
}

export function csrfHeader(req: Request): string | undefined {
  const raw = req.headers[OWNER_CSRF_HEADER];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** True when a write came from this application (or a non-browser client with no Origin). */
export function sameSiteWrite(req: Request): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site === 'cross-site') return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    const forwarded = req.headers['x-forwarded-host'];
    const expectedHost = (typeof forwarded === 'string' ? (forwarded.split(',')[0] ?? '') : '').trim() || req.headers.host;
    try { return new URL(origin).host === expectedHost; } catch { return false; }
  }
  return true;
}

export function ownerAuth({ db, logger, now, idleMs, enabled = true }: OwnerGateOptions) {
  return function ownerGate(req: Request, res: Response, next: NextFunction): void {
    const at = (): Date => (now ? now() : new Date());
    const path = req.path.replace(/\/+$/, '') || '/';
    if (PUBLIC_API_PATHS.has(path) || path === '/auth' || path.startsWith('/auth/')) {
      next();
      return;
    }

    if (!enabled) {
      if (UNSAFE.has(req.method) && !sameSiteWrite(req)) {
        logger.warn('auth', 'Rejected cross-site write (owner auth off)', { path: req.path, origin: req.headers.origin ?? null });
        res.status(403).json({ error: 'csrf_failed', message: 'Cross-site requests are not accepted' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      next();
      return;
    }

    const token = sessionTokenFrom(req);
    const session = readOwnerSession(db, token, { now: at(), idleMs });
    if (!session) {
      if (token) revokeOwnerSession(db, token);
      res.setHeader('Cache-Control', 'no-store');
      res.status(401).json({ error: 'unauthorized', message: 'Owner sign-in required' });
      return;
    }

    if (UNSAFE.has(req.method)) {
      const site = req.headers['sec-fetch-site'];
      if (typeof site === 'string' && site === 'cross-site') {
        logger.warn('auth', 'Rejected cross-site write', { path: req.path, origin: req.headers.origin ?? null });
        res.status(403).json({ error: 'csrf_failed', message: 'Cross-site requests are not accepted' });
        return;
      }
      const origin = req.headers.origin;
      if (typeof origin === 'string' && origin.length > 0) {
        const forwarded = req.headers['x-forwarded-host'];
        const expectedHost = (typeof forwarded === 'string' ? (forwarded.split(',')[0] ?? '') : '').trim() || req.headers.host;
        let originHost = '';
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = '';
        }
        if (!originHost || originHost !== expectedHost) {
          logger.warn('auth', 'Rejected cross-origin write', { path: req.path, origin });
          res.status(403).json({ error: 'csrf_failed', message: 'Origin does not match this application' });
          return;
        }
      }
      const provided = csrfHeader(req);
      const expected = Buffer.from(session.csrfToken, 'utf8');
      const given = Buffer.from(typeof provided === 'string' ? provided : '', 'utf8');
      const ok = given.length === expected.length && expected.equals(given);
      if (!ok) {
        logger.warn('auth', 'Rejected write without a valid CSRF token', { path: req.path, method: req.method });
        res.status(403).json({ error: 'csrf_failed', message: 'Missing or invalid CSRF token' });
        return;
      }
    }

    res.locals.owner = session as OwnerSession;
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
}
