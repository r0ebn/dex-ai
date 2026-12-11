import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrakeBar, brakeGeometry, peakPctOf } from '../src/components/BrakeBar';
import { RpcOnboarding } from '../src/components/RpcOnboarding';
import { openingWallet, TICKET_DEFAULT_CAPITAL_USD } from '../src/components/Ticket';

/** the default brakes: target +20, hard brake -10, trail 10. */
const brakes = { takeProfitPct: 20, stopLossPct: 10, trailingPct: 10 };

describe('the brake journey follows lifecycle.ts, not a prettier invention', () => {
  it('a peak under +trailing% leaves the trail unarmed, waking point shown', () => {
    const g = brakeGeometry({ ...brakes, currentPct: 4, peakPct: 6 })!;
    expect(g.trail).toBe('waiting');
    expect(g.armsAt).toBe(10);
    expect(g.trailingStop).toBeNull();
    expect(g.stopLoss).toBe(-10);
    expect(g.takeProfit).toBe(20);
  });

  it('armed, the stop is highWater x (1 - trailing/100), in percent from entry', () => {
    // Peak +15%, trail 10%: 1.15 x 0.90 = 1.035, so the stop sits at +3.5%.
    const g = brakeGeometry({ ...brakes, currentPct: 12, peakPct: 15 })!;
    expect(g.trail).toBe('armed');
    expect(g.trailingStop).toBeCloseTo(3.5, 10);
  });

  it('a peak of exactly +trailing% arms it, just under entry', () => {
    const g = brakeGeometry({ ...brakes, currentPct: 8, peakPct: 10 })!;
    expect(g.trail).toBe('armed');
    expect(g.trailingStop).toBeCloseTo(-1, 10);
  });

  it('a tight hard brake can still be closer than an armed trail', () => {
    const g = brakeGeometry({ takeProfitPct: 20, stopLossPct: 0.5, trailingPct: 10, currentPct: 8, peakPct: 10 })!;
    expect(g.trailingStop!).toBeLessThan(g.stopLoss);
    const html = renderToStaticMarkup(
      <BrakeBar input={{ takeProfitPct: 20, stopLossPct: 0.5, trailingPct: 10, currentPct: 8, peakPct: 10 }} />,
    );
    expect(html).toContain('the hard brake is closer');
  });

  it('the live price raises a stale peak, exactly as evaluateExit judges it', () => {
    const g = brakeGeometry({ ...brakes, currentPct: 14, peakPct: 11 })!;
    expect(g.peak).toBe(14);
    expect(g.trailingStop).toBeCloseTo(2.6, 10);
  });

  it('no peak in the payload means no invented peak', () => {
    const g = brakeGeometry({ ...brakes, currentPct: 4, peakPct: null })!;
    expect(g.trail).toBe('unknown');
    expect(g.peak).toBeNull();
    expect(g.trailingStop).toBeNull();
    const html = renderToStaticMarkup(<BrakeBar input={{ ...brakes, currentPct: 4, peakPct: null }} />);
    expect(html).toContain('does not report the peak yet');
    expect(html).not.toContain('sb-brake-tick--peak');
  });

  it('a price that overshot a brake between checks still fits on the bar', () => {
    const g = brakeGeometry({ ...brakes, currentPct: 26, peakPct: 26 })!;
    expect(g.at(26)).toBeLessThan(100);
    expect(g.at(g.takeProfit)).toBeLessThan(g.at(26));
    expect(g.at(g.stopLoss)).toBeGreaterThan(0);
    expect(g.at(0)).toBeGreaterThan(g.at(g.stopLoss));
  });

  it('nonsense brakes draw nothing, and a raw high water needs its entry', () => {
    expect(brakeGeometry({ takeProfitPct: 0, stopLossPct: 10, trailingPct: 10 })).toBeNull();
    expect(brakeGeometry({ takeProfitPct: Number.NaN, stopLossPct: 10, trailingPct: 10 })).toBeNull();
    expect(peakPctOf(null, 0.0002)).toBeNull();
    expect(peakPctOf(undefined, 0.0002)).toBeNull();
    expect(peakPctOf(0.0001, null)).toBeNull();
    expect(peakPctOf(0.0001, 0.000115)).toBeCloseTo(15, 8);
  });

  it('the ticket preview explains 20/10/10 and follows the typed numbers', () => {
    const html = renderToStaticMarkup(<BrakeBar preview input={brakes} />);
    expect(html).toContain('trailing wakes at');
    expect(html).toContain('+10%');
    expect(html).toContain('loss brake');
    expect(html).toContain('-10%');
    expect(html).toContain('+20%');
    const tight = renderToStaticMarkup(
      <BrakeBar preview input={{ takeProfitPct: 8, stopLossPct: 5, trailingPct: 10 }} />,
    );
    expect(tight).toContain('before the trailing brake can wake');
  });
});

describe('the ticket wallet connects in your head', () => {
  it('only the untouched factory pair is re-opened aligned', () => {
    // 3 hunters x 5 positions x $20 = $300, plus $10 for pretend fees.
    expect(TICKET_DEFAULT_CAPITAL_USD).toBe(310);
    expect(openingWallet({ capitalUsd: 100, reserveUsd: 25 })).toEqual({ capitalUsd: 310, reserveUsd: 0 });
  });

  it('any other saved pair is the owner\u2019s own choice, shown exactly as saved', () => {
    expect(openingWallet({ capitalUsd: 500, reserveUsd: 50 })).toEqual({ capitalUsd: 500, reserveUsd: 50 });
    expect(openingWallet({ capitalUsd: 100, reserveUsd: 0 })).toEqual({ capitalUsd: 100, reserveUsd: 0 });
    expect(openingWallet({ capitalUsd: 310, reserveUsd: 0 })).toEqual({ capitalUsd: 310, reserveUsd: 0 });
  });
});

describe('the RPC card accuses nobody it should not', () => {
  it('shows only on an explicit false, with the exact two-minute steps', () => {
    const html = renderToStaticMarkup(<RpcOnboarding rpcConfigured={false} />);
    expect(html).toContain('New Token and Momentum can watch, but not buy yet');
    expect(html).toContain('https://www.helius.dev');
    expect(html).toContain('https://www.alchemy.com');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY');
    expect(html).toContain('.env.example');
    expect(html).toContain('no credit card');
    expect(html).toContain('P6');
  });

  it('a configured RPC, or an older engine that says nothing, shows no card', () => {
    expect(renderToStaticMarkup(<RpcOnboarding rpcConfigured />)).toBe('');
    expect(renderToStaticMarkup(<RpcOnboarding />)).toBe('');
  });
});
