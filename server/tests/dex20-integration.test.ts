import { describe, expect, it } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { startPaperSession, paperStatePayload, stopPaperTrading } from '../src/trading/paper-session.js';
import { executePaperBuy } from '../src/execution/paper.js';
import { runScan } from '../src/scanner/scanner.js';
import { runP6Tick, p6StreakPause } from '../src/strategies/p6.js';
import { recordShadow, replayDecisions, shadowSummary, updateShadowOutcomes } from '../src/scanner/shadow.js';
import { sahabatCatatan, sahabatHome } from '../src/api/sahabat.js';
import { activeSessionId } from '../src/trading/paper-session.js';
import type { DexScreenerClient } from '../src/market-data/dexscreener.js';
import { authedApp, makeDb, ownerCredentials, quietLogger, settingsOf } from './helpers.js';

const MINT_A = 'A'.repeat(32).replace(/A/g, '2');
const MINT_B = '3'.repeat(32);
const cleanRug = {
  state: 'clean' as const, source: 'rugcheck' as const, scoreNormalised: 3, band: 'good' as const,
  lpLockedPct: 100, top10NonProgramPct: 12, risks: [], reasons: [], checkedAt: new Date().toISOString(),
};
const guards = {
  rugcheck: { check: async () => cleanRug },
  tracker: { configured: false, check: async () => ({ state: 'unavailable' as const, riskScore: null, rugged: null, risks: [], bundlerPct: null, sniperPct: null, holders: null, top10Pct: null, reasons: ['key kosong'], checkedAt: new Date().toISOString() }) },
  narrative: { configured: false, look: async () => ({ state: 'unavailable' as const, query: null, mentions: null, uniqueAuthors: null, totalViews: null, bigAccounts: null, stagedFlag: false, reasons: ['key kosong'], checkedAt: new Date().toISOString() }) },
};
const verified = async () => ({ mintAuthority: null, freezeAuthority: null, top10HolderPct: 20, top1HolderPct: 5, verified: true });

function marketWith(pair: Record<string, unknown>, mint: string): DexScreenerClient {
  return {
    async latestTokenProfiles() { return [{ chainId: 'solana', tokenAddress: mint }]; },
    async latestBoosts() { return []; },
    async pairsForMints(mints: string[]) { return mints.includes(mint) ? [pair] : []; },
    async search() { return []; },
    stats() { return { cachedEntries: 0, rateLimitAvailable: 100 }; },
  } as unknown as DexScreenerClient;
}

const strongPair = (mint: string, over: Record<string, unknown> = {}) => ({
  chainId: 'solana', dexId: 'raydium', pairAddress: `pair-${mint.slice(0, 4)}`,
  baseToken: { address: mint, name: 'Kuat', symbol: 'KUAT' },
  quoteToken: { address: 'USDC', name: 'USD Coin', symbol: 'USDC' },
  priceUsd: '0.01',
  volume: { m5: 10_000, h1: 80_000, h6: 250_000, h24: 480_000 },
  priceChange: { m5: 4, h1: 20, h6: 35, h24: 40 },
  txns: { m5: { buys: 60, sells: 30 }, h1: { buys: 300, sells: 150 }, h6: { buys: 900, sells: 600 }, h24: { buys: 2000, sells: 1500 } },
  liquidity: { usd: 500_000 },
  boosts: { active: 100 },
  pairCreatedAt: Date.now() - 2 * 86_400_000,
  ...over,
});

describe('tiket start 2.0', () => {
  it('menyimpan setelan efektif per strategi, bawaan seragam termasuk P6', () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    startPaperSession(db, {
      startingEquityUsd: 300,
      strategyKeys: ['new_token', 'momentum', 'p6'],
      strategySettings: { p6: { sizeUsd: 15 }, momentum: { takeProfitPct: 0, trailingPct: 18 } },
    });
    const config = paperStatePayload(db).strategies.config!;
    expect(config.find((c) => c.key === 'new_token')?.settings).toEqual({
      takeProfitPct: 20, stopLossPct: 10, trailingPct: 10, maxPositions: 5, sizeUsd: 20,
    });
    expect(config.find((c) => c.key === 'p6')?.settings?.sizeUsd).toBe(15);
    expect(config.find((c) => c.key === 'momentum')?.settings).toMatchObject({ takeProfitPct: 0, trailingPct: 18, stopLossPct: 10 });
  });

  it('menolak setelan di luar rentang tanpa menulis apa pun', () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    expect(() => startPaperSession(db, { strategyKeys: ['momentum'], strategySettings: { momentum: { stopLossPct: 95 } } })).toThrow(/stopLossPct/);
    // Setelan pemburu yang tidak dicentang diabaikan, bukan kesalahan formulir.
    expect(paperStatePayload(db).status).toBe('stopped');
  });

  it('tanpa tiket, perilaku lama utuh (tanpa settings di snapshot)', () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    startPaperSession(db, { startingEquityUsd: 100, strategyKeys: ['momentum'] });
    expect(paperStatePayload(db).strategies.config).toEqual([{ key: 'momentum', name: 'Momentum Trading', version: 1 }]);
  });

  it('slot per strategi dan TP/SL tiket berlaku di eksekutor, satu dompet', async () => {
    const db = makeDb({ paper_trading_state: 'stopped', reserve_capital_usd: 25, max_open_positions: 4 });
    startPaperSession(db, {
      startingEquityUsd: 300, strategyKeys: ['momentum', 'p6'],
      strategySettings: { momentum: { maxPositions: 1, takeProfitPct: 30, stopLossPct: 8, trailingPct: 12 } },
    });
    const buy = (mint: string, key: string, id: number) => executePaperBuy(
      { db, settings: settingsOf(db), quote: null },
      { tokenMint: mint, pairAddress: `p-${id}`, symbol: 'X', strategyKey: key, decisionId: id, desiredUsd: 20, expectedPrice: 0.01, liquidityUsd: 500_000, skipQuote: true, lane: key === 'p6' ? 'p6' : 'istimewa', signals: { story: 'uji' } },
    );
    const first = await buy(MINT_A, 'momentum', 1);
    expect(first.ok).toBe(true);
    expect(first.sizeUsd).toBe(20); // cadangan global lama tidak memotong tiket
    const pos = db.prepare(`SELECT take_profit_pct, stop_loss_pct, trailing_stop_pct, lane FROM positions WHERE id = ?`).get(first.positionId) as Record<string, unknown>;
    expect(pos).toMatchObject({ take_profit_pct: 30, stop_loss_pct: 8, trailing_stop_pct: 12, lane: 'istimewa' });
    expect((await buy(MINT_B, 'momentum', 2)).reason).toBe('STRATEGY_SLOTS');
    expect((await buy(MINT_B, 'p6', 3)).ok).toBe(true); // dompet sama, slot sendiri
  });
});

describe('scanner berjalur', () => {
  it('kandidat kuat masuk Istimewa dengan cap sinyal, data perilaku tersimpan', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    startPaperSession(db, { startingEquityUsd: 300, strategyKeys: ['momentum'], strategySettings: {} });
    const result = await runScan({
      db, market: marketWith(strongPair(MINT_A), MINT_A), logger: quietLogger,
      securityProvider: verified, smartMoney: async () => ({ score: 70, wallets: 3, detail: 'uji' }),
      intel: null, prices: null, quote: null, guards,
      season: { label: 'Normal', solChangeH24: 1, caution: false, checkedAt: new Date().toISOString() },
    });
    expect(result.executed).toBe(1);
    const pos = db.prepare(`SELECT lane, signals_json, entry_amount_usd, take_profit_pct FROM positions`).get() as
      { lane: string; signals_json: string; entry_amount_usd: number; take_profit_pct: number };
    expect(pos.lane).toBe('istimewa');
    expect(pos.entry_amount_usd).toBe(20);
    const signals = JSON.parse(pos.signals_json) as Record<string, unknown>;
    expect(signals.pattern).toBe('BREAKOUT');
    expect(signals.story).toContain('Elite lane');
    expect((signals.rugcheck as { state: string }).state).toBe('clean');
    const snap = db.prepare(`SELECT buys_h6, sells_h6, boost_active, pair_age_minutes FROM market_snapshots ORDER BY id DESC LIMIT 1`).get() as Record<string, number>;
    expect(snap.buys_h6).toBe(900);
    expect(snap.boost_active).toBe(100);
    expect(snap.pair_age_minutes).toBeGreaterThan(2800);
    const decision = db.prepare(`SELECT lane FROM ai_decisions WHERE action = 'BUY' ORDER BY id DESC LIMIT 1`).get() as { lane: string };
    expect(decision.lane).toBe('istimewa');
  });

  it('penjaga tidak diketahui menolak jalur skor dan koinnya masuk bayangan', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    startPaperSession(db, { startingEquityUsd: 300, strategyKeys: ['momentum'], strategySettings: {} });
    const result = await runScan({
      db, market: marketWith(strongPair(MINT_A), MINT_A), logger: quietLogger,
      securityProvider: verified, smartMoney: async () => ({ score: 70, wallets: 3, detail: 'uji' }),
      intel: null, prices: null, quote: null, guards: null,
      season: { label: 'Normal', solChangeH24: 1, caution: false, checkedAt: new Date().toISOString() },
    });
    expect(result.executed).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    const shadow = db.prepare(`SELECT reason FROM shadow_candidates`).all() as { reason: string }[];
    expect(shadow.map((s) => s.reason)).toContain('penjaga_tidak_diketahui');
  });
});

describe('loop P6', () => {
  it('membuka posisi dari bar yang baru tutup, dan diam bila tidak dicentang', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    const now = new Date();
    const barTime = Math.floor(now.getTime() / 1000 / 300) * 300 - 300;
    const pair = strongPair(MINT_B, {
      pairCreatedAt: now.getTime() - 30 * 60_000,
      priceUsd: '1.09', liquidity: { usd: 60_000 },
      volume: { m5: 9_000, h1: 30_000, h6: 30_000, h24: 30_000 },
      priceChange: { m5: 6, h1: 9, h6: 9, h24: 9 },
    });
    startPaperSession(db, { startingEquityUsd: 300, strategyKeys: ['momentum'] });
    expect((await runP6Tick({ db, market: marketWith(pair, MINT_B), logger: quietLogger })).ran).toBe(false);
    stopPaperTrading(db, { actor: 'test' });
    startPaperSession(db, { startingEquityUsd: 300, strategyKeys: ['p6'] });
    const tick = await runP6Tick({
      db, market: marketWith(pair, MINT_B), logger: quietLogger,
      now: () => new Date((barTime + 300 + 45) * 1000),
      fetchCandles: async () => [{ time: barTime, open: 1, high: 1.09, low: 0.99, close: 1.08, volume: 9_000 }],
      rugcheck: guards.rugcheck, securityProvider: verified, quote: null,
    });
    expect(tick.opened).toBe(1);
    const pos = db.prepare(`SELECT lane, strategy_key, take_profit_pct, stop_loss_pct FROM positions`).get() as Record<string, unknown>;
    expect(pos).toMatchObject({ lane: 'p6', strategy_key: 'p6', take_profit_pct: 20, stop_loss_pct: 10 });
  });

  it('tiga rugi beruntun menjeda P6 sejam', () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    startPaperSession(db, { startingEquityUsd: 300, strategyKeys: ['p6'] });
    const sessionId = activeSessionId(db)!;
    const now = new Date();
    for (let i = 0; i < 3; i += 1) {
      db.prepare(
        `INSERT INTO positions (token_mint, pair_address, strategy_key, mode, state, opened_at, closed_at, entry_price,
          entry_amount_usd, token_amount, qty_remaining, cost_basis_usd, take_profit_pct, stop_loss_pct, trailing_stop_pct,
          realized_pnl_usd, session_id, lane)
         VALUES (?, 'p', 'p6', 'paper', 'closed', ?, ?, 1, 20, 20, 0, 0, 20, 10, 10, -2, ?, 'p6')`,
      ).run(`mint-${i}`, new Date(now.getTime() - 3_600_000).toISOString(), new Date(now.getTime() - i * 60_000).toISOString(), sessionId);
    }
    expect(p6StreakPause(db, sessionId, now).paused).toBe(true);
    expect(p6StreakPause(db, sessionId, new Date(now.getTime() + 61 * 60_000)).paused).toBe(false);
  });
});

describe('bayangan dan replay', () => {
  it('nasib yang ditolak diperbarui dari snapshot sendiri, tanpa duplikat', () => {
    const db = makeDb();
    const at = new Date(Date.now() - 3_600_000);
    expect(recordShadow(db, { mint: MINT_A, pairAddress: 'p', symbol: 'X', strategyKey: 'momentum', reason: 'skor_rendah', priceUsd: 1, score: 64, signals: null }, at)).toBe(true);
    expect(recordShadow(db, { mint: MINT_A, pairAddress: 'p', symbol: 'X', strategyKey: 'momentum', reason: 'skor_rendah', priceUsd: 1, score: 64, signals: null }, at)).toBe(false);
    db.prepare(`INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd) VALUES ('p', ?, ?, 1.25)`)
      .run(MINT_A, new Date().toISOString());
    expect(updateShadowOutcomes(db)).toBe(1);
    expect(shadowSummary(db)).toMatchObject({ tracked: 1, wouldHaveWon: 1, wouldHaveLost: 0 });
    const replay = replayDecisions(db, { days: 7 });
    expect(replay.biasNote).toContain('bias');
    expect(Array.isArray(replay.rows)).toBe(true);
  });
});

describe('API Sahabat', () => {
  it('home dan catatan persis kontrak, di balik auth owner', async () => {
    const db = makeDb({ paper_trading_state: 'stopped' });
    startPaperSession(db, { startingEquityUsd: 300, strategyKeys: ['new_token', 'momentum', 'p6'], strategySettings: {} });
    await executePaperBuy(
      { db, settings: settingsOf(db), quote: null },
      { tokenMint: MINT_A, pairAddress: 'p1', symbol: 'KUAT', strategyKey: 'p6', decisionId: 1, desiredUsd: 20, expectedPrice: 0.01, liquidityUsd: 500_000, skipQuote: true, lane: 'p6', signals: { story: 'KUAT caught by P6.', pattern: 'BREAKOUT', score: null } },
    );
    const home = sahabatHome(db);
    expect(home.running).toBe(true);
    expect(home.sentence.length).toBeGreaterThan(10);
    expect(home.hunters.map((h) => h.key)).toEqual(['new_token', 'momentum', 'p6']);
    expect(home.hunters.every((h) => h.enabled)).toBe(true);
    expect(home.positions[0]).toMatchObject({ symbol: 'KUAT', lane: 'p6', laneLabel: 'P6', story: 'KUAT caught by P6.' });
    expect(home.positions[0]!.timeLeftMinutes).toBeLessThanOrEqual(60);
    expect(home.season).toHaveProperty('caution');
    const catatan = sahabatCatatan(db);
    expect(catatan.usage.map((u) => u.provider)).toEqual(['rugcheck', 'solana_tracker', 'monid']);
    expect(catatan.shadow.note.length).toBeGreaterThan(10);

    const app = authedApp({ db, market: marketWith(strongPair(MINT_A), MINT_A), logger: quietLogger, chart: null });
    const res = await request(app).get('/api/sahabat/home').expect(200);
    expect(res.body.positions).toHaveLength(1);
    await request(app).get('/api/sahabat/catatan').expect(200);
    // Tiket start lewat HTTP, bentuk kontrak.
    stopPaperTrading(db, { actor: 'test' });
    const started = await request(app).post('/api/paper/start').send({
      startingEquityUsd: 300,
      strategyKeys: ['new_token', 'p6'],
      strategySettings: { p6: { takeProfitPct: 20, stopLossPct: 10, trailingPct: 10, maxPositions: 5, sizeUsd: 20 } },
    }).expect(201);
    expect(started.body.ok).toBe(true);
    const bad = await request(app).post('/api/paper/start').send({ strategySettings: { p6: { sizeUsd: 'banyak' } } });
    expect(bad.status).toBe(400);
  });

  it('SSE mengirim event state lalu bisa ditutup bersih', async () => {
    const db = makeDb();
    const app = authedApp({ db, market: marketWith(strongPair(MINT_A), MINT_A), logger: quietLogger, chart: null });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { cookie } = ownerCredentials(db);
      const port = (server.address() as AddressInfo).port;
      const text = await new Promise<string>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/api/sahabat/stream', headers: { cookie } }, (res) => {
          expect(res.headers['content-type']).toContain('text/event-stream');
          let data = '';
          res.on('data', (chunk) => {
            data += String(chunk);
            if (data.includes('event: state')) { req.destroy(); resolve(data); }
          });
        });
        req.on('error', reject);
        setTimeout(() => reject(new Error('SSE diam')), 5_000);
      });
      const payload = JSON.parse(text.split('data: ')[1]!.split('\n')[0]!) as { hunters: unknown[] };
      expect(payload.hunters).toHaveLength(3);
    } finally {
      server.close();
    }
  });
});
