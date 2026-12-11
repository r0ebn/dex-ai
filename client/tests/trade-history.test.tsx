import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LivePositionView, PositionItem } from '../src/lib/api';
import type { SahabatCatatan } from '../src/lib/sahabat';
import { TradeHistory, hargaKoin, liveHistory, paperHistory, type HistoryTrade } from '../src/components/TradeHistory';

/**
 * nobody should have to ask where the trade history is (11 Dec 2026). It lives under
 * the open positions now, whole — these tests guard the book against the
 * ways a history quietly lies: trades lost or mis-sorted, a memecoin price
 * rounded to $0.00, a lane invented for a trade the payload never labelled,
 * paper and live facts mixed, and 418 rows rendered at once.
 */

const MINT = '7xKz9mQpR4tW8yBn3Vc6Hd1Js5Lf2Ag9Ue4Xi7Po';
const count = (html: string, needle: string) => html.split(needle).length - 1;

const posisi = (over: Partial<PositionItem>): PositionItem => ({
  id: 1, mint: MINT, symbol: 'STONK', pairAddress: '9aBcDeFgHiJkLmNoPqRsTuVwXyZ123456789abcd',
  state: 'closed', strategyKey: 'p6', openedAt: '2026-12-10T02:00:00.000Z', closedAt: '2026-12-10T02:35:00.000Z',
  entryPrice: 0.0001234, lastPrice: 0.0001481, entryAmountUsd: 20, tokenAmount: 162_000, qtyRemaining: 0,
  costBasisUsd: 0, marketValueUsd: 0, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, realizedPnlUsd: 3.86,
  feesUsd: 0.14, takeProfitPct: 20, stopLossPct: 10, trailingStopPct: 10, takeProfitPrice: 0.000148,
  stopPrice: 0.000111, highWaterPrice: 0.00016, lastCheckedAt: null, exitReason: 'trailing_stop',
  exitReasonLabel: null, ageMinutes: 35, liquidityUsd: null, entryLiquidityUsd: null, quoteSource: null,
  decisionId: null, ...over,
});

const cerita = (over: Partial<SahabatCatatan['closed'][number]>): SahabatCatatan['closed'][number] => ({
  id: 1, symbol: 'STONK', mint: MINT, dexscreenerUrl: `https://dexscreener.com/solana/${MINT}`,
  imageUrl: 'https://cdn.example/stonk.png', strategy: 'p6', strategyName: 'P6 Fast Hunter',
  lane: 'p6', laneLabel: 'P6', story: 'x', pnlUsd: 3.86, pnlPct: 19.3,
  exitReason: 'trailing_stop', closedAt: '2026-12-10T02:35:00.000Z', ...over,
});

describe('the paper book is whole, sorted, and only enriched where the payload knows', () => {
  it('newest close first, lane and logo borrowed by id, never invented for older trades', () => {
    const trades = paperHistory(
      [
        posisi({ id: 1 }),
        posisi({ id: 2, symbol: 'OLD', strategyKey: 'momentum', closedAt: '2026-11-20T02:00:00.000Z', realizedPnlUsd: -2 }),
        posisi({ id: 3, symbol: 'NEW', strategyKey: 'new_token', closedAt: '2026-12-11T02:00:00.000Z' }),
      ],
      [cerita({ id: 1 })],
    );
    expect(trades.map((t) => t.id)).toEqual([3, 1, 2]);
    expect(trades[1].lane).toBe('p6');
    expect(trades[1].imageUrl).toContain('stonk.png');
    expect(trades[2].lane).toBeNull();
    expect(trades[2].imageUrl).toBeNull();
    // A closed position's lastPrice is the sell fill, read in the engine.
    expect(trades[1].exitPrice).toBe(0.0001481);
    expect(trades[1].entryUsd).toBe(20);
  });

  it('if the full payload never answers, the journal thirty still show, facts only', () => {
    const trades = paperHistory([], [cerita({})]);
    expect(trades).toHaveLength(1);
    expect(trades[0].entryPrice).toBeNull();
    expect(trades[0].pnlUsd).toBe(3.86);
  });

  it('a memecoin price is never rounded into nothing', () => {
    expect(hargaKoin(0.00001234)).toBe('$0.00001234');
    expect(hargaKoin(0.0001481)).toBe('$0.0001481');
    expect(hargaKoin(0.012345)).toBe('$0.01235');
    expect(hargaKoin(1.2345)).toBe('$1.234');
    expect(hargaKoin(200.32)).toBe('$200.32');
    expect(hargaKoin(0)).toBe('—');
    expect(hargaKoin(null)).toBe('—');
  });
});

describe('the history on the page', () => {
  const banyak: HistoryTrade[] = paperHistory(
    Array.from({ length: 60 }, (_, i) => posisi({
      id: i + 1,
      symbol: `COIN${i + 1}`,
      strategyKey: i % 3 === 0 ? 'p6' : i % 3 === 1 ? 'momentum' : 'new_token',
      openedAt: new Date(Date.UTC(2026, 11, 11, 2, 0) - i * 3_600_000 - 35 * 60_000).toISOString(),
      closedAt: new Date(Date.UTC(2026, 11, 11, 2, 0) - i * 3_600_000).toISOString(),
      realizedPnlUsd: i % 2 ? -1.5 : 3.86,
    })),
    [cerita({ id: 1 })],
  );
  const html = renderToStaticMarkup(<TradeHistory trades={banyak} mode="paper" emptyText="none" />);

  it('says what it is, counts honestly, and renders twenty-five rows, not the whole book', () => {
    expect(html).toContain('Trade history · paper');
    expect(html).toContain('60 finished trades, newest first');
    expect(count(html, 'sb-hist-row')).toBe(25);
    expect(html).toContain('Showing 25 of 60');
    expect(html).toContain('Show 25 more · 35 older');
    expect(html).toContain('30</b> in profit (50%)');
  });

  it('filters by hunter with counts, and by result', () => {
    expect(html).toContain('All hunters');
    expect(html).toContain('New Token');
    expect(html).toContain('Momentum');
    expect(html).toContain('In profit');
    expect(html).toContain('In loss');
    expect(html).toContain('aria-pressed="true"');
  });

  it('one row carries the whole trade: link, hunter, in, out, held, reason, both PnLs', () => {
    expect(html).toContain(`https://dexscreener.com/solana/${MINT}`);
    expect(html).toContain('⚡ P6');
    expect(html).toContain('$20.00');
    expect(html).toContain('$0.0001234');
    expect(html).toContain('$0.0001481');
    expect(html).toContain('held <b>35 minutes</b>');
    expect(html).toContain('Finished because the trailing brake locked in the result.');
    expect(html).toContain('Fees $0.14 all in.');
    expect(html).toContain('+$3.86');
    expect(html).toContain('+19.3%');
    expect(html).toContain('-$1.50');
    expect(html).toContain('sb-down');
  });

  it('an empty book explains itself instead of showing a bare card', () => {
    const kosong = renderToStaticMarkup(<TradeHistory trades={[]} mode="live" emptyText="No live trade has finished yet." />);
    expect(kosong).toContain('No finished trades yet');
    expect(kosong).toContain('No live trade has finished yet.');
    expect(kosong).not.toContain('sb-hist-pill');
  });
});

describe('the live book is real SOL, from the live payload only', () => {
  it('SOL first, dollars beside it, lane from the row itself', () => {
    const tutup: LivePositionView = {
      id: 9, state: 'closed', sessionId: 's1', mint: MINT, pairAddress: null, pairUrl: null,
      symbol: 'REAL', imageUrl: null, strategy: 'momentum', lane: 'uji',
      openedAt: '2026-12-10T02:00:00.000Z', closedAt: '2026-12-10T05:00:00.000Z',
      entryUsd: 20.03, entrySol: 0.1, costBasisUsd: 0, qtyRemaining: 0, priceUsd: 0.0021,
      valueUsd: null, pnlUsd: -2.01, realizedPnlUsd: -2.01, takeProfitPct: 20, stopLossPct: 10,
      trailingPct: 10, exitReason: 'stop_loss', notes: null, entryPriceUsd: 0.00233,
    };
    const html = renderToStaticMarkup(<TradeHistory trades={liveHistory([tutup])} mode="live" emptyText="none" />);
    expect(html).toContain('Trade history · real money only');
    expect(html).toContain('<b>0.100 SOL</b> ($20.03)');
    expect(html).toContain('Trial');
    expect(html).toContain('held <b>3 hours</b>');
    expect(html).toContain('the loss brake did its job');
    expect(html).toContain('-$2.01');
    expect(html).not.toContain('pretend');
  });
});
