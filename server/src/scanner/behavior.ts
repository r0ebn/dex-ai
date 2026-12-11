/**
 * Trader-behaviour patterns (DEX AI 2.0), written fresh in TypeScript from the
 * Behaviour study rules (pattern, buy pressure, volume acceleration). Pure functions over DexScreener aggregate data
 * only: buys/sells and volume per window, price change, boost, liquidity.
 *
 * Honesty note carried over from the study: aggregate windows show WHAT the crowd
 * did, never why. A pattern name is a label for observed numbers, not a claim
 * about anyone's motive, and every verdict ships with the numbers behind it.
 */
import type { NormalizedPair } from '../market-data/normalize.js';

export type Pattern =
  | 'BREAKOUT'
  | 'AKUMULASI'
  | 'DISTRIBUSI'
  | 'EXHAUSTION'
  | 'KOREKSI'
  | 'DATAR'
  | 'NAIK_MODERAT'
  | 'TURUN_MODERAT';

/**
 * Human-readable pattern names for stories and reasons. The Pattern values
 * themselves are stored in the database and compared in code, so they never
 * change; only what a person reads goes through this mapping.
 */
export const PATTERN_LABELS: Record<Pattern, string> = {
  BREAKOUT: 'Breakout',
  AKUMULASI: 'Accumulation',
  DISTRIBUSI: 'Distribution',
  EXHAUSTION: 'Exhaustion',
  KOREKSI: 'Correction',
  DATAR: 'Flat',
  NAIK_MODERAT: 'Rising',
  TURUN_MODERAT: 'Falling',
};

export const patternLabel = (pattern: Pattern): string => PATTERN_LABELS[pattern];

/** The windows behaviour reads. A structural subset so marks and snapshots fit too. */
export interface BehaviourInput {
  chgH1: number | null;
  chgH6: number | null;
  chgH24: number | null;
  volH1: number | null;
  volH6: number | null;
  volH24: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  buysH6?: number | null;
  sellsH6?: number | null;
  buysH24: number | null;
  sellsH24: number | null;
  liquidityUsd: number | null;
  boostActive?: number | null;
}

export interface WashVerdict {
  /** True only on strong evidence; this is the veto-grade flag. */
  suspected: boolean;
  flags: string[];
  avgTradeH1Usd: number | null;
  txnsH1: number;
  uniqueWallets24h: number | null;
}

export interface Behaviour {
  pattern: Pattern;
  evidence: string[];
  /** buys/(buys+sells) per window; null when the window had no transactions. */
  buyRatios: { h1: number | null; h6: number | null; h24: number | null };
  /** Weighted buy pressure 0..100 (h1 50 / h6 30 / h24 20); null without data. */
  pressureScore: number | null;
  pressureLabel: string;
  /** h1 volume pace vs the h6 hourly average. 1.0 = same pace; null unknown. */
  volumeAcceleration: number | null;
  /** Acceleration is "alive" at or above the h6 pace. */
  accelerationAlive: boolean;
  boostActive: number | null;
  boosted: boolean;
  wash: WashVerdict;
}

const n = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const round = (v: number, dp = 4) => Math.round(v * 10 ** dp) / 10 ** dp;

export function buyRatio(buys: number | null | undefined, sells: number | null | undefined): number | null {
  const total = n(buys) + n(sells);
  return total <= 0 ? null : n(buys) / total;
}

const PRESSURE_WEIGHTS = { h1: 0.5, h6: 0.3, h24: 0.2 } as const;

export function pressureLabel(score: number | null): string {
  if (score === null) return 'TIDAK_DIKETAHUI';
  if (score >= 65) return 'TEKANAN_BELI_KUAT';
  if (score >= 55) return 'BELI_MODERAT';
  if (score >= 45) return 'SEIMBANG';
  if (score >= 35) return 'JUAL_MODERAT';
  return 'TEKANAN_JUAL_KUAT';
}

/**
 * Pattern classification thresholds. Order matters: the dangerous
 * shapes (exhaustion, distribution) are recognised before the friendly ones,
 * so a coin that is both "up a lot" and "being sold into" reads as distribution.
 */
export function classifyPattern(input: BehaviourInput): { pattern: Pattern; evidence: string[] } {
  const h1 = n(input.chgH1);
  const h6 = n(input.chgH6);
  const h24 = n(input.chgH24);
  const r1 = buyRatio(input.buysH1, input.sellsH1);
  const r6 = buyRatio(input.buysH6, input.sellsH6);
  const r1v = r1 ?? 0.5;
  const r6v = r6 ?? 0.5;
  const evidence = [
    `price change h1=${h1.toFixed(2)}%, h6=${h6.toFixed(2)}%, h24=${h24.toFixed(2)}%`,
    `buy ratio h1=${r1 === null ? 'n/a' : round(r1)}, h6=${r6 === null ? 'n/a' : round(r6)}`,
  ];

  let pattern: Pattern;
  if (h24 >= 100 && h1 <= -5) {
    pattern = 'EXHAUSTION';
    evidence.push('up >=100% in 24 hours, but the last hour turned sharply down');
  } else if (h1 >= 20 && h6 >= 30 && r1v >= 0.55) {
    pattern = 'BREAKOUT';
    evidence.push('a fast 1-6 hour rise with buyers in control');
  } else if ((h6 >= 20 || h24 >= 50) && r1v < 0.45) {
    pattern = 'DISTRIBUSI';
    evidence.push('the price has already risen a lot, but the buy ratio of the last hour flipped to selling');
  } else if (h1 <= -10 && h6 <= -10) {
    pattern = 'KOREKSI';
    evidence.push('falling across both the last hour and the last 6 hours');
  } else if (Math.abs(h24) <= 15 && h1 >= -5 && h6 >= -5 && r6v >= 0.55) {
    pattern = 'AKUMULASI';
    evidence.push('the price is fairly flat over 24 hours and buying has consistently led for 6 hours');
  } else if (Math.abs(h1) < 5 && Math.abs(h6) < 10 && Math.abs(h24) < 20) {
    pattern = 'DATAR';
    evidence.push('every window is moving narrowly: no direction yet');
  } else if (h6 > 0) {
    pattern = 'NAIK_MODERAT';
    evidence.push('a positive 6-hour trend without meeting another pattern');
  } else {
    pattern = 'TURUN_MODERAT';
    evidence.push('a negative 6-hour trend without meeting another pattern');
  }
  return { pattern, evidence };
}

/**
 * Wash-trading suspicion from volume versus the number of trades (and unique
 * wallets when a provider reported them). Deliberately conservative: real meme
 * flow is many small trades, so the veto-grade flag needs big money moving
 * through very few hands. Softer oddities are recorded as flags only.
 */
export function assessWash(input: BehaviourInput, uniqueWallets24h: number | null = null): WashVerdict {
  const txnsH1 = n(input.buysH1) + n(input.sellsH1);
  const txnsH24 = n(input.buysH24) + n(input.sellsH24);
  const volH1 = n(input.volH1);
  const volH24 = n(input.volH24);
  const liquidity = n(input.liquidityUsd);
  const flags: string[] = [];
  let suspected = false;

  if (volH1 >= 10_000 && txnsH1 > 0 && txnsH1 <= 10) {
    suspected = true;
    flags.push(`h1 volume of $${Math.round(volH1)} through only ${txnsH1} trades`);
  }
  if (uniqueWallets24h !== null && uniqueWallets24h < 20 && volH24 >= 50_000) {
    suspected = true;
    flags.push(`h24 volume of $${Math.round(volH24)} from only ${uniqueWallets24h} unique wallets`);
  }
  if (txnsH24 > 0 && txnsH24 < 50 && volH24 / txnsH24 > 5_000) {
    suspected = true;
    flags.push(`an average of $${Math.round(volH24 / txnsH24)} per h24 trade across ${txnsH24} trades`);
  }
  // Soft notes: worth recording for the signal table, never a veto on their own.
  if (liquidity > 0 && volH24 / liquidity > 20) flags.push(`h24 volume ${(volH24 / liquidity).toFixed(1)}x the liquidity`);
  if (volH1 > 0 && txnsH1 === 0) flags.push('h1 volume with no recorded trades');
  if (uniqueWallets24h !== null && txnsH24 > 0 && uniqueWallets24h > 0 && txnsH24 / uniqueWallets24h > 30) {
    flags.push(`${(txnsH24 / uniqueWallets24h).toFixed(0)} trades per unique wallet in h24`);
  }

  return {
    suspected,
    flags,
    avgTradeH1Usd: txnsH1 > 0 ? round(volH1 / txnsH1, 2) : null,
    txnsH1,
    uniqueWallets24h,
  };
}

export function analyseBehaviour(input: BehaviourInput, uniqueWallets24h: number | null = null): Behaviour {
  const { pattern, evidence } = classifyPattern(input);
  const ratios = {
    h1: buyRatio(input.buysH1, input.sellsH1),
    h6: buyRatio(input.buysH6, input.sellsH6),
    h24: buyRatio(input.buysH24, input.sellsH24),
  };
  let weighted = 0;
  let weightSum = 0;
  for (const key of ['h1', 'h6', 'h24'] as const) {
    const ratio = ratios[key];
    if (ratio !== null) {
      weighted += ratio * PRESSURE_WEIGHTS[key];
      weightSum += PRESSURE_WEIGHTS[key];
    }
  }
  const pressureScore = weightSum > 0 ? round((weighted / weightSum) * 100, 2) : null;
  const volH6 = n(input.volH6);
  const volumeAcceleration = volH6 > 0 ? round((n(input.volH1) * 6) / volH6, 3) : null;
  const boostActive = typeof input.boostActive === 'number' && Number.isFinite(input.boostActive) ? input.boostActive : null;

  return {
    pattern,
    evidence,
    buyRatios: {
      h1: ratios.h1 === null ? null : round(ratios.h1),
      h6: ratios.h6 === null ? null : round(ratios.h6),
      h24: ratios.h24 === null ? null : round(ratios.h24),
    },
    pressureScore,
    pressureLabel: pressureLabel(pressureScore),
    volumeAcceleration,
    accelerationAlive: volumeAcceleration !== null && volumeAcceleration >= 1,
    boostActive,
    boosted: (boostActive ?? 0) > 0,
    wash: assessWash(input, uniqueWallets24h),
  };
}

export const behaviourOfPair = (pair: NormalizedPair, uniqueWallets24h: number | null = null): Behaviour =>
  analyseBehaviour(pair, uniqueWallets24h);

/** Patterns that veto a new entry outright, whatever the score says. */
export const VETO_PATTERNS: ReadonlySet<Pattern> = new Set(['DISTRIBUSI', 'EXHAUSTION']);
