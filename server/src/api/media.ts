import express from 'express';

/**
 * Token icons come from DexScreener's CDN. The dashboard asks our API for them so a
 * user's browser never has to reach a third-party host, and so we control cache and
 * content type. Strictly constrained: https, one allowlisted host, one path prefix,
 * size-capped, no redirects followed.
 */
const ALLOWED_HOSTS = new Set(['cdn.dexscreener.com']);
const ALLOWED_PREFIX = '/cms/images/';
/** Raster types only: an SVG served from our origin could run script in it. */
const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const MAX_BYTES = 2_000_000;
const TTL_MS = 60 * 60_000;
const MAX_ENTRIES = 300;

interface Entry {
  expiresAt: number;
  contentType: string;
  body: Buffer;
}

const cache = new Map<string, Entry>();

export function mediaRouter() {
  const router = express.Router();

  router.get('/media', async (req, res) => {
    const raw = typeof req.query.u === 'string' ? req.query.u : '';
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      res.status(400).json({ error: 'bad_request', message: 'u must be an absolute URL' });
      return;
    }
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname) || !url.pathname.startsWith(ALLOWED_PREFIX)) {
      res.status(400).json({ error: 'not_allowed', message: 'Only DexScreener token images may be proxied' });
      return;
    }

    const key = url.toString();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      sendImage(res, hit.body, hit.contentType);
      return;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      const upstream = await fetch(key, { signal: controller.signal, redirect: 'error' });
      clearTimeout(timer);
      const type = (upstream.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (!upstream.ok || !ALLOWED_TYPES.has(type)) {
        res.status(404).end();
        return;
      }
      const body = Buffer.from(await upstream.arrayBuffer());
      if (body.byteLength > MAX_BYTES) {
        res.status(413).end();
        return;
      }
      if (cache.size >= MAX_ENTRIES) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(key, { expiresAt: Date.now() + TTL_MS, contentType: type, body });
      sendImage(res, body, type);
    } catch {
      res.status(502).end();
    }
  });

  return router;
}

function sendImage(res: express.Response, body: Buffer, contentType: string): void {
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'public, max-age=86400');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.send(body);
}
