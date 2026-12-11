import { estimatePriceImpactPct, type NormalizedPair } from '../market-data/normalize.js';

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface RiskReason {
  code: string;
  level: RiskLevel;
  message: string;
}

export interface SecurityFacts {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  top10HolderPct: number | null;
  top1HolderPct: number | null;
  /** True when the RPC enrichment ran for this token (mint/freeze read on chain). */
  verified: boolean;
  /**
   * Where the holder concentration came from (11 Dec 2026, zero-key path).
   * 'rpc' is our own getTokenLargestAccounts sample (minutes old, needs an
   * endpoint that allows the method); 'rugcheck' is the keyless RugCheck
   * report (non-program top holders, cached per mint for up to 6 hours).
   * RPC always wins when it answers; the label travels into the score
   * detail and the signal record so no number pretends to be fresher
   * than it is. Absent on records built before the field existed.
   */
  holderSource?: 'rpc' | 'rugcheck' | null;
  /** When the holder sample/report was taken, ISO. */
  holderAsOf?: string | null;
  /** Full holder count when the source publishes one (RugCheck does; the RPC top-20 sample does not). */
  totalHolders?: number | null;
}

export interface RiskInput {
  pair: NormalizedPair;
  security: SecurityFacts | null;
  scoreCoverage: number;
  score: number;
  tradeUsd: number;
  settings: {
    min_liquidity_usd: number;
    min_volume_h24_usd: number;
    max_price_impact_pct: number;
    min_score_coverage: number;
    max_pair_age_days: number;
  };
}

export interface RiskAssessment {
  level: RiskLevel;
  /** 0..100, higher = safer. Derived from the weighted reason severities, not a prediction. */
  safetyScore: number;
  reasons: RiskReason[];
  blocking: boolean;
  priceImpactPct: number | null;
}

const SEVERITY: Record<RiskLevel, number> = { LOW: 0, MEDIUM: 25, HIGH: 60, CRITICAL: 100 };

const worse = (a: RiskLevel, b: RiskLevel): RiskLevel => (SEVERITY[a] >= SEVERITY[b] ? a : b);

/**
 * Deterministic risk gate. Every rule emits an explanation; the worst rule decides the level.
 * CRITICAL always blocks. Unknown security is never treated as safe.
 */
export function assessRisk(input: RiskInput): RiskAssessment {
  const { pair, security, settings } = input;
  const reasons: RiskReason[] = [];
  const impact = estimatePriceImpactPct(input.tradeUsd, pair.liquidityUsd);

  const liquidity = pair.liquidityUsd ?? 0;
  if (liquidity < settings.min_liquidity_usd * 0.5) {
    reasons.push({ code: 'LIQUIDITY_CRITICAL', level: 'CRITICAL', message: `Liquidity $${Math.round(liquidity).toLocaleString('en-US')} is below half the $${settings.min_liquidity_usd.toLocaleString('en-US')} floor` });
  } else if (liquidity < settings.min_liquidity_usd) {
    reasons.push({ code: 'LIQUIDITY_LOW', level: 'HIGH', message: `Liquidity $${Math.round(liquidity).toLocaleString('en-US')} is under the $${settings.min_liquidity_usd.toLocaleString('en-US')} minimum` });
  } else if (liquidity < settings.min_liquidity_usd * 2) {
    reasons.push({ code: 'LIQUIDITY_THIN', level: 'MEDIUM', message: 'Liquidity is only just above the minimum' });
  }

  if ((pair.volH24 ?? 0) < settings.min_volume_h24_usd) {
    reasons.push({ code: 'VOLUME_LOW', level: 'MEDIUM', message: `24h volume $${Math.round(pair.volH24 ?? 0).toLocaleString('en-US')} is under the $${settings.min_volume_h24_usd.toLocaleString('en-US')} floor` });
  }

  if (impact !== null) {
    if (impact > settings.max_price_impact_pct * 2) {
      reasons.push({ code: 'PRICE_IMPACT_CRITICAL', level: 'CRITICAL', message: `Estimated price impact ${impact.toFixed(2)}% far exceeds the ${settings.max_price_impact_pct}% limit` });
    } else if (impact > settings.max_price_impact_pct) {
      reasons.push({ code: 'PRICE_IMPACT_HIGH', level: 'HIGH', message: `Estimated price impact ${impact.toFixed(2)}% exceeds the ${settings.max_price_impact_pct}% limit` });
    }
  }

  if (!security?.verified) {
    reasons.push({ code: 'SECURITY_UNVERIFIED', level: 'HIGH', message: 'On-chain security checks unavailable for this token' });
  } else {
    if (security.mintAuthority) {
      reasons.push({ code: 'MINT_AUTHORITY_LIVE', level: 'HIGH', message: 'Mint authority is not revoked — supply can be inflated' });
    }
    if (security.freezeAuthority) {
      reasons.push({ code: 'FREEZE_AUTHORITY_LIVE', level: 'CRITICAL', message: 'Freeze authority is live — holders can be frozen' });
    }
    const top10 = security.top10HolderPct;
    if (top10 === null) {
      reasons.push({ code: 'HOLDER_DATA_MISSING', level: 'MEDIUM', message: 'Holder distribution could not be read' });
    } else if (top10 > 80) {
      reasons.push({ code: 'HOLDERS_CRITICAL', level: 'CRITICAL', message: `${top10.toFixed(0)}% of supply sits in the top 10 non-pool accounts` });
    } else if (top10 > 60) {
      reasons.push({ code: 'HOLDERS_CONCENTRATED', level: 'HIGH', message: `${top10.toFixed(0)}% of supply sits in the top 10 non-pool accounts` });
    } else if (top10 > 40) {
      reasons.push({ code: 'HOLDERS_ELEVATED', level: 'MEDIUM', message: `${top10.toFixed(0)}% of supply sits in the top 10 non-pool accounts` });
    }
  }

  const ageMin = pair.pairAgeMinutes;
  if (ageMin !== null) {
    if (ageMin < 15) {
      reasons.push({ code: 'PAIR_BRAND_NEW', level: 'HIGH', message: `Pair is ${Math.round(ageMin)} minutes old` });
    } else if (ageMin < 60) {
      reasons.push({ code: 'PAIR_VERY_YOUNG', level: 'MEDIUM', message: `Pair is ${Math.round(ageMin / 60)}h old` });
    }
    if (ageMin / 1440 > settings.max_pair_age_days) {
      reasons.push({ code: 'PAIR_STALE', level: 'MEDIUM', message: `Pair is older than ${settings.max_pair_age_days} days` });
    }
  }

  const sells = (pair.sellsH1 ?? 0) + (pair.sellsM5 ?? 0);
  const buys = (pair.buysH1 ?? 0) + (pair.buysM5 ?? 0);
  if (buys > 20 && sells === 0) {
    reasons.push({ code: 'NO_SELL_ACTIVITY', level: 'HIGH', message: 'Buys without any sells in the sampled window — possible honeypot or one-sided market' });
  }
  if (buys + sells > 50) {
    const ratio = buys / (buys + sells);
    if (ratio > 0.97) {
      reasons.push({ code: 'ONE_SIDED_FLOW', level: 'MEDIUM', message: `${(ratio * 100).toFixed(0)}% of recent trades are buys — extreme one-sided flow` });
    }
  }

  if ((pair.chgH1 ?? 0) > 300) {
    reasons.push({ code: 'PARABOLIC_MOVE', level: 'HIGH', message: `+${(pair.chgH1 ?? 0).toFixed(0)}% in one hour — late entry risk` });
  }

  if (input.scoreCoverage < settings.min_score_coverage) {
    reasons.push({ code: 'SCORE_COVERAGE_LOW', level: 'HIGH', message: `Only ${(input.scoreCoverage * 100).toFixed(0)}% of the score weight has real data` });
  }

  let level: RiskLevel = 'LOW';
  for (const r of reasons) level = worse(level, r.level);

  const safetyScore = Math.max(0, 100 - reasons.reduce((acc, r) => acc + SEVERITY[r.level], 0));

  return {
    level,
    safetyScore,
    reasons,
    blocking: level === 'CRITICAL',
    priceImpactPct: impact,
  };
}
