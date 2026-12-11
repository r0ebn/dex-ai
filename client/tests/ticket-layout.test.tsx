import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Ticket } from '../src/components/Ticket';
import { LiveRealMoneyConfirm, LiveTicket } from '../src/components/Live';
import { rapi, remRingkas } from '../src/components/TicketParts';

/**
 * 11 Dec 2026: the ticket was a mess and starting meant scrolling
 * first, paper and live alike. The layout answer is a compact first screen
 * (money, three switches, a pinned start bar) with everything else folded —
 * so these tests guard the two ways that could quietly go wrong: a control
 * lost in the furniture move, and the real-money confirmation made compact.
 * Folds render mounted-but-hidden, which is exactly what lets a static
 * render prove every field is still in the ticket.
 */

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('the paper ticket starts on its first screen, and loses no control', () => {
  const html = renderToStaticMarkup(<Ticket />);

  it('capital, three switches on, arithmetic, confirmation and start — all unfolded', () => {
    expect(html).toContain('Paper capital');
    expect(html).toContain('value="310"');
    expect(count(html, 'sb-tk-switch')).toBe(3);
    expect(count(html, 'checked=""')).toBe(3);
    for (const name of ['New Token', 'Momentum', 'P6']) expect(html).toContain(name);
    // The brakes and slots read at a glance, the chosen numbers untouched.
    expect(count(html, '+20% · −10% · trail 10%')).toBe(3);
    expect(count(html, '5 × $20')).toBe(3);
    expect(html).toContain('The arithmetic, out loud:');
    expect(html).toContain('3 hunters × 5 positions × $20');
    expect(html).toContain('15 slots · $310');
    expect(html).toContain('I understand this is practice with pretend money');
    // The start button lives in the pinned bar (sticky in sahabat.css),
    // after the folds in the document but never below the screen.
    expect(html.indexOf('sb-tk-bar')).toBeGreaterThan(-1);
    expect(html.indexOf('Start paper session')).toBeGreaterThan(html.indexOf('sb-tk-bar'));
  });

  it('every hunter keeps its five numbers and brake preview, folded and labelled', () => {
    for (const label of ['Profit target (%)', 'Loss brake (%)', 'Trailing brake (%)', 'Max positions', 'Size per position ($)']) {
      expect(count(html, label), label).toBe(3);
    }
    expect(count(html, 'sb-brakes--preview')).toBe(3);
    expect(html).toContain('three losses in a row send it to rest');
    // Three Tune folds plus Advanced, all closed, all real buttons.
    expect(count(html, 'aria-expanded="false"')).toBe(4);
    expect(count(html, 'hidden=""')).toBe(4);
    expect(html).toContain('aria-label="Tune New Token: profit target, brakes, positions and size"');
    expect(html).toContain('aria-controls="tiket-paper-p6"');
    expect(html).toContain('id="tiket-paper-p6"');
  });

  it('the engine settings fold away with their values still readable', () => {
    expect(html).toContain('Advanced settings');
    expect(html).toContain('scan every 5 min · slippage 100 bps · reserve $0');
    for (const label of ['Scan interval (minutes)', 'Max slippage (bps)', 'Safe reserve ($)']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('it only guards the older, unticketed book');
    // Minimum liquidity appears only when the server really has the setting;
    // no catalog has answered in a static render, so no field is invented.
    expect(html).not.toContain('Minimum liquidity');
  });
});

describe('the live ticket is the same shape, in real SOL', () => {
  const html = renderToStaticMarkup(
    <LiveTicket
      address="7xKz9mQpR4tW8yBn3Vc6Hd1Js5Lf2Ag9Ue4Xi7Po"
      balanceSol={1.25}
      balanceUsd={250}
      gasReserveSol={0.02}
      solPrice={200}
      openCount={2}
      onStarted={() => undefined}
    />,
  );

  it('budget, wallet, switches and start on the first screen; nothing starts itself', () => {
    expect(html).toContain('Live session ticket · real SOL');
    expect(html).toContain('Session budget');
    expect(html).toContain('value="0.5"');
    expect(html).toContain('In the wallet now <b>1.2500 SOL</b>');
    expect(html).toContain('gas reserve <b>0.020 SOL</b>');
    // Real positions left on chain are named in the ticket, not buried below it.
    expect(html).toContain('2 live positions are still open on chain');
    expect(count(html, 'sb-tk-switch')).toBe(3);
    expect(count(html, '+20% · −10% · trail 10%')).toBe(3);
    expect(count(html, '5 × 0.100 SOL')).toBe(3);
    expect(html).toContain('15 slots · 0.5000 SOL ≈ $100.00');
    expect(html.indexOf('Start live trading…')).toBeGreaterThan(html.indexOf('sb-tk-bar'));
    expect(html).toContain('This button starts nothing by itself');
    // The password is asked at the confirmation and nowhere else.
    expect(html).not.toContain('type="password"');
  });

  it('every live number survives the move, SOL sizes included', () => {
    for (const label of ['Profit target (%)', 'Loss brake (%)', 'Trailing brake (%)', 'Max positions', 'Size per position (SOL)']) {
      expect(count(html, label), label).toBe(3);
    }
    expect(count(html, 'sb-brakes--preview')).toBe(3);
    expect(count(html, 'aria-expanded="false"')).toBe(3);
    expect(html).toContain('≈ $20.00 today');
    expect(html).toContain('memecoins can go to zero');
  });
});

describe('the real-money confirmation is never made compact', () => {
  it('names the money, the wallet, every hunter, the worst case, and asks the password', () => {
    const html = renderToStaticMarkup(
      <LiveRealMoneyConfirm
        hunters={[{ name: 'New Token', sizeSol: 0.1 }, { name: 'P6', sizeSol: 0.05 }]}
        budgetSol={0.5}
        dollars=" ≈ $100.00"
        address="7xKz9mQpR4tW8yBn3Vc6Hd1Js5Lf2Ag9Ue4Xi7Po"
        password=""
        onPassword={() => undefined}
        busy={false}
        onStart={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(html).toContain('<b>This is real money.</b>');
    expect(html).toContain('<b>0.5000 SOL ≈ $100.00</b>');
    expect(html).toContain('7xKz9mQp…');
    expect(html).toContain('New Token 0.100 SOL, P6 0.050 SOL');
    expect(html).toContain('including all of the budget');
    expect(html).toContain('nothing else will ask you first');
    expect(html).toContain('Wallet password');
    expect(html).toContain('type="password"');
    expect(html).toContain('Yes — start live with 0.5000 SOL of real money');
    expect(html).toContain('Not yet');
    expect(html).not.toContain('hidden');
  });
});

describe('the glanceable numbers stay honest while typing', () => {
  it('trims float dust, keeps halves, and dashes an empty field', () => {
    expect(rapi(20)).toBe('20');
    expect(rapi(0.5)).toBe('0.5');
    expect(rapi(10.0000001)).toBe('10');
    expect(rapi(Number.NaN)).toBe('—');
    expect(remRingkas({ takeProfitPct: 20, stopLossPct: 10, trailingPct: 10 })).toBe('+20% · −10% · trail 10%');
  });
});
