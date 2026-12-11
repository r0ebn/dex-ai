import { describe, expect, it } from 'vitest';
import { modeSwitchView } from '../src/hooks/useMode';
import { dexscreenerUrlOf } from '../src/components/TokenLink';

describe('PAPER | LIVE switch', () => {
  it('is free when nothing runs and locks with a plain reason while a session does', () => {
    expect(modeSwitchView(null).locked).toBe(false);
    expect(modeSwitchView({ mode: 'paper', paperRunning: false, liveRunning: false }).locked).toBe(false);
    expect(modeSwitchView({ mode: 'live', paperRunning: false, liveRunning: true }).reason).toMatch(/real money/);
    expect(modeSwitchView({ mode: 'paper', paperRunning: true, liveRunning: false }).locked).toBe(true);
  });
});

describe('DexScreener links', () => {
  const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const pair = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj';
  it('prefers stored URL, then pair, then token, and invents nothing', () => {
    expect(dexscreenerUrlOf(mint, pair, `https://dexscreener.com/solana/${pair}`)).toBe(`https://dexscreener.com/solana/${pair}`);
    expect(dexscreenerUrlOf(mint, pair, 'https://evil.example')).toBe(`https://dexscreener.com/solana/${pair}`);
    expect(dexscreenerUrlOf(mint, null)).toBe(`https://dexscreener.com/solana/${mint}`);
    expect(dexscreenerUrlOf('nope', 'nope')).toBeNull();
  });
});
