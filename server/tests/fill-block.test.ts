import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/client.js';
import { getSettings, seed, setSetting } from '../src/db/seed.js';
import { sahabatBrain, sahabatHome } from '../src/api/sahabat.js';
import { statusPayload } from '../src/api/repo.js';
import { executePaperBuy } from '../src/execution/paper.js';
import { fillBlockPhrase, recordFillBlock } from '../src/execution/fill-block.js';
import { Logger } from '../src/lib/logger.js';
import { liveStatePayload } from '../src/trading/live-session.js';
import { MINT, PAIR, fakeQuoteClient, makeDb, settingsOf } from './helpers.js';

/**
 * The last-step refusal, exactly. Born from a real row: a P6 candidate
 * cleared every gate, the fill refused it for 8.37% price impact against a
 * 3% limit, and the Brain listed possibilities instead of saying so.
 */

const streamItem = (db: Db, id: number) => sahabatBrain(db).stream.find((t) => t.id === `d-${id}`)!;

function approved(db: Db, id: number, symbol: string, mint = MINT): void {
  db.prepare(
    `UPDATE ai_decisions SET symbol = ?, token_mint = ?, action = 'BUY', status = 'approved',
       created_at = ?, signals_json = ? WHERE id = ?`,
  ).run(symbol, mint, new Date().toISOString(), JSON.stringify({ story: `${symbol} caught by P6: a clean closed 5m bar, RugCheck clean.` }), id);
}

describe('fill block — the exact reason reaches the Brain', () => {
  it('price impact: the paper executor stamps 8.37% against the 3% limit on the decision', async () => {
    const db = makeDb();
    approved(db, 7, 'PUNCH');
    const res = await executePaperBuy(
      { db, settings: settingsOf(db), quote: fakeQuoteClient('75000000000', 8.37) },
      { tokenMint: MINT, pairAddress: PAIR, symbol: 'PUNCH', strategyKey: 'momentum', decisionId: 7, desiredUsd: 75, expectedPrice: 0.001, liquidityUsd: 100_000 },
    );
    expect(res.reason).toBe('PRICE_IMPACT_LIMIT');
    const item = streamItem(db, 7);
    expect(item.verdict).toBe('through');
    expect(item.fillBlock).toMatchObject({ code: 'PRICE_IMPACT_LIMIT', mode: 'paper', detail: { impactPct: 8.37, limit: 3 } });
    expect(item.reason).toBe(
      'PUNCH caught by P6: a clean closed 5m bar, RugCheck clean — it cleared every gate, but the fill was refused because price impact was 8.37%, above the 3% limit for a $7.50 buy.',
    );
    expect(item.reason).not.toContain('can still say no');
  });

  it('slots full and duplicate: capital refusals keep the figures they were judged on', async () => {
    const db = makeDb({ max_open_positions: 1 });
    const buy = (decisionId: number, mint: string) =>
      executePaperBuy(
        { db, settings: settingsOf(db), quote: null },
        { tokenMint: mint, pairAddress: PAIR, symbol: 'X', strategyKey: 'momentum', decisionId, desiredUsd: 75, expectedPrice: 0.001, liquidityUsd: 100_000, skipQuote: true },
      );
    expect((await buy(1, MINT)).ok).toBe(true);

    approved(db, 2, 'LATE', 'mint-late');
    expect((await buy(2, 'mint-late')).reason).toBe('POSITION_SLOTS');
    expect(streamItem(db, 2).reason).toContain('every position slot was full (1/1 open positions)');
    expect(streamItem(db, 2).fillBlock?.code).toBe('POSITION_SLOTS');

    approved(db, 3, 'AGAIN');
    expect((await buy(3, MINT)).reason).toBe('DUPLICATE_POSITION');
    expect(streamItem(db, 3).reason).toContain('we already held this coin, so no second position was opened');
  });

  it('cash, guard, budget, stale price and a dead quote each say their own numbers', () => {
    const phrase = (code: string, detail: Record<string, unknown>, mode: 'paper' | 'live' = 'paper') =>
      fillBlockPhrase({ code, at: '', mode, detail });
    expect(phrase('BELOW_MIN_TRADE', { cash: 3.2, minTradeUsd: 5 })).toBe(
      'only $3.20 of cash was free, below the $5.00 minimum trade once fees were counted',
    );
    expect(phrase('STRATEGY_SLOTS', { strategyKey: 'p6', maxPositions: 5, openPositions: 5 })).toBe(
      'all 5 p6 slots were already full (5/5 open)',
    );
    expect(phrase('TECHNICAL_GUARD', { breakers: [{ key: 'market_data', reason: 'DexScreener down' }] })).toBe(
      'a technical guard was holding back new buys (market_data — DexScreener down)',
    );
    expect(phrase('STRATEGY_BUDGET', { budget: { budgetUsd: 50, remainingUsd: 1.25 } })).toContain('$1.25 left of $50.00');
    expect(phrase('SLIPPAGE_LIMIT', { requiredBps: 260, maxSlippageBps: 100, impactPct: 2.5 })).toBe(
      'the fill was refused because it needed 260 bps of slippage, above the 100 bps cap (price impact 2.5%)',
    );
    expect(phrase('STALE_SOL_PRICE', { message: 'no fresh Jupiter SOL price to size real money on' }, 'live'))
      .toContain('no fresh Jupiter SOL price');
    expect(phrase('NO_ROUTE', { message: 'Jupiter returned no quote' }, 'live')).toBe(
      'the live fill was refused (NO_ROUTE: Jupiter returned no quote)',
    );
    expect(phrase('SESSION_BUDGET', { message: 'the session budget is committed: 0.9000 SOL open + 0.2000 SOL asked, budget 1.0000 SOL' }, 'live'))
      .toContain('0.9000 SOL open');
  });

  it('a pre-016 row still reads its exact refusal off the blocked orders row', () => {
    const db = makeDb();
    approved(db, 9, 'PUNCH');
    const at = new Date().toISOString();
    db.prepare(
      `INSERT INTO orders (idempotency_key, created_at, updated_at, token_mint, pair_address, side, mode, status, error, raw_json)
       VALUES (?, ?, ?, ?, ?, 'buy', 'paper', 'blocked', 'PRICE_IMPACT_LIMIT:8.37%', ?)`,
    ).run(`paper:buy:ps_old:p6:${MINT}:9:blocked:${at}:abc123`, at, at, MINT, PAIR, JSON.stringify({ impactPct: 8.37, limit: 3, quote: {} }));
    // A neighbouring decision id must never borrow this refusal.
    approved(db, 19, 'OTHER');
    expect(streamItem(db, 9).reason).toContain('price impact was 8.37%, above the 3% limit');
    expect(streamItem(db, 19).reason).toContain('the exact reason was not recorded at the time');
    expect(streamItem(db, 19).fillBlock).toBeNull();
  });

  it('an old row with nothing recorded admits it instead of guessing', () => {
    const db = makeDb();
    approved(db, 4, 'GHOST');
    const item = streamItem(db, 4);
    expect(item.reason).toContain('no position was opened and the exact reason was not recorded at the time');
    expect(item.reason).not.toContain('cash, slots');
  });

  it('a recorded live refusal survives verbatim, and a fill clears the block', async () => {
    const db = makeDb();
    approved(db, 5, 'LIVEY');
    recordFillBlock(db, 5, { code: 'WALLET_LOCKED', mode: 'live', detail: { message: 'the wallet is locked; start live again with the wallet password' } });
    expect(streamItem(db, 5).reason).toContain('the wallet is locked');
    const res = await executePaperBuy(
      { db, settings: settingsOf(db), quote: null },
      { tokenMint: MINT, pairAddress: PAIR, symbol: 'LIVEY', strategyKey: 'momentum', decisionId: 5, desiredUsd: 75, expectedPrice: 0.001, liquidityUsd: 100_000, skipQuote: true },
    );
    expect(res.ok).toBe(true);
    expect(db.prepare('SELECT fill_block_json FROM ai_decisions WHERE id = 5').get()).toEqual({ fill_block_json: null });
  });
});

describe('fresh install, rpcConfigured, version, priced note, high water', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; vi.useRealTimers(); });

  it('a brand-new database scans every 300s; an existing choice is never overwritten', () => {
    const db = openDb({ path: ':memory:' });
    expect(getSettings(db).scan_interval_seconds).toBe(300);
    setSetting(db, 'scan_interval_seconds', 3600);
    seed(db); // what every restart does
    expect(getSettings(db).scan_interval_seconds).toBe(3600);
  });

  it('rpcConfigured is true only for an own RPC, and the URL never ships', () => {
    const db = makeDb();
    delete process.env.SOLANA_RPC_URL;
    delete process.env.SOALAN_RPC_URL;
    expect(sahabatHome(db).rpcConfigured).toBe(false);
    expect(sahabatBrain(db).rpcConfigured).toBe(false);

    process.env.SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';
    expect(sahabatHome(db).rpcConfigured).toBe(false);

    process.env.SOLANA_RPC_URL = 'not a url';
    expect(sahabatHome(db).rpcConfigured).toBe(false);

    process.env.SOLANA_RPC_URL = 'https://solana-mainnet.example.com/v2/SECRET-KEY-123';
    const home = sahabatHome(db);
    const brain = sahabatBrain(db);
    expect(home.rpcConfigured).toBe(true);
    expect(brain.rpcConfigured).toBe(true);
    expect(JSON.stringify([home, brain])).not.toContain('SECRET-KEY-123');
    expect(JSON.stringify([home, brain])).not.toContain('example.com');
  });

  it('status reports 2.0.0 and the PAPER|LIVE switch, not four gates', () => {
    const status = statusPayload(makeDb());
    expect(status.version).toBe('2.0.0');
    expect(status.notes.join(' ')).toContain('PAPER|LIVE');
    expect(status.notes.join(' ')).toContain('wallet password');
    expect(status.notes.join(' ')).not.toContain('four gates');
  });

  it('the scan rhythm explains the unpriced rest, and positions carry their peak', () => {
    const db = makeDb();
    db.prepare(`INSERT INTO job_state (key, value_json, updated_at) VALUES ('scanner', ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`).run(
      JSON.stringify({ lastScanAt: new Date().toISOString(), status: 'ok', discovered: 40, priced: 17, unpriced: { noPair: 19, unusable: 4 }, scored: 17, decisions: { buy: 0, wait: 5, reject: 12 } }),
      new Date().toISOString(),
    );
    const brain = sahabatBrain(db);
    expect(brain.scan.unpriced).toEqual({ noPair: 19, unusable: 4 });
    expect(brain.scan.pricedNote).toBe(
      '23 discovered coins had no fresh price to judge: 19 came back with no Solana pair at all, 4 had a pair without a usable price or liquidity.',
    );

    db.prepare(
      `INSERT INTO positions (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at,
         entry_price, entry_amount_usd, token_amount, qty_remaining, cost_basis_usd,
         take_profit_pct, stop_loss_pct, trailing_stop_pct, last_price, high_water_price)
       VALUES (?, ?, 'PEAK', 'momentum', 'paper', 'open', ?, 0.01, 20, 2000, 2000, 20, 20, 10, 8, 0.012, 0.0155)`,
    ).run(MINT, PAIR, new Date().toISOString());
    expect(sahabatHome(db).positions[0]?.highWaterPrice).toBe(0.0155);
    expect(sahabatHome(db).positions[0]?.entryPrice).toBe(0.01);
    // The live view carries the same peak, from the same column.
    db.prepare(
      `INSERT INTO positions (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at,
         entry_price, entry_amount_usd, token_amount, qty_remaining, cost_basis_usd,
         take_profit_pct, stop_loss_pct, trailing_stop_pct, last_price, high_water_price)
       VALUES ('mint-live-peak', ?, 'LPEAK', 'momentum', 'live', 'open', ?, 0.02, 20, 1000, 1000, 20, 20, 10, 8, 0.024, 0.027)`,
    ).run(PAIR, new Date().toISOString());
    expect(liveStatePayload(db).openPositions[0]?.highWaterPrice).toBe(0.027);
  });

  it('seventeen GeckoTerminal warnings become one line and a counted summary', () => {
    vi.useFakeTimers();
    const db = openDb({ path: ':memory:' });
    const logger = new Logger(db);
    for (let i = 0; i < 17; i += 1) {
      logger.warn(i % 2 ? 'p6' : 'chart', i % 2 ? 'Candle fetch failed; candidate skipped this tick' : 'OHLCV fetch failed; falling back to stored candles',
        { mint: `mint-${i}`, error: i % 3 ? 'Error: GeckoTerminal rate limited for 5m OHLCV (backing off)' : 'RateLimitedError: GeckoTerminal cooling down for 42s' });
    }
    logger.warn('scanner', 'Something else entirely', { error: 'boom' });
    const rows = () => db.prepare(`SELECT scope, message FROM system_logs ORDER BY id`).all() as { scope: string; message: string }[];
    expect(rows()).toHaveLength(2); // the first Gecko line in full, plus the unrelated warning
    vi.advanceTimersByTime(60_000);
    expect(rows()).toHaveLength(3);
    expect(rows()[2]?.message).toContain('16 more warnings folded into the last 60s window');
    // A later storm is news again, not silence forever.
    logger.warn('chart', 'OHLCV fetch failed; falling back to stored candles', { error: 'GeckoTerminal rate limit reached' });
    expect(rows()).toHaveLength(4);
  });
});
