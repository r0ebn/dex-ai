import type { NormalizedPair } from '../market-data/normalize.js';
import type { SecurityFacts } from '../risk-engine/risk.js';

export type ScoreBand = 'strong' | 'watchlist' | 'weak' | 'reject';
export type DataQuality = 'live' | 'derived' | 'missing';

export interface ScoreComponent {
  key: string;
  label: string;
  /** Nominal weight from the scoring model (0..1). */
  weight: number;
  /** 0..100 subscore, or null when the data does not exist. */
  score: number | null;
  /** Weight actually used after renormalising over available components. */
  effectiveWeight: number;
  quality: DataQuality;
  detail: string;
}

export interface ScoreResult {
  total: number;
  band: ScoreBand;
  /** Share of the nominal 100% weight backed by real data. */
  coverage: number;
  components: ScoreComponent[];
  reasons: string[];
  dataGaps: string[];
  capped: boolean;
}

/** Experimental weights (Part 10). They are parameters, not evidence of profitability. */
export const SCORE_WEIGHTS = {
  volumeMomentum: 0.2,
  liquidity: 0.2,
  buySellPressure: 0.15,
  priceMomentum: 0.15,
  holderDistribution: 0.15,
  smartMoney: 0.1,
  tokenAge: 0.05,
} as const;

const clamp = (v: number, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export interface SmartMoneySignal {
  /** 0..100 signal strength from tracked wallets (Phase 7). */
  score: number;
  wallets: number;
  detail: string;
}

export interface ScoreInput {
  pair: NormalizedPair;
  security: SecurityFacts | null;
  smartMoney?: SmartMoneySignal | null;
}

export function scoreToken(input: ScoreInput): ScoreResult {
  const { pair, security, smartMoney } = input;
  const reasons: string[] = [];
  const dataGaps: string[] = [];
  const components: ScoreComponent[] = [];

  const push = (
    key: string,
    label: string,
    weight: number,
    score: number | null,
    quality: DataQuality,
    detail: string,
  ) => {
    components.push({ key, label, weight, score: score === null ? null : Math.round(clamp(score) * 10) / 10, effectiveWeight: 0, quality, detail });
    if (score === null) dataGaps.push(label);
  };

  // --- Volume momentum (20%) -------------------------------------------------
  {
    const { volH1, volH24, volM5 } = pair;
    let s: number | null = null;
    let detail = 'Volume data unavailable';
    if (volH1 !== null && volH24 !== null && volH24 > 0) {
      const avgHourly = volH24 / 24;
      const ratio = avgHourly > 0 ? volH1 / avgHourly : 0;
      const hourly = clamp01((Math.log(Math.max(ratio, 0.01)) - Math.log(0.5)) / (Math.log(6) - Math.log(0.5))) * 100;
      let accel = hourly;
      if (volM5 !== null && volH1 > 0) {
        // 5-minute run rate against the last hour's run rate.
        const ratio5 = volM5 * 12 / volH1;
        accel = clamp01((Math.log(Math.max(ratio5, 0.05)) - Math.log(0.3)) / (Math.log(4) - Math.log(0.3))) * 100;
      }
      s = hourly * 0.7 + accel * 0.3;
      detail = `1h volume is ${ratio.toFixed(2)}× the 24h hourly average`;
    }
    push('volumeMomentum', 'Volume momentum', SCORE_WEIGHTS.volumeMomentum, s, s === null ? 'missing' : 'derived', detail);
  }

  // --- Liquidity (20%) -------------------------------------------------------
  {
    const liq = pair.liquidityUsd;
    let s: number | null = null;
    let detail = 'Liquidity unavailable';
    if (liq !== null) {
      const lo = Math.log10(5_000);
      const hi = Math.log10(2_000_000);
      s = clamp01((Math.log10(Math.max(liq, 1_000)) - lo) / (hi - lo)) * 100;
      detail = `$${Math.round(liq).toLocaleString('en-US')} pooled`;
    }
    push('liquidity', 'Liquidity depth', SCORE_WEIGHTS.liquidity, s, s === null ? 'missing' : 'live', detail);
  }

  // --- Buy/sell pressure (15%) ----------------------------------------------
  {
    const buys = pair.buysH1;
    const sells = pair.sellsH1;
    let s: number | null = null;
    let detail = 'Transaction counts unavailable';
    if (buys !== null && sells !== null && buys + sells > 0) {
      const ratio = buys / (buys + sells);
      let v = clamp01((ratio - 0.3) / (0.72 - 0.3)) * 100;
      if (ratio > 0.95) v -= (ratio - 0.95) * 400; // one-sided flow is a warning, not a bonus
      s = v;
      detail = `${buys} buys / ${sells} sells in 1h (${(ratio * 100).toFixed(0)}% buy side)`;
    }
    push('buySellPressure', 'Buy/sell pressure', SCORE_WEIGHTS.buySellPressure, s, s === null ? 'missing' : 'derived', detail);
  }

  // --- Price momentum (15%) --------------------------------------------------
  {
    const h1 = pair.chgH1;
    const m5 = pair.chgM5;
    let s: number | null = null;
    let detail = 'Price change unavailable';
    if (h1 !== null || m5 !== null) {
      const curve = (chg: number): number => {
        if (chg <= -20) return 0;
        if (chg < 0) return clamp01(1 + chg / 20) * 50;
        if (chg <= 25) return 50 + (chg / 25) * 50;
        return Math.max(30, 100 - (chg - 25) * 1.2); // parabolic moves are penalised
      };
      if (h1 !== null && m5 !== null) s = curve(h1) * 0.6 + curve(m5 * 4) * 0.4;
      else s = curve((h1 ?? (m5 ?? 0) * 4));
      detail = `${h1 !== null ? `${h1 >= 0 ? '+' : ''}${h1.toFixed(1)}% 1h` : '1h n/a'}${m5 !== null ? `, ${m5 >= 0 ? '+' : ''}${m5.toFixed(1)}% 5m` : ''}`;
    }
    push('priceMomentum', 'Price momentum', SCORE_WEIGHTS.priceMomentum, s, s === null ? 'missing' : 'derived', detail);
  }

  // --- Holder distribution (15%) --------------------------------------------
  {
    let s: number | null = null;
    let detail = 'Holder data not read (neither RPC nor RugCheck answered)';
    const top10 = security?.top10HolderPct ?? null;
    if (security?.verified && top10 !== null) {
      if (top10 <= 15) s = 100;
      else if (top10 <= 30) s = 100 - (top10 - 15) * 1.5;
      else if (top10 <= 60) s = 77 - (top10 - 30) * 1.9;
      else s = Math.max(0, 20 - (top10 - 60) * 1.5);
      // Same curve whatever the source; the label says which one measured
      // it and how old it may be. The keyless RugCheck report is cached
      // per mint for up to 6 hours, the own-RPC sample is minutes old.
      detail =
        security.holderSource === 'rugcheck'
          ? `top 10 non-program owners hold ${top10.toFixed(1)}% of supply (keyless RugCheck report${security.holderAsOf ? `, checked ${security.holderAsOf}` : ''}${security.totalHolders ? `, ${security.totalHolders.toLocaleString('en-US')} holders` : ''})`
          : `top 10 non-pool accounts hold ${top10.toFixed(1)}% of supply (own RPC sample)`;
    }
    push(
      'holderDistribution',
      'Holder distribution',
      SCORE_WEIGHTS.holderDistribution,
      s,
      s === null ? 'missing' : security?.holderSource === 'rugcheck' ? 'derived' : 'live',
      detail,
    );
  }

  // --- Smart money (10%) -----------------------------------------------------
  {
    const s = smartMoney ? clamp(smartMoney.score) : null;
    push(
      'smartMoney',
      'Smart money signals',
      SCORE_WEIGHTS.smartMoney,
      s,
      s === null ? 'missing' : 'live',
      s === null ? 'No tracked wallets touch this token yet' : smartMoney!.detail,
    );
  }

  // --- Token age (5%) --------------------------------------------------------
  {
    const ageMin = pair.pairAgeMinutes;
    let s: number | null = null;
    let detail = 'Pair age unknown';
    if (ageMin !== null) {
      if (ageMin < 15) s = 15;
      else if (ageMin < 60) s = 40;
      else if (ageMin < 360) s = 65;
      else if (ageMin < 4320) s = 100;
      else if (ageMin < 10080) s = 85;
      else if (ageMin < 43200) s = 70;
      else s = 55;
      detail = ageMin < 60 ? `${Math.round(ageMin)} minutes old` : ageMin < 1440 ? `${(ageMin / 60).toFixed(1)} hours old` : `${(ageMin / 1440).toFixed(1)} days old`;
    }
    push('tokenAge', 'Token age', SCORE_WEIGHTS.tokenAge, s, s === null ? 'missing' : 'live', detail);
  }

  // --- Aggregate: renormalise over available weight --------------------------
  const availableWeight = components.reduce((acc, c) => acc + (c.score === null ? 0 : c.weight), 0);
  const coverage = availableWeight;
  let total = 0;
  if (availableWeight > 0) {
    total = components.reduce((acc, c) => acc + (c.score ?? 0) * c.weight, 0) / availableWeight;
  }
  for (const c of components) {
    c.effectiveWeight = availableWeight > 0 && c.score !== null ? c.weight / availableWeight : 0;
  }

  // Unknown data must never read as safe: cap the score when coverage is thin.
  const capped = coverage < 0.85;
  if (capped) total = Math.min(total, 72);

  total = Math.round(total * 10) / 10;
  const band: ScoreBand = total >= 80 ? 'strong' : total >= 65 ? 'watchlist' : total >= 50 ? 'weak' : 'reject';

  const missing = components.filter((c) => c.score === null);
  if (missing.length) reasons.push(`Missing data: ${missing.map((m) => m.label).join(', ')} — score renormalised over ${(coverage * 100).toFixed(0)}% of nominal weight`);
  if (capped) reasons.push(`Score capped at 72: only ${(coverage * 100).toFixed(0)}% of the scoring weight has real data and a "strong" rating needs 85%`);
  reasons.push(`Weighted total ${total.toFixed(1)} (${band})`);

  return { total, band, coverage, components, reasons, dataGaps, capped };
}
