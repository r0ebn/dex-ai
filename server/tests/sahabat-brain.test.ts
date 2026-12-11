import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { openDb, type Db } from '../src/db/client.js';
import { logoUrl, sahabatBrain, sahabatCatatan, sahabatHome } from '../src/api/sahabat.js';
import { createApp } from '../src/app.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { authedApp, configure, quietLogger } from './helpers.js';

/** 13:00 in the explicitly configured Asia/Makassar test zone; today began at 16:00Z yesterday. */
const previousTimeZone = process.env.DEX_AI_TIME_ZONE;
beforeAll(() => { process.env.DEX_AI_TIME_ZONE = 'Asia/Makassar'; });
afterAll(() => {
  if (previousTimeZone === undefined) delete process.env.DEX_AI_TIME_ZONE;
  else process.env.DEX_AI_TIME_ZONE = previousTimeZone;
});
const NOW = new Date('2026-12-11T05:00:00.000Z');
const at = (hhmm: string) => `2026-12-11T${hhmm}:00.000Z`;

function decision(db: Db, row: Record<string, unknown>): number {
  const cols = {
    created_at: at('04:00'), token_mint: 'mint-x', pair_address: 'pair-x', symbol: 'X',
    action: 'WAIT', status: 'noted', token_score: null, strategy_key: null, lane: null,
    signals_json: null, market_json: null, reasoning: 'Waiting.', model_version: 'test', ...row,
  };
  const keys = Object.keys(cols);
  const res = db
    .prepare(`INSERT INTO ai_decisions (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map((k) => (cols as Record<string, unknown>)[k] as string));
  return Number(res.lastInsertRowid);
}

const market = (pattern: string, checks: unknown[] = [], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    liquidityUsd: 120_000, chgH1: 6.5, checks,
    behaviour: { pattern, pressureScore: 71, buyRatios: { h1: 0.62 }, wash: { suspected: false, flags: [] } },
    ...extra,
  });

function position(db: Db, mint: string, strategy: string, lane: string, decisionId: number): void {
  db.prepare(
    `INSERT INTO positions (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at,
       entry_price, entry_amount_usd, token_amount, qty_remaining, cost_basis_usd,
       take_profit_pct, stop_loss_pct, trailing_stop_pct, decision_id, lane)
     VALUES (?, 'pair-x', 'X', ?, 'paper', 'open', ?, 0.01, 20, 2000, 2000, 20, 20, 10, 10, ?, ?)`,
  ).run(mint, strategy, at('04:30'), decisionId, lane);
}

function seeded(): Db {
  const db = openDb({ path: ':memory:' });
  configure(db, { paper_trading_state: 'stopped' });

  // Turned away at the first stack, distribution pattern, nobody's coin.
  decision(db, {
    created_at: at('01:00'), token_mint: 'mint-thin', symbol: 'THIN', action: 'REJECT', status: 'blocked',
    token_score: 44,
    market_json: market('DISTRIBUSI', [
      { step: '3. Liquidity', passed: false, detail: '$9,000 vs $25,000 minimum' },
      { step: '5. Strategy', passed: false, detail: 'no strategy matched the market conditions' },
      { step: '6. Expected net edge', passed: false, detail: 'no positive momentum signal' },
    ]),
    reasoning: 'Rejected: 3. Liquidity — $9,000 vs $25,000 minimum | 5. Strategy — no strategy matched.',
  });
  // Still watching: sane behaviour, the move does not cover the costs yet.
  decision(db, {
    created_at: at('02:00'), token_mint: 'mint-soon', symbol: 'SOON', token_score: 66, strategy_key: 'momentum',
    market_json: market('AKUMULASI', [{ step: '6. Expected net edge', passed: false, detail: 'gross ~1% − costs 2%' }]),
  });
  // Reached the 2.0 gates with an Elite score, stopped by the guard.
  decision(db, {
    created_at: at('03:00'), token_mint: 'mint-rug', symbol: 'RUGY', status: 'blocked',
    token_score: 75, strategy_key: 'momentum',
    market_json: market('BREAKOUT'),
    signals_json: JSON.stringify({ pattern: 'BREAKOUT', pressureScore: 80, wash: { suspected: false }, refusal: 'rugcheck', rugcheck: { state: 'dirty' } }),
    reasoning: 'Gate 2.0 rejected it: the RugCheck/on-chain guard rejected this token',
  });
  // Elite, bought.
  const elite = decision(db, {
    created_at: at('04:00'), token_mint: 'mint-elite', symbol: 'ELITE', action: 'BUY', status: 'approved',
    token_score: 81, strategy_key: 'new_token', lane: 'istimewa', market_json: market('BREAKOUT'),
    signals_json: JSON.stringify({
      pattern: 'BREAKOUT', pressureScore: 84, wash: { suspected: false }, rugcheck: { state: 'clean' },
      solanaTracker: { state: 'clean' }, narrative: { mentions: 12 },
      story: 'ELITE caught by the Elite lane: score 81, breakout pattern, buy pressure 84, guard clean.',
    }),
    reasoning: 'ELITE passes every gate.',
  });
  position(db, 'mint-elite', 'new_token', 'istimewa', elite);
  // Trial, through every gate, but no position came of it.
  decision(db, {
    created_at: at('04:10'), token_mint: 'mint-trial', symbol: 'TRIAL', action: 'BUY', status: 'approved',
    token_score: 70, strategy_key: 'momentum', lane: 'uji', market_json: market('AKUMULASI'),
    signals_json: JSON.stringify({
      pattern: 'AKUMULASI', wash: { suspected: false }, rugcheck: { state: 'clean' },
      story: 'TRIAL caught by the Trial lane: score 70, accumulation pattern, buy pressure 70, guard clean.',
    }),
    reasoning: 'TRIAL passes every gate.',
  });
  // P6, bought, no score by design.
  const p6 = decision(db, {
    created_at: at('04:20'), token_mint: 'mint-spike', symbol: 'SPIKE', action: 'BUY', status: 'approved',
    strategy_key: 'p6', lane: 'p6',
    signals_json: JSON.stringify({ pattern: 'BREAKOUT', wash: { suspected: false }, rugcheck: { state: 'clean' }, story: 'SPIKE caught by P6: 5m bar closed with $9,000 volume, 7% momentum.', score: null }),
    reasoning: 'SPIKE caught by P6.',
  });
  position(db, 'mint-spike', 'p6', 'p6', p6);
  // Two days ago with a huge score: outside today and outside the watchlist day.
  decision(db, {
    created_at: '2026-12-09T04:00:00.000Z', token_mint: 'mint-old', symbol: 'OLD', action: 'REJECT',
    status: 'blocked', token_score: 90, market_json: market('BREAKOUT'),
  });

  const shadow = db.prepare(
    `INSERT INTO shadow_candidates (created_at, token_mint, symbol, strategy_key, reason, price_usd, score, signals_json, outcome_pct)
     VALUES (?, ?, ?, ?, ?, 0.01, ?, ?, ?)`,
  );
  // P6 refusal after behaviour (entry window) and one vetoed by behaviour.
  shadow.run(at('04:40'), 'mint-late', 'LATE', 'p6', 'p6_jendela', null,
    JSON.stringify({ pattern: 'BREAKOUT', reason: 'the bar closed 400 seconds ago; the entry window is 150 seconds' }), null);
  shadow.run(at('04:45'), 'mint-dump', 'DUMP', 'p6', 'p6_veto_pola', null,
    JSON.stringify({ pattern: 'DISTRIBUSI', reason: 'the Distribution pattern vetoes P6' }), null);
  shadow.run(at('03:30'), 'mint-rug', 'RUGY', 'momentum', 'rugcheck', 75, null, -30);

  // Logos the scanner already stored: a real https icon, an old http one
  // (the page CSP would refuse it), and coins with no row at all.
  const token = db.prepare(
    `INSERT INTO tokens (mint, symbol, image_url, first_seen_at, last_seen_at, source) VALUES (?, ?, ?, ?, ?, 'test')`,
  );
  token.run('mint-elite', 'ELITE', 'https://cdn.dexscreener.com/elite.png', at('01:00'), at('04:00'));
  token.run('mint-rug', 'RUGY', 'https://cdn.dexscreener.com/rugy.png', at('01:00'), at('03:00'));
  token.run('mint-late', 'LATE', 'https://cdn.dexscreener.com/late.png', at('01:00'), at('04:40'));
  token.run('mint-trial', 'TRIAL', 'http://old.example/trial.png', at('01:00'), at('04:10'));
  token.run('mint-done', 'DONE', 'https://cdn.dexscreener.com/done.png', at('01:00'), at('02:00'));

  db.prepare(`INSERT INTO job_state (key, value_json, updated_at) VALUES ('scanner', ?, ?), ('scheduler', ?, ?), ('season', ?, ?)`)
    .run(
      JSON.stringify({ lastScanAt: at('04:20'), status: 'ok', discovered: 40, priced: 31, scored: 12, decisions: { buy: 2, wait: 6, reject: 4 } }), at('04:20'),
      JSON.stringify({ nextScanAt: at('05:20') }), at('04:20'),
      JSON.stringify({ solChangeH24: -6.2, checkedAt: at('04:15') }), at('04:15'),
    );
  return db;
}

describe('Brain (baca-saja)', () => {
  it('corong hari ini jujur: dilihat, perilaku, penjaga, dibeli, per pemburu', () => {
    const brain = sahabatBrain(seeded(), NOW);
    expect(brain.funnel).toMatchObject({ looked: 8, behaviour: 6, guards: 3, bought: 2, unattributed: 1 });
    expect(brain.funnel.hunters.map((h) => [h.key, h.looked, h.behaviour, h.guards, h.bought])).toEqual([
      ['new_token', 1, 1, 1, 1],
      ['momentum', 3, 3, 1, 0],
      ['p6', 3, 2, 1, 1],
    ]);
    expect(brain.funnel.note).toContain('not distinct coins');
    expect(brain.thresholds).toEqual({ elite: 72, trialFloor: 68 });
    expect(brain.season).toMatchObject({ label: 'Caution', caution: true, solChangeH24: -6.2 });
    expect(brain.scan).toMatchObject({ discovered: 40, scored: 12, decisions: { buy: 2, wait: 6, reject: 4 } });
    expect(brain.scan.lastP6At).toBe(at('04:45'));
    expect(brain.shadow).toMatchObject({ tracked: 3, today: 3, wouldHaveLost: 1 });
  });

  it('aliran keputusan: vonis, jalur, pola, dan satu kalimat Inggris', () => {
    const brain = sahabatBrain(seeded(), NOW);
    const by = (symbol: string) => brain.stream.find((t) => t.symbol === symbol)!;
    expect(brain.stream[0]!.symbol).toBe('DUMP'); // newest first, P6 refusal folded in
    expect(by('THIN')).toMatchObject({ verdict: 'turned_away', pattern: 'DISTRIBUSI', strategyName: null });
    expect(by('THIN').reason).toBe('Turned away because liquidity was too thin ($9,000 vs $25,000 minimum) and no hunter claimed the setup, among other things.');
    expect(by('SOON')).toMatchObject({ verdict: 'watching', score: 66 });
    expect(by('SOON').reason).toContain('did not cover fees and slippage');
    expect(by('RUGY')).toMatchObject({ verdict: 'turned_away', lane: null, guards: { rugcheck: 'dirty' } });
    expect(by('RUGY').reason).toBe('The RugCheck/on-chain guard rejected this token.');
    expect(by('ELITE')).toMatchObject({ verdict: 'bought', laneLabel: 'Elite', guards: { rugcheck: 'clean', solanaTracker: 'clean', narrativeMentions: 12 } });
    expect(by('ELITE').reason).toContain('caught by the Elite lane');
    expect(by('TRIAL')).toMatchObject({ verdict: 'through', laneLabel: 'Trial' });
    // This fixture recorded no fill refusal, so the Brain admits exactly that.
    expect(by('TRIAL').reason).toContain('the exact reason was not recorded at the time');
    expect(by('SPIKE')).toMatchObject({ verdict: 'bought', laneLabel: 'P6', score: null });
    expect(by('LATE')).toMatchObject({ verdict: 'turned_away', strategy: 'p6' });
    expect(by('LATE').reason).toContain('entry window is 150 seconds');
    for (const t of brain.stream) expect(t.reason.length).toBeLessThanOrEqual(281);
  });

  it('kandidat teratas: skor tertinggi hari terakhir, yang dipegang tidak antre', () => {
    const brain = sahabatBrain(seeded(), NOW);
    expect(brain.watchlist.map((t) => t.symbol)).toEqual(['RUGY', 'TRIAL', 'SOON', 'THIN']);
  });

  it('mesin kosong tetap ramah, bukan rusak', () => {
    const db = openDb({ path: ':memory:' });
    configure(db, { paper_trading_state: 'stopped' });
    const brain = sahabatBrain(db, NOW);
    expect(brain.funnel).toMatchObject({ looked: 0, behaviour: 0, guards: 0, bought: 0 });
    expect(brain.stream).toEqual([]);
    expect(brain.watchlist).toEqual([]);
    expect(brain.hunters).toHaveLength(3);
  });

  it('logo koin ikut di semua payload, dari tokens.image_url saja', () => {
    const db = seeded();
    // One finished story for the journal, with a stored logo.
    db.prepare(
      `INSERT INTO positions (token_mint, pair_address, symbol, strategy_key, mode, state, opened_at, closed_at,
         entry_price, entry_amount_usd, token_amount, qty_remaining, cost_basis_usd,
         take_profit_pct, stop_loss_pct, trailing_stop_pct, realized_pnl_usd, exit_reason, lane)
       VALUES ('mint-done', 'pair-x', 'DONE', 'p6', 'paper', 'closed', ?, ?, 0.01, 20, 2000, 0, 20,
         20, 10, 10, 3.5, 'take_profit', 'p6')`,
    ).run(at('01:30'), at('02:00'));

    const brain = sahabatBrain(db, NOW);
    const by = (symbol: string) => brain.stream.find((t) => t.symbol === symbol)!;
    expect(by('ELITE').imageUrl).toBe('https://cdn.dexscreener.com/elite.png');
    expect(by('LATE').imageUrl).toBe('https://cdn.dexscreener.com/late.png'); // P6 refusal too
    expect(by('TRIAL').imageUrl).toBeNull(); // http would be blocked by the CSP
    expect(by('SPIKE').imageUrl).toBeNull(); // no tokens row: the badge takes over
    expect(brain.watchlist.find((t) => t.symbol === 'RUGY')!.imageUrl).toBe('https://cdn.dexscreener.com/rugy.png');

    const home = sahabatHome(db, NOW);
    const held = (mint: string) => home.positions.find((x) => x.mint === mint)!;
    expect(held('mint-elite')).toMatchObject({ imageUrl: 'https://cdn.dexscreener.com/elite.png', holdLimitMinutes: 720 });
    expect(held('mint-spike')).toMatchObject({ imageUrl: null, holdLimitMinutes: 60 });

    const closed = sahabatCatatan(db, NOW).closed.find((c) => c.symbol === 'DONE')!;
    expect(closed).toMatchObject({
      mint: 'mint-done', imageUrl: 'https://cdn.dexscreener.com/done.png', lane: 'p6', laneLabel: 'P6',
    });

    expect(logoUrl(' https://cdn.example/a.png ')).toBe('https://cdn.example/a.png');
    for (const junk of [null, undefined, '', 'http://x.example/a.png', 'data:image/png;base64,xx', 'javascript:alert(1)', 'abc123', 'https://x.example/a b.png']) {
      expect(logoUrl(junk)).toBeNull();
    }
  });

  it('endpoint di balik auth owner yang sama, dan tidak menulis apa pun', async () => {
    const db = seeded();
    const before = db.prepare(`SELECT (SELECT COUNT(*) FROM ai_decisions) AS d, (SELECT COUNT(*) FROM positions) AS p, (SELECT COUNT(*) FROM shadow_candidates) AS s`).get();
    const market = { stats: () => ({ cachedEntries: 0, rateLimitAvailable: 100 }) } as unknown as DexScreenerClient;
    const locked = createApp({ db, market, logger: quietLogger, chart: null, ownerAuth: true });
    await request(locked).get('/api/sahabat/brain').expect(401);
    const app = authedApp({ db, market, logger: quietLogger, chart: null });
    const res = await request(app).get('/api/sahabat/brain').expect(200);
    expect(res.body.funnel.hunters).toHaveLength(3);
    expect(Array.isArray(res.body.stream)).toBe(true);
    expect(db.prepare(`SELECT (SELECT COUNT(*) FROM ai_decisions) AS d, (SELECT COUNT(*) FROM positions) AS p, (SELECT COUNT(*) FROM shadow_candidates) AS s`).get()).toEqual(before);
  });
});
