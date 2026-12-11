import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_SOLANA_RPC_URL_KEY,
  resolveSolanaRpcUrl,
  resolveEnvValue,
  resolveHeliusRpcUrl,
  resolveHeliusApiKey,
  SOLANA_RPC_URL_KEY,
} from '../src/config/env.js';
import { clearRpcPool, rpcEndpoints } from '../src/providers/rpc-pool.js';
import { clearProviderHealth } from '../src/providers/health.js';
import { createProvidersRouter } from '../src/api/providers.js';

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env = { ...savedEnv };
  delete process.env[SOLANA_RPC_URL_KEY];
  delete process.env[LEGACY_SOLANA_RPC_URL_KEY];
  delete process.env.HELIUS_API_KEY;
  delete process.env.HELIUS_RPC_URL;
  clearRpcPool();
  clearProviderHealth();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
});

describe('Solana RPC environment migration', () => {
  it('reads the documented name first', () => {
    const setting = resolveSolanaRpcUrl({
      [SOLANA_RPC_URL_KEY]: 'https://solana-mainnet.g.alchemy.com/v2/primary-key',
      [LEGACY_SOLANA_RPC_URL_KEY]: 'https://solana-mainnet.g.alchemy.com/v2/legacy-key',
    } as NodeJS.ProcessEnv);

    expect(setting).toEqual({
      url: 'https://solana-mainnet.g.alchemy.com/v2/primary-key',
      source: 'primary',
    });
  });

  it('keeps an existing deployment working when only the deprecated name is saved', () => {
    const saved = 'https://solana-mainnet.g.alchemy.com/v2/legacy-key?app=trader';
    const setting = resolveSolanaRpcUrl({ [LEGACY_SOLANA_RPC_URL_KEY]: saved } as NodeJS.ProcessEnv);

    // The value is carried over verbatim — no path or query rewriting that could drop a key.
    expect(setting).toEqual({ url: saved, source: 'legacy' });
  });

  it('prefers a set primary even when the legacy value is blank or padded', () => {
    expect(resolveSolanaRpcUrl({ [SOLANA_RPC_URL_KEY]: '   ' } as NodeJS.ProcessEnv)).toEqual({
      url: null,
      source: 'unset',
    });
    expect(
      resolveSolanaRpcUrl({
        [SOLANA_RPC_URL_KEY]: '  https://rpc.example/key  ',
        [LEGACY_SOLANA_RPC_URL_KEY]: 'https://legacy.example/key',
      } as NodeJS.ProcessEnv),
    ).toEqual({ url: 'https://rpc.example/key', source: 'primary' });
  });

  it('reports unset rather than inventing an endpoint', () => {
    expect(resolveSolanaRpcUrl({} as NodeJS.ProcessEnv)).toEqual({ url: null, source: 'unset' });
  });

  it('builds the same provider endpoint from the legacy variable and warns once', () => {
    process.env[LEGACY_SOLANA_RPC_URL_KEY] = 'https://solana-mainnet.g.alchemy.com/v2/legacy-key';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = rpcEndpoints();
    const second = rpcEndpoints();

    expect(first[0]?.name).toBe('alchemy');
    expect(second[0]?.name).toBe('alchemy');
    expect(first[0]?.url).toBe('https://solana-mainnet.g.alchemy.com/v2/legacy-key');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(LEGACY_SOLANA_RPC_URL_KEY);
    expect(String(warn.mock.calls[0]?.[0])).toContain(SOLANA_RPC_URL_KEY);
    // The warning names the variables, never the value that carries the key.
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('legacy-key');
  });

  it('does not warn when the documented name is configured', () => {
    process.env[SOLANA_RPC_URL_KEY] = 'https://solana-mainnet.g.alchemy.com/v2/primary-key';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    rpcEndpoints();

    expect(warn).not.toHaveBeenCalled();
  });

  it('reports the migration state in provider health without the URL', async () => {
    process.env[LEGACY_SOLANA_RPC_URL_KEY] = 'https://solana-mainnet.g.alchemy.com/v2/legacy-key';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = express();
    app.use('/api', createProvidersRouter());

    const res = await request(app).get('/api/providers/health').expect(200);
    const text = JSON.stringify(res.body);

    expect(res.body.rpc.configured).toBe(true);
    expect(res.body.rpc.source).toBe('legacy');
    expect(res.body.rpc.endpoints[0]).toBe('alchemy');
    expect(text).not.toContain('legacy-key');
    expect(text).not.toContain('alchemy.com');
  });

  it('reports primary and unset sources as they are', async () => {
    const app = express();
    app.use('/api', createProvidersRouter());

    const unset = await request(app).get('/api/providers/health').expect(200);
    expect(unset.body.rpc.source).toBe('unset');

    process.env[SOLANA_RPC_URL_KEY] = 'https://solana-mainnet.g.alchemy.com/v2/primary-key';
    const primary = await request(app).get('/api/providers/health').expect(200);
    expect(primary.body.rpc.source).toBe('primary');
    expect(primary.body.rpc.configured).toBe(true);
  });
});

describe('Solana RPC value saved as a Vault reference', () => {
  // The Vault UI offers no rename and no edit, and it refuses a duplicate value — the only way to
  // give the endpoint its documented name is a second entry holding `{{vault.SOALAN_RPC_URL}}`.
  const saved = 'https://solana-mainnet.g.alchemy.com/v2/saved-key';

  it('expands one reference to the entry it names', () => {
    const setting = resolveSolanaRpcUrl({
      [SOLANA_RPC_URL_KEY]: '{{vault.SOALAN_RPC_URL}}',
      [LEGACY_SOLANA_RPC_URL_KEY]: saved,
    } as NodeJS.ProcessEnv);

    expect(setting).toEqual({ url: saved, source: 'primary', via: LEGACY_SOLANA_RPC_URL_KEY });
  });

  it('tolerates whitespace inside the token and around the entry', () => {
    const setting = resolveSolanaRpcUrl({
      [SOLANA_RPC_URL_KEY]: '  {{ vault.SOALAN_RPC_URL }}  ',
      [LEGACY_SOLANA_RPC_URL_KEY]: saved,
    } as NodeJS.ProcessEnv);

    expect(setting).toEqual({ url: saved, source: 'primary', via: LEGACY_SOLANA_RPC_URL_KEY });
  });

  it('never sends a reference to the provider when it does not resolve', () => {
    // Referenced entry missing: behave as unset instead of using the literal token as a URL.
    expect(
      resolveSolanaRpcUrl({ [SOLANA_RPC_URL_KEY]: '{{vault.NOT_SAVED}}' } as NodeJS.ProcessEnv),
    ).toEqual({ url: null, source: 'unset' });

    // Referenced entry blank: same.
    expect(
      resolveSolanaRpcUrl({
        [SOLANA_RPC_URL_KEY]: '{{vault.NOT_SAVED}}',
        NOT_SAVED: '   ',
      } as NodeJS.ProcessEnv),
    ).toEqual({ url: null, source: 'unset' });

    // A reference to another reference is not expanded twice.
    expect(
      resolveSolanaRpcUrl({
        [SOLANA_RPC_URL_KEY]: '{{vault.A}}',
        A: '{{vault.B}}',
        B: saved,
      } as NodeJS.ProcessEnv),
    ).toEqual({ url: null, source: 'unset' });
  });

  it('falls back to the deprecated entry when the reference does not resolve', () => {
    const setting = resolveSolanaRpcUrl({
      [SOLANA_RPC_URL_KEY]: '{{vault.NOT_SAVED}}',
      [LEGACY_SOLANA_RPC_URL_KEY]: saved,
    } as NodeJS.ProcessEnv);

    expect(setting).toEqual({ url: saved, source: 'legacy' });
  });

  it('builds the Alchemy endpoint from an expanded reference and does not warn about the old name', () => {
    process.env[SOLANA_RPC_URL_KEY] = '{{vault.SOALAN_RPC_URL}}';
    process.env[LEGACY_SOLANA_RPC_URL_KEY] = saved;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const endpoints = rpcEndpoints();

    expect(endpoints[0]?.name).toBe('alchemy');
    expect(endpoints[0]?.url).toBe(saved);
    expect(warn).not.toHaveBeenCalled();
  });

  it('serves the endpoint but never the URL through provider health', async () => {
    process.env[SOLANA_RPC_URL_KEY] = '{{vault.SOALAN_RPC_URL}}';
    process.env[LEGACY_SOLANA_RPC_URL_KEY] = saved;
    const app = express();
    app.use('/api', createProvidersRouter());

    const res = await request(app).get('/api/providers/health').expect(200);
    const text = JSON.stringify(res.body);

    expect(res.body.rpc).toMatchObject({
      configured: true,
      source: 'primary',
      primary: 'alchemy',
      via: LEGACY_SOLANA_RPC_URL_KEY,
    });
    expect(text).not.toContain('saved-key');
    expect(text).not.toContain('alchemy.com');
    expect(text).not.toContain('{{');
  });
});

describe('Helius Vault credential resolution', () => {
  it('resolves a Helius RPC URL reference', () => {
    expect(resolveHeliusRpcUrl({
      HELIUS_RPC_URL: '{{vault.NEW_HELIUS_RPC}}',
      NEW_HELIUS_RPC: 'https://rpc.helius.example/new',
    } as NodeJS.ProcessEnv)).toBe('https://rpc.helius.example/new');
  });

  it('resolves a Helius API key reference', () => {
    expect(resolveHeliusApiKey({
      HELIUS_API_KEY: '{{vault.NEW_HELIUS_KEY}}',
      NEW_HELIUS_KEY: 'test-key',
    } as NodeJS.ProcessEnv)).toBe('test-key');
  });

  it('rejects unresolved, blank and nested references', () => {
    expect(resolveEnvValue('HELIUS_RPC_URL', {
      HELIUS_RPC_URL: '{{vault.MISSING}}',
    } as NodeJS.ProcessEnv).value).toBeNull();

    expect(resolveEnvValue('HELIUS_API_KEY', {
      HELIUS_API_KEY: '{{vault.BLANK}}',
      BLANK: ' ',
    } as NodeJS.ProcessEnv).value).toBeNull();

    expect(resolveEnvValue('HELIUS_API_KEY', {
      HELIUS_API_KEY: '{{vault.A}}',
      A: '{{vault.B}}',
      B: 'secret',
    } as NodeJS.ProcessEnv).value).toBeNull();
  });

  it('keeps Alchemy primary and Helius secondary', () => {
    process.env.SOLANA_RPC_URL = 'https://solana-mainnet.g.alchemy.com/v2/test';
    process.env.HELIUS_RPC_URL = '{{vault.TEST_HELIUS_RPC}}';
    process.env.TEST_HELIUS_RPC = 'https://rpc.helius.example/test';

    const endpoints = rpcEndpoints();
    expect(endpoints[0]?.name).toBe('alchemy');
    expect(endpoints[1]?.name).toBe('helius-rpc');
    expect(endpoints[1]?.url).toBe('https://rpc.helius.example/test');
  });
});
