import type { NextFunction, Request, Response } from 'express';
import type { Db } from '../db/client.js';

/**
 * Security headers for the API and the built single-page client. The client needs inline
 * style attributes (React `style` props), hence style-src 'unsafe-inline'; scripts stay
 * same-origin only. WebSocket sources are only opened up outside production for the Vite
 * hot-reload channel.
 */
export function securityHeaders({ production }: { production: boolean }) {
  const connect = production ? `'self'` : `'self' ws: wss:`;
  const csp = [
    `default-src 'self'`,
    `script-src 'self'`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: https:`,
    `font-src 'self' data:`,
    `connect-src ${connect}`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
  ].join('; ');

  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    next();
  };
}

interface Bucket {
  hits: number[];
}

export interface RateLimiterOptions {
  name: string;
  windowMs: number;
  max: number;
  /** Optional extra key (for example an authorized Telegram user id). */
  key?: (req: Request) => string;
}

/**
 * Fixed-window in-memory limiter for expensive or state-changing endpoints. The app is
 * single-tenant, so per-process state is enough; a restart clearing the counters is acceptable.
 */
export function rateLimit({ name, windowMs, max, key }: RateLimiterOptions) {
  const buckets = new Map<string, Bucket>();
  let lastSweep = Date.now();

  const sweep = (now: number) => {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    for (const [k, b] of buckets) {
      b.hits = b.hits.filter((t) => now - t < windowMs);
      if (b.hits.length === 0) buckets.delete(k);
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    sweep(now);
    const id = `${name}:${key ? key(req) : req.ip ?? 'unknown'}`;
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { hits: [] };
      buckets.set(id, bucket);
    }
    bucket.hits = bucket.hits.filter((t) => now - t < windowMs);
    if (bucket.hits.length >= max) {
      const oldest = bucket.hits[0] ?? now;
      const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: 'rate_limited',
        message: `Too many requests (${name}); retry in ${retryAfter}s`,
      });
      return;
    }
    bucket.hits.push(now);
    next();
  };
}

/** Owner actions land in system_logs with scope 'audit' so they can be reviewed later. */
export function audit(db: Db, action: string, meta: Record<string, unknown> = {}): void {
  try {
    db.prepare(
      `INSERT INTO system_logs (created_at, level, scope, message, meta_json) VALUES (?, 'info', 'audit', ?, ?)`,
    ).run(new Date().toISOString(), action, JSON.stringify(meta));
  } catch {
    // Audit must never break the action it records.
  }
}

/** Removes a secret from any string before it is logged or persisted. */
export function redact(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join('[redacted]');
  }
  return out;
}
