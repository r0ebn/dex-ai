/**
 * Two score lanes (DEX AI 2.0), pure and tested. Scoring itself is NOT rebuilt
 * here: the existing composite score and gate stack decide who is a candidate,
 * this layer decides which lane a candidate may enter and at what size.
 *
 *   Istimewa  score >= buy_score_threshold (72 by default), full ticket size.
 *   Uji       threshold-4 .. threshold-1 (68-71), HALF the ticket size, and only
 *             with a BREAKOUT/AKUMULASI pattern, h1 buy ratio >= 0.55, volume
 *             acceleration alive, and a genuinely clean RugCheck report.
 *   below     not bought; kept in shadow mode so its fate is still measured.
 *
 * DISTRIBUSI/EXHAUSTION and strong wash suspicion veto both lanes. In a caution
 * season the trial lane closes. buy_score_threshold is wired for real: moving
 * it moves both lanes together, the trial floor always four points below it.
 *
 * Size note, recorded plainly: the owner's uniform correction (max 5 / $20 /
 * TP-SL-trailing) uniformed the STRATEGIES. The trial lane stays half the
 * ticket size, because that half is the price of learning, not a strategy.
 */
import { patternLabel, VETO_PATTERNS, type Behaviour } from '../scanner/behavior.js';
import type { GuardState } from '../intelligence/rugcheck.js';

export type Lane = 'istimewa' | 'uji' | 'p6';

export const LANE_LABELS: Record<Lane, string> = {
  istimewa: 'Elite',
  uji: 'Trial',
  p6: 'P6',
};

export interface LaneInput {
  score: number;
  /** settings.buy_score_threshold; 72 when unset. */
  threshold: number;
  behaviour: Behaviour;
  caution: boolean;
  rugState: GuardState;
  /** Solana Tracker: 'dirty' vetoes, 'unavailable' is recorded and does not. */
  trackerState: 'clean' | 'dirty' | 'unavailable';
}

export interface LaneVerdict {
  lane: 'istimewa' | 'uji' | null;
  /** 1 for Istimewa, 0.5 for Uji, 0 when refused. */
  sizeFactor: number;
  reasons: string[];
  /** Stable short code for shadow tracking when refused. */
  refusalCode: string | null;
}

export function decideLane(input: LaneInput): LaneVerdict {
  const threshold = Number.isFinite(input.threshold) && input.threshold > 0 ? input.threshold : 72;
  const trialFloor = threshold - 4;
  const { behaviour, score } = input;
  const refuse = (code: string, reason: string): LaneVerdict => ({
    lane: null,
    sizeFactor: 0,
    reasons: [reason],
    refusalCode: code,
  });

  if (VETO_PATTERNS.has(behaviour.pattern)) {
    return refuse('veto_pola', `the ${patternLabel(behaviour.pattern)} pattern is an absolute veto, whatever the score (${score})`);
  }
  if (behaviour.wash.suspected) {
    return refuse('wash_trading', `strong wash-trading suspicion: ${behaviour.wash.flags.join('; ')}`);
  }
  if (input.rugState === 'dirty') return refuse('rugcheck', 'the RugCheck/on-chain guard rejected this token');
  if (input.rugState === 'unknown') {
    return refuse('penjaga_tidak_diketahui', 'RugCheck is unavailable and the on-chain facts are unverified; the score lanes never let the unknown through');
  }
  if (input.trackerState === 'dirty') return refuse('solana_tracker', 'Solana Tracker rates this token too risky');
  if (score < trialFloor) {
    return refuse('skor_rendah', `score ${score} is below the Trial floor of ${trialFloor}; not bought, recorded in shadow mode`);
  }

  if (score >= threshold) {
    return {
      lane: 'istimewa',
      sizeFactor: 1,
      reasons: [
        `score ${score} reaches the Elite threshold of ${threshold}, ${patternLabel(behaviour.pattern)} pattern` +
          (input.caution ? ', through despite the caution season because it is Elite' : ''),
      ],
      refusalCode: null,
    };
  }

  // Trial lane: every extra condition must hold, and the report must be a real
  // clean RugCheck — an RPC fallback is enough for Istimewa, not for a trial.
  if (input.caution) return refuse('musim_hati_hati', 'caution season: the Trial lane is closed, only Elite and clean P6 entries get through');
  const missing: string[] = [];
  if (behaviour.pattern !== 'BREAKOUT' && behaviour.pattern !== 'AKUMULASI') missing.push(`${patternLabel(behaviour.pattern)} pattern, not Breakout/Accumulation`);
  if ((behaviour.buyRatios.h1 ?? 0) < 0.55) missing.push(`h1 buy ratio ${behaviour.buyRatios.h1 ?? 'n/a'} is below 0.55`);
  if (!behaviour.accelerationAlive) missing.push(`volume acceleration ${behaviour.volumeAcceleration ?? 'n/a'} is not alive`);
  if (input.rugState !== 'clean') missing.push('the guard is not a clean RugCheck report');
  if (missing.length) return refuse('syarat_uji', `score ${score} is in the Trial band, but ${missing.join('; ')}`);

  return {
    lane: 'uji',
    sizeFactor: 0.5,
    reasons: [`score ${score} in the Trial band ${trialFloor}-${threshold - 1}, ${patternLabel(behaviour.pattern)} pattern, h1 buy ratio ${behaviour.buyRatios.h1}, acceleration alive, guard clean; half-ticket size`],
    refusalCode: null,
  };
}

/** Cooldown after a close, per mint: score lanes two hours, P6 thirty minutes. */
export const COOLDOWN_MINUTES = { score: 120, p6: 30 } as const;

export function inCooldown(lastClosedAt: string | null, minutes: number, now = new Date()): boolean {
  if (!lastClosedAt) return false;
  const closed = Date.parse(lastClosedAt);
  return Number.isFinite(closed) && now.getTime() - closed < minutes * 60_000;
}
