import { describe, expect, it } from 'vitest';
import { analyseBehaviour, classifyPattern, type BehaviourInput } from '../src/scanner/behavior.js';
import { decideLane, inCooldown } from '../src/ai-brain/lanes.js';
import { seasonFromChange } from '../src/scanner/season.js';
import { evaluateP6Entry } from '../src/strategies/p6.js';
import { assessRugReport, createRugCheckClient, fallbackVerdict } from '../src/intelligence/rugcheck.js';
import { createSolanaTrackerClient, parseSolanaTracker } from '../src/intelligence/solana-tracker.js';
import { createNarrativeClient, parseNarrative } from '../src/intelligence/monid-narrative.js';
import { evaluateExit, evaluateMarkExit } from '../src/positions/lifecycle.js';
import type { PositionRow } from '../src/positions/types.js';
import type { Candle } from '../src/chart/types.js';
import { makeDb } from './helpers.js';

const input = (over: Partial<BehaviourInput> = {}): BehaviourInput => ({
  chgH1: 2, chgH6: 4, chgH24: 6,
  volH1: 20_000, volH6: 90_000, volH24: 300_000,
  buysH1: 120, sellsH1: 80, buysH6: 500, sellsH6: 400, buysH24: 1500, sellsH24: 1200,
  liquidityUsd: 200_000, boostActive: null,
  ...over,
});

describe('behaviour patterns', () => {
  it('mengklasifikasi kedelapan pola dengan ambang studi', () => {
    expect(classifyPattern(input({ chgH24: 150, chgH1: -8 })).pattern).toBe('EXHAUSTION');
    expect(classifyPattern(input({ chgH1: 25, chgH6: 40, buysH1: 300, sellsH1: 150 })).pattern).toBe('BREAKOUT');
    expect(classifyPattern(input({ chgH6: 30, buysH1: 60, sellsH1: 140 })).pattern).toBe('DISTRIBUSI');
    expect(classifyPattern(input({ chgH1: -12, chgH6: -15 })).pattern).toBe('KOREKSI');
    expect(classifyPattern(input({ chgH1: 1, chgH6: 3, chgH24: 8, buysH6: 600, sellsH6: 300 })).pattern).toBe('AKUMULASI');
    expect(classifyPattern(input({ chgH1: 1, chgH6: 3, chgH24: 8, buysH6: 400, sellsH6: 400 })).pattern).toBe('DATAR');
    expect(classifyPattern(input({ chgH1: 6, chgH6: 12, chgH24: 25 })).pattern).toBe('NAIK_MODERAT');
    expect(classifyPattern(input({ chgH1: -6, chgH6: -8, chgH24: 25 })).pattern).toBe('TURUN_MODERAT');
  });

  it('tekanan beli tertimbang h1 50 / h6 30 / h24 20, akselerasi, dan bendera boost', () => {
    const b = analyseBehaviour(input({ buysH1: 80, sellsH1: 20, buysH6: 60, sellsH6: 40, buysH24: 50, sellsH24: 50, volH1: 30_000, volH6: 90_000, boostActive: 500 }));
    expect(b.pressureScore).toBe(68); // .8*.5 + .6*.3 + .5*.2
    expect(b.pressureLabel).toBe('TEKANAN_BELI_KUAT');
    expect(b.volumeAcceleration).toBe(2);
    expect(b.accelerationAlive).toBe(true);
    expect(b.boosted).toBe(true);
    const sepi = analyseBehaviour(input({ buysH1: 0, sellsH1: 0, buysH6: 0, sellsH6: 0, buysH24: 0, sellsH24: 0, volH6: 0 }));
    expect(sepi.pressureScore).toBeNull();
    expect(sepi.volumeAcceleration).toBeNull();
    expect(sepi.accelerationAlive).toBe(false);
  });

  it('wash trading: uang besar lewat sedikit tangan memveto, keanehan lunak hanya dicatat', () => {
    expect(analyseBehaviour(input({ volH1: 60_000, buysH1: 5, sellsH1: 3 })).wash.suspected).toBe(true);
    expect(analyseBehaviour(input(), 12).wash.suspected).toBe(true); // $300rb dari 12 dompet
    const lunak = analyseBehaviour(input({ volH24: 5_000_000, liquidityUsd: 200_000 }));
    expect(lunak.wash.suspected).toBe(false);
    expect(lunak.wash.flags.length).toBeGreaterThan(0);
    expect(analyseBehaviour(input()).wash.suspected).toBe(false);
  });
});

describe('gerbang dua jalur', () => {
  const breakout = analyseBehaviour(input({ chgH1: 25, chgH6: 40, buysH1: 300, sellsH1: 150, volH1: 40_000, volH6: 120_000 }));
  const base = { threshold: 72, behaviour: breakout, caution: false, rugState: 'clean' as const, trackerState: 'unavailable' as const };

  it('Istimewa 72+ penuh, Uji 68-71 separuh, di bawah 68 tidak dibeli', () => {
    expect(decideLane({ ...base, score: 80 })).toMatchObject({ lane: 'istimewa', sizeFactor: 1 });
    expect(decideLane({ ...base, score: 72 }).lane).toBe('istimewa');
    expect(decideLane({ ...base, score: 70 })).toMatchObject({ lane: 'uji', sizeFactor: 0.5 });
    expect(decideLane({ ...base, score: 67.9 })).toMatchObject({ lane: null, refusalCode: 'skor_rendah' });
  });

  it('buy_score_threshold sungguhan menggerakkan kedua jalur', () => {
    expect(decideLane({ ...base, score: 74, threshold: 76 }).lane).toBe('uji');
    expect(decideLane({ ...base, score: 71, threshold: 76 }).refusalCode).toBe('skor_rendah');
  });

  it('DISTRIBUSI dan EXHAUSTION memveto mutlak berapa pun skornya', () => {
    const distribusi = analyseBehaviour(input({ chgH6: 30, buysH1: 60, sellsH1: 140 }));
    expect(decideLane({ ...base, score: 95, behaviour: distribusi }).refusalCode).toBe('veto_pola');
    const exhaustion = analyseBehaviour(input({ chgH24: 150, chgH1: -8 }));
    expect(decideLane({ ...base, score: 95, behaviour: exhaustion }).refusalCode).toBe('veto_pola');
  });

  it('Uji menuntut pola, rasio, akselerasi, dan RugCheck bersih sungguhan', () => {
    const datar = analyseBehaviour(input({ chgH1: 1, chgH6: 3, chgH24: 8, buysH6: 400, sellsH6: 400 }));
    expect(decideLane({ ...base, score: 70, behaviour: datar }).refusalCode).toBe('syarat_uji');
    expect(decideLane({ ...base, score: 70, rugState: 'fallback_clean' }).refusalCode).toBe('syarat_uji');
    // Istimewa boleh lewat fakta on-chain; yang tidak diketahui tidak pernah lewat.
    expect(decideLane({ ...base, score: 80, rugState: 'fallback_clean' }).lane).toBe('istimewa');
    expect(decideLane({ ...base, score: 80, rugState: 'unknown' }).refusalCode).toBe('penjaga_tidak_diketahui');
    expect(decideLane({ ...base, score: 80, rugState: 'dirty' }).refusalCode).toBe('rugcheck');
    expect(decideLane({ ...base, score: 80, trackerState: 'dirty' }).refusalCode).toBe('solana_tracker');
  });

  it('musim hati-hati menutup Uji, Istimewa tetap lewat', () => {
    expect(decideLane({ ...base, score: 70, caution: true }).refusalCode).toBe('musim_hati_hati');
    expect(decideLane({ ...base, score: 80, caution: true }).lane).toBe('istimewa');
    expect(seasonFromChange(-5).caution).toBe(true);
    expect(seasonFromChange(-4.9).caution).toBe(false);
    expect(seasonFromChange(null)).toMatchObject({ label: 'Unknown', caution: false });
  });

  it('cooldown masuk ulang', () => {
    const now = new Date('2026-12-11T10:00:00Z');
    expect(inCooldown('2026-12-11T09:00:00Z', 120, now)).toBe(true);
    expect(inCooldown('2026-12-11T07:59:00Z', 120, now)).toBe(false);
    expect(inCooldown(null, 120, now)).toBe(false);
  });
});

describe('penjaga (mock fetch)', () => {
  const cleanReport = {
    score: 1, score_normalised: 3, rugged: false, risks: [],
    mintAuthority: null, freezeAuthority: null,
    knownAccounts: { curve: { name: 'Pump', type: 'AMM' } },
    topHolders: [
      { address: 'a', owner: 'curve', pct: 80 },
      { address: 'b', owner: 'w1', pct: 4 },
      { address: 'c', owner: 'w2', pct: 3 },
    ],
    markets: [{ marketType: 'pump_fun_amm', lp: { lpLockedPct: 100 } }],
    token: { supply: 1_000_000 }, creatorBalance: 0,
  };

  it('RugCheck: kurva bukan pemegang, pita ~21/~40, bendera keras menolak', () => {
    const clean = assessRugReport(cleanReport);
    expect(clean.state).toBe('clean');
    expect(clean.top10NonProgramPct).toBe(7);
    expect(assessRugReport({ ...cleanReport, score_normalised: 29, risks: [{ name: 'Copycat token', level: 'warn' }] }).band).toBe('warning');
    expect(assessRugReport({ ...cleanReport, score_normalised: 55 }).state).toBe('dirty');
    expect(assessRugReport({ ...cleanReport, risks: [{ name: 'Single holder ownership', level: 'danger' }] }).state).toBe('dirty');
    expect(assessRugReport({ ...cleanReport, markets: [{ marketType: 'raydium', lp: { lpLockedPct: 0 } }] }).state).toBe('dirty');
    // Bonding curve belum punya LP: aturan LP tidak berlaku.
    expect(assessRugReport({ ...cleanReport, markets: [{ marketType: 'pump_fun', lp: { lpLockedPct: 0 } }] }).state).toBe('clean');
    expect(assessRugReport({ ...cleanReport, mintAuthority: 'seseorang' }).state).toBe('dirty');
  });

  it('RugCheck gagal -> fallback RPC eksplisit, tidak pernah lolos diam-diam', async () => {
    const db = makeDb();
    const client = createRugCheckClient({
      db, minGapMs: 0,
      fetchImpl: async () => new Response('tidak ada', { status: 404 }),
    });
    const verified = { mintAuthority: null, freezeAuthority: null, top10HolderPct: 20, top1HolderPct: 5, verified: true };
    expect((await client.check('mint-a', verified)).state).toBe('fallback_clean');
    expect((await client.check('mint-b', null)).state).toBe('unknown');
    expect(fallbackVerdict({ ...verified, freezeAuthority: 'x' }, 'HTTP 404').state).toBe('dirty');
    const usage = db.prepare(`SELECT COUNT(*) AS n FROM provider_usage WHERE provider = 'rugcheck'`).get() as { n: number };
    expect(usage.n).toBe(2);
  });

  it('RugCheck bersih di-cache per mint', async () => {
    const db = makeDb();
    let calls = 0;
    const client = createRugCheckClient({
      db, minGapMs: 0,
      fetchImpl: async () => { calls += 1; return Response.json(cleanReport); },
    });
    expect((await client.check('mint-c', null)).state).toBe('clean');
    expect((await client.check('mint-c', null)).state).toBe('clean');
    expect(calls).toBe(1);
  });

  it('Solana Tracker: mati anggun tanpa key, anggaran, dan veto laporan kotor', async () => {
    const db = makeDb();
    expect((await createSolanaTrackerClient({ db, apiKey: null }).check('m')).state).toBe('unavailable');
    const dirty = createSolanaTrackerClient({
      db, apiKey: 'kunci-uji', monthlyBudget: 1,
      fetchImpl: async () => Response.json({ risk: { score: 2, rugged: false, risks: [{ name: 'bundlers' }] }, pools: [] }),
    });
    expect((await dirty.check('mint-d')).state).toBe('dirty');
    // Anggaran bulanan habis: mati anggun, bukan crash dan bukan veto.
    expect((await dirty.check('mint-e')).state).toBe('unavailable');
    expect(parseSolanaTracker({ tidak: 'dikenali' }).state).toBe('unavailable');
    expect(parseSolanaTracker({ risk: { score: 8, rugged: false, risks: [] }, holders: 900 }).holders).toBe(900);
  });

  it('Monid: mati anggun tanpa key, satu panggilan CA, bendera panggung', async () => {
    const db = makeDb();
    expect((await createNarrativeClient({ db, apiKey: null }).look('m', 'X')).state).toBe('unavailable');
    let body = '';
    const client = createNarrativeClient({
      db, apiKey: 'kunci-uji', dailyBudget: 1,
      fetchImpl: async (_url, init) => {
        body = String(init?.body ?? '');
        return Response.json({ result: [
          { author: 'a', text: 'koin ini akan terbang ke bulan sekarang juga teman', views: 100 },
          { author: 'b', text: 'koin ini akan terbang ke bulan sekarang juga teman', views: 50 },
          { author: 'c', text: 'koin ini akan terbang ke bulan sekarang juga teman', views: 10 },
        ] });
      },
    });
    const verdict = await client.look('AlamatKontrak123', 'TERBANG');
    expect(body).toContain('AlamatKontrak123');
    expect(verdict).toMatchObject({ state: 'recorded', mentions: 3, uniqueAuthors: 3, stagedFlag: true });
    expect((await client.look('MintLain', null)).state).toBe('unavailable'); // anggaran harian
    expect(parseNarrative({ result: [] }, 'q').mentions).toBe(0);
  });
});

describe('aturan masuk P6', () => {
  const barTime = Math.floor(Date.parse('2026-12-11T10:00:00Z') / 1000);
  const candle = (time: number, open: number, close: number, volume: number): Candle =>
    ({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume });
  const good = {
    pairAgeMinutes: 30,
    liquidityUsd: 60_000,
    currentPrice: 1.09,
    candles: [candle(barTime - 300, 0.98, 1.0, 2_000), candle(barTime, 1.0, 1.08, 9_000)],
    now: new Date((barTime + 300 + 60) * 1000),
  };

  it('bar segar yang nyata lolos', () => {
    expect(evaluateP6Entry(good)).toMatchObject({ ok: true, fresh: true });
  });

  it('setiap klausa menolak sendiri-sendiri', () => {
    expect(evaluateP6Entry({ ...good, pairAgeMinutes: 400 }).code).toBe('umur');
    expect(evaluateP6Entry({ ...good, liquidityUsd: 10_000 }).code).toBe('likuiditas');
    expect(evaluateP6Entry({ ...good, now: new Date((barTime + 300 + 200) * 1000) }).code).toBe('jendela');
    expect(evaluateP6Entry({ ...good, candles: [candle(barTime, 1, 1.08, 4_000)] }).code).toBe('volume_bar');
    expect(evaluateP6Entry({ ...good, candles: [candle(barTime, 1, 1.03, 9_000)] }).code).toBe('momentum_bar');
    expect(evaluateP6Entry({ ...good, currentPrice: 1.2 }).code).toBe('bergeser');
  });

  it('non-segar wajib pre-1h <= 0%', () => {
    const tua = { ...good, pairAgeMinutes: 180 };
    const sudahNaik = [candle(barTime - 3600, 0.8, 0.85, 3_000), candle(barTime, 1.0, 1.08, 9_000)];
    expect(evaluateP6Entry({ ...tua, candles: sudahNaik }).code).toBe('pre1h');
    const datar = [candle(barTime - 3600, 1.02, 1.01, 3_000), candle(barTime, 1.0, 1.08, 9_000)];
    expect(evaluateP6Entry({ ...tua, candles: datar }).ok).toBe(true);
    expect(evaluateP6Entry({ ...tua, candles: [candle(barTime, 1, 1.08, 9_000)] }).code).toBe('pre1h_tidak_diketahui');
  });
});

describe('exit berem', () => {
  const settings = {
    take_profit_pct: 20, stop_loss_pct: 10, trailing_stop_pct: 10,
    max_position_age_minutes: 240, liquidity_drop_exit_pct: 40, momentum_reversal_pct: -8,
  };
  const pos = (over: Partial<PositionRow> = {}): PositionRow => ({
    id: 1, token_mint: 'm', pair_address: 'p', symbol: 'X', strategy_key: 'momentum',
    mode: 'paper', state: 'open', opened_at: '2026-12-11T10:00:00Z', closed_at: null,
    entry_price: 1, entry_amount_usd: 20, token_amount: 20, qty_remaining: 20, cost_basis_usd: 20,
    take_profit_pct: 20, stop_loss_pct: 10, trailing_stop_pct: 10, high_water_price: 1,
    stop_price: 0.9, last_price: 1, last_checked_at: null, realized_pnl_usd: 0, fees_usd: 0,
    exit_reason: null, decision_id: null, notes: null, entry_liquidity_usd: 100_000,
    last_liquidity_usd: 100_000, entry_fee_usd: 0, quote_source: null, session_id: 's',
    lane: 'istimewa', signals_json: null,
    ...over,
  });
  const at = (minutes: number) => new Date(Date.parse('2026-12-11T10:00:00Z') + minutes * 60_000);

  it('TP/SL tiket tetap yang pertama, TP 0 berarti mati', () => {
    expect(evaluateExit(pos(), 0.89, settings, at(30))?.reason).toBe('stop_loss');
    expect(evaluateExit(pos(), 1.21, settings, at(30))?.reason).toBe('take_profit');
    expect(evaluateExit(pos({ take_profit_pct: 0 }), 1.5, settings, at(30))).toBeNull();
  });

  it('batas pegang jalur skor 12 jam, likuiditas -50%', () => {
    expect(evaluateExit(pos(), 1.02, settings, at(300))).toBeNull(); // batas lama 240 tidak berlaku
    expect(evaluateExit(pos(), 1.02, settings, at(721))?.reason).toBe('time_exit');
    expect(evaluateExit(pos({ last_liquidity_usd: 55_000 }), 1.0, settings, at(30))).toBeNull();
    expect(evaluateExit(pos({ last_liquidity_usd: 49_000 }), 1.0, settings, at(30))?.reason).toBe('liquidity_exit');
  });

  it('P6: dead-exit 10 menit/+2%, tahan 60 menit', () => {
    const p6 = pos({ lane: 'p6', strategy_key: 'p6' });
    expect(evaluateExit(p6, 1.005, settings, at(11))?.reason).toBe('dead_exit');
    expect(evaluateExit({ ...p6, high_water_price: 1.05 }, 1.03, settings, at(11))).toBeNull();
    expect(evaluateExit({ ...p6, high_water_price: 1.05 }, 1.03, settings, at(61))?.reason).toBe('time_exit');
  });

  it('exit perilaku hanya dari data segar, sesudah tenggang 10 menit', () => {
    const distribusi = analyseBehaviour(input({ chgH6: 30, buysH1: 60, sellsH1: 140 }));
    const mark = (capturedAt: string) => ({
      priceUsd: 1.02, liquidityUsd: 100_000, chgM5Pct: 0, chgH1Pct: 2, capturedAt, behaviour: distribusi,
    });
    expect(evaluateMarkExit(pos(), mark(at(30).toISOString()), settings, at(30))?.reason).toBe('behaviour_exit');
    expect(evaluateMarkExit(pos(), mark(at(5).toISOString()), settings, at(5))).toBeNull(); // tenggang
    expect(evaluateMarkExit(pos(), mark(at(0).toISOString()), settings, at(60))).toBeNull(); // data basi
    const rasioJatuh = analyseBehaviour(input({ buysH1: 40, sellsH1: 60, chgH6: 4 }));
    expect(evaluateMarkExit(pos(), { ...mark(at(30).toISOString()), behaviour: rasioJatuh }, settings, at(30))?.reason).toBe('behaviour_exit');
  });
});
