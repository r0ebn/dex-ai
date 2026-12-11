// Bentuk data Sahabat (kontrak /api/sahabat/*) dan bahasa manusianya.
// Semua teks yang dibaca pemilik lahir di sini atau di halaman, dalam Bahasa
// Indonesia; istilah mesin tidak pernah bocor ke pandangan utama.

export type HunterKey = 'new_token' | 'momentum' | 'p6';

export interface SahabatHunter {
  key: HunterKey;
  name: string;
  enabled: boolean;
  todayPnl: number;
  openCount: number;
  closedToday: number;
  winsToday: number;
}

export interface SahabatPosition {
  id: number | string;
  symbol: string;
  mint: string;
  dexscreenerUrl?: string | null;
  /** Logo tersimpan dari scanner (tokens.image_url); null = lencana inisial. */
  imageUrl: string | null;
  strategy: string;
  strategyName: string;
  lane: string | null;
  laneLabel: string | null;
  story: string;
  entryUsd: number;
  valueUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  openedAt: string;
  takeProfitPct: number;
  stopLossPct: number;
  trailingPct: number;
  timeLeftMinutes: number | null;
  /** Jatah tahan penuh (P6 60, jalur skor 720), agar sisa waktu bisa digambar. */
  holdLimitMinutes: number | null;
  pattern: string | null;
  score: number | null;
  /**
   * Highest price seen since entry (positions.high_water_price), and the
   * entry price it must be read against. Both optional: an older engine
   * sends neither, and the brake bar then honestly shows no peak rather
   * than inventing one. highWaterPrice alone is uninterpretable — a raw
   * price says nothing without the entry it rose from.
   */
  highWaterPrice?: number | null;
  entryPrice?: number | null;
  /** Opsional: rincian sinyal bila backend menyertakannya di payload. */
  signal?: Record<string, unknown> | string | null;
  signalDetail?: Record<string, unknown> | string | null;
}

export interface SahabatHome {
  updatedAt: string;
  running: boolean;
  paused: boolean;
  sentence: string;
  idleReason: string | null;
  equity: number | null;
  startingEquity: number | null;
  sessionPnl: number | null;
  todayPnl: number;
  cash: number | null;
  season: { label: string; solChangeH24: number | null; caution: boolean };
  hunters: SahabatHunter[];
  positions: SahabatPosition[];
  /**
   * True when the engine has its own Solana RPC endpoint, false when it is
   * falling back to the public one (holder data unavailable there).
   * Optional: an older engine does not send it, and undefined must never
   * be read as an accusation — the onboarding card shows only on === false.
   */
  rpcConfigured?: boolean;
}

export interface SahabatCatatan {
  weekly: {
    strategy: string;
    strategyName: string;
    lane: string | null;
    laneLabel: string | null;
    trades: number;
    wins: number;
    winRate: number;
    pnlUsd: number;
  }[];
  closed: {
    id: number | string;
    symbol: string;
    mint: string;
    dexscreenerUrl?: string | null;
    imageUrl: string | null;
    strategy: string | null;
    strategyName: string;
    lane: string | null;
    laneLabel: string | null;
    story: string;
    pnlUsd: number;
    pnlPct: number | null;
    exitReason: string;
    closedAt: string;
  }[];
  shadow: { tracked: number; wouldHaveWon: number; wouldHaveLost: number; note: string };
  usage: { provider: string; callsToday: number; callsMonth: number; note: string }[];
}

export interface StrategyTicketSettings {
  takeProfitPct: number;
  stopLossPct: number;
  trailingPct: number;
  maxPositions: number;
  sizeUsd: number;
}

export const HUNTERS: { key: HunterKey; name: string; watak: string }[] = [
  { key: 'new_token', name: 'New Token', watak: 'Hunter of newborn tokens' },
  { key: 'momentum', name: 'Momentum', watak: 'Follows the current while it runs strong' },
  { key: 'p6', name: 'P6', watak: 'Catches quick spikes, just for a moment' },
];

const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** "$1,234.56" in en-US style; a loss reads "-$9.59". */
export function uang(v: number | null | undefined, dp: 0 | 2 = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v < 0 ? '-' : ''}$${(dp === 0 ? usd0 : usd).format(Math.abs(v))}`;
}

/** A result with an honest sign: "+$4.16", "-$1.95", "$0.00". */
export function hasil(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v > 0 ? `+${uang(v)}` : uang(v);
}

export function persen(v: number | null | undefined, dp = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })}%`;
}

export function angka(v: number | null | undefined, dp = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/** Kata skor dari mockup Sahabat: 72+ Istimewa, 68-71 Pantauan, sisanya Biasa. */
export function kataSkor(score: number | null | undefined): 'Elite' | 'Watchlist' | 'Ordinary' | null {
  if (score === null || score === undefined || !Number.isFinite(score)) return null;
  if (score >= 72) return 'Elite';
  if (score >= 68) return 'Watchlist';
  return 'Ordinary';
}

/**
 * One colour per lane, everywhere a lane is named: Elite gold, Trial azure,
 * P6 magenta. Keys are the engine's own (istimewa / uji / p6).
 */
export function kelasJalur(lane: string | null | undefined): string {
  if (lane === 'istimewa') return 'sb-chip--lane-elite';
  if (lane === 'uji') return 'sb-chip--lane-trial';
  if (lane === 'p6') return 'sb-chip--lane-p6';
  return '';
}

const POLA: Record<string, string> = {
  BREAKOUT: 'Breakout',
  AKUMULASI: 'Accumulation',
  DISTRIBUSI: 'Distribution',
  EXHAUSTION: 'Exhaustion',
  KOREKSI: 'Correction',
  DATAR: 'Flat',
  NAIK_MODERAT: 'Rising',
  TURUN_MODERAT: 'Falling',
};

export function polaManusia(pattern: string | null | undefined): string | null {
  if (!pattern) return null;
  return POLA[pattern.toUpperCase()] ?? pattern.toLowerCase().replace(/_/g, ' ');
}

const ALASAN_KELUAR: Record<string, string> = {
  take_profit: 'the profit target was reached',
  stop_loss: 'the loss brake did its job',
  trailing_stop: 'the trailing brake locked in the result',
  trailing: 'the trailing brake locked in the result',
  behavior_exit: 'market behavior turned',
  behaviour_exit: 'market behavior turned',
  distribution: 'it started being sold off slowly',
  time_limit: 'the hold-time limit ran out',
  max_hold: 'the hold-time limit ran out',
  dead_exit: 'it stopped moving, so it was let go quickly',
  liquidity_guard: 'liquidity shrank, so it was moved to safety',
  liquidity: 'liquidity shrank, so it was moved to safety',
  manual: 'it was closed by hand',
  emergency: 'of an emergency stop',
  session_stop: 'the session was stopped',
  archived: 'the session changed',
};

export function alasanKeluar(reason: string | null | undefined): string {
  if (!reason) return 'it was done';
  const key = reason.toLowerCase().replace(/[\s-]+/g, '_');
  // Kalimat Indonesia dari server dibiarkan apa adanya; hanya kode mesin diterjemahkan.
  return ALASAN_KELUAR[key] ?? (reason.includes(' ') ? reason : reason.replace(/_/g, ' '));
}

export function jam(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

export function hariJam(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const hariIni = new Date();
  const samaHari = d.toDateString() === hariIni.toDateString();
  const kemarin = new Date(hariIni.getTime() - 86_400_000).toDateString() === d.toDateString();
  if (samaHari) return `today ${jam(iso)}`;
  if (kemarin) return `yesterday ${jam(iso)}`;
  return `${d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' })} ${jam(iso)}`;
}

/** "2 hours 15 minutes" / "35 minutes" / "40 seconds" from a number of minutes. */
export function durasi(minutes: number): string {
  const satuan = (n: number, kata: string) => `${n} ${kata}${n === 1 ? '' : 's'}`;
  const totalDetik = Math.max(0, Math.round(minutes * 60));
  if (totalDetik < 60) return satuan(totalDetik, 'second');
  const m = Math.floor(totalDetik / 60);
  if (m < 60) return satuan(m, 'minute');
  const j = Math.floor(m / 60);
  const sisa = m % 60;
  if (j < 24) return sisa ? `${satuan(j, 'hour')} ${satuan(sisa, 'minute')}` : satuan(j, 'hour');
  return `${satuan(Math.floor(j / 24), 'day')} ${satuan(j % 24, 'hour')}`;
}

export function sapaan(now = new Date()): string {
  const h = now.getHours();
  if (h < 4) return 'Still up';
  if (h < 11) return 'Good morning';
  if (h < 15) return 'Good day';
  if (h < 19) return 'Good afternoon';
  return 'Good evening';
}

/* ------------------------------------------------------------------ Brain -- */

export type BrainVerdict = 'bought' | 'through' | 'watching' | 'turned_away';

export interface BrainItem {
  id: string;
  at: string;
  symbol: string | null;
  mint: string;
  dexscreenerUrl?: string | null;
  imageUrl: string | null;
  strategy: string | null;
  strategyName: string | null;
  score: number | null;
  pattern: string | null;
  lane: string | null;
  laneLabel: string | null;
  verdict: BrainVerdict;
  /** One plain-English sentence: why it got through, or why it did not. */
  reason: string;
  pressureScore: number | null;
  buyRatioH1: number | null;
  liquidityUsd: number | null;
  chgH1: number | null;
  guards: { rugcheck: string | null; solanaTracker: string | null; narrativeMentions: number | null };
}

export interface BrainFunnelStage {
  looked: number;
  behaviour: number;
  guards: number;
  bought: number;
}

export interface SahabatBrain {
  updatedAt: string;
  running: boolean;
  paused: boolean;
  idleReason: string | null;
  season: { label: string; solChangeH24: number | null; caution: boolean; checkedAt: string | null };
  hunters: SahabatHunter[];
  thresholds: { elite: number; trialFloor: number };
  scan: {
    lastScanAt: string | null;
    nextScanAt: string | null;
    intervalSeconds: number;
    status: string | null;
    discovered: number | null;
    priced: number | null;
    pricedNote?: string | null;
    scored: number | null;
    decisions: { buy: number; wait: number; reject: number };
    lastP6At: string | null;
  };
  funnel: BrainFunnelStage & {
    unattributed: number;
    hunters: ({ key: HunterKey; name: string } & BrainFunnelStage)[];
    note: string;
  };
  stream: BrainItem[];
  watchlist: BrainItem[];
  shadow: { tracked: number; wouldHaveWon: number; wouldHaveLost: number; note: string; today: number };
  /** Same contract as SahabatHome.rpcConfigured: only === false means the public RPC. */
  rpcConfigured?: boolean;
}

/** "just now" / "4 minutes ago" / "today 1:05 PM" — a thought's age, kindly. */
export function sejak(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const menit = (now - t) / 60_000;
  if (menit < 1) return 'just now';
  if (menit < 90) return `${durasi(menit)} ago`;
  if (menit < 60 * 12) return `${durasi(menit)} ago · ${jam(iso)}`;
  return hariJam(iso);
}

/** "$412k" / "$1.2M" for liquidity facts, where cents would only be noise. */
export function uangRingkas(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1_000_000) return `$${angka(v / 1_000_000, 1)}M`;
  if (Math.abs(v) >= 1_000) return `$${angka(Math.round(v / 1_000))}k`;
  return uang(v, 0);
}
