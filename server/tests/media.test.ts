import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { makeDb, quietLogger, authedApp } from './helpers.js';

const ICON = 'https://cdn.dexscreener.com/cms/images/abc123.png?width=64';
/** The proxy caches per URL for the life of the module, so each test uses its own URL. */
const icon = (name: string) => `https://cdn.dexscreener.com/cms/images/${name}.png?width=64`;

function app() {
  const db = makeDb();
  return authedApp({ db, market: {} as DexScreenerClient, logger: quietLogger, staticDir: '/nonexistent' });
}

function stubUpstream(contentType: string, body = new Uint8Array([0x89, 0x50, 0x4e, 0x47])) {
  const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': contentType } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('token image proxy', () => {
  it('serves an allowlisted raster image with hard headers and caches it', async () => {
    const fetchMock = stubUpstream('image/png');
    const server = app();

    const first = await request(server).get(`/api/media?u=${encodeURIComponent(ICON)}`).expect(200);
    expect(first.headers['content-type']).toMatch(/^image\/png/);
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(first.headers['content-security-policy']).toContain("default-src 'none'");
    expect(first.headers['cache-control']).toContain('max-age=86400');

    await request(server).get(`/api/media?u=${encodeURIComponent(ICON)}`).expect(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an SVG, which could run script from our origin', async () => {
    stubUpstream('image/svg+xml');
    await request(app())
      .get(`/api/media?u=${encodeURIComponent(icon('svg-test'))}`)
      .expect(404);
  });

  it('refuses a host that is not the image CDN', async () => {
    const fetchMock = stubUpstream('image/png');
    await request(app())
      .get(`/api/media?u=${encodeURIComponent('https://evil.example/cms/images/abc.png')}`)
      .expect(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a relative or non-URL value', async () => {
    await request(app()).get('/api/media?u=%2Fcms%2Fimages%2Fx.png').expect(400);
    await request(app()).get('/api/media').expect(400);
  });
});
