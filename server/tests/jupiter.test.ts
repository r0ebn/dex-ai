import { describe, expect, it } from 'vitest';
import { createJupiterClient, USDC_MINT } from '../src/execution/jupiter.js';

const route = {
  inputMint: USDC_MINT,
  outputMint: 'So11111111111111111111111111111111111111112',
  inAmount: '50000000',
  outAmount: '750000000',
  priceImpactPct: '0.0012',
  slippageBps: 100,
  routePlan: [{ swapInfo: { label: 'Raydium' } }, { swapInfo: { label: 'Orca' } }],
};

function clientWith(response: Partial<Response> | (() => Promise<never>), opts: { timeoutMs?: number } = {}) {
  const urls: string[] = [];
  const fetchImpl = (async (url: URL) => {
    urls.push(url.toString());
    if (typeof response === 'function') return response();
    return {
      ok: true,
      json: async () => route,
      ...response,
    } as Response;
  }) as typeof fetch;
  const client = createJupiterClient({ fetchImpl, baseUrl: 'https://quotes.example/quote', now: () => new Date('2026-01-01T00:00:00Z'), ...opts });
  return { client, urls };
}

describe('Jupiter quote client', () => {
  it('asks for a USDC→token route and converts the impact fraction to percent', async () => {
    const { client, urls } = clientWith({});
    const q = await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '50000000', slippageBps: 120 });
    expect(q).not.toBeNull();
    expect(q?.outAmount).toBe('750000000');
    expect(q?.priceImpactPct).toBeCloseTo(0.12, 6);
    expect(q?.routeLabels).toEqual(['Raydium', 'Orca']);
    expect(q?.source).toBe('jupiter');
    const url = new URL(urls[0] as string);
    expect(url.searchParams.get('inputMint')).toBe(USDC_MINT);
    expect(url.searchParams.get('amount')).toBe('50000000');
    expect(url.searchParams.get('slippageBps')).toBe('120');
    expect(url.searchParams.get('restrictIntermediateTokens')).toBe('true');
  });

  it('returns null and records why when the HTTP call fails', async () => {
    const { client } = clientWith({ ok: false, status: 429, json: async () => ({}) } as Response);
    const q = await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '1', slippageBps: 100 });
    expect(q).toBeNull();
    expect(client.lastError()).toContain('429');
  });

  it('treats a body without a route as no quote', async () => {
    const { client } = clientWith({ json: async () => ({ inAmount: '5', outAmount: '0' }) } as Response);
    expect(await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '5', slippageBps: 100 })).toBeNull();
    expect(client.lastError()).toBe('Jupiter quote returned no route');
  });

  it('never throws when the network rejects', async () => {
    const { client } = clientWith(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '1', slippageBps: 100 })).toBeNull();
    expect(client.lastError()).toBe('ECONNREFUSED');
  });

  it('clears the error after a later successful quote', async () => {
    let fail = true;
    const client = createJupiterClient({
      baseUrl: 'https://quotes.example/quote',
      fetchImpl: (async () => {
        if (fail) return { ok: false, status: 503, json: async () => ({}) } as Response;
        return { ok: true, json: async () => route } as Response;
      }) as typeof fetch,
    });
    expect(await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '1', slippageBps: 100 })).toBeNull();
    expect(client.lastError()).toContain('503');
    fail = false;
    expect(await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '1', slippageBps: 100 })).not.toBeNull();
    expect(client.lastError()).toBeNull();
  });

  it('keeps a plausible impact when the field is missing or malformed', async () => {
    const { client } = clientWith({ json: async () => ({ ...route, priceImpactPct: 'n/a' }) } as Response);
    const q = await client.quote({ inputMint: USDC_MINT, outputMint: route.outputMint, amount: '1', slippageBps: 100 });
    expect(q?.priceImpactPct).toBe(0);
  });
});
