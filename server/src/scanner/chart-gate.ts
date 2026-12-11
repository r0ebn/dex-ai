import type { ChartAnnotation } from './scanner.js';

/**
 * The only place the scanner consults Chart Intelligence. It is a pure decision so it can be tested
 * exhaustively: the chart engine may *remove* an already-approved BUY (owner opt-in), and may never
 * create one.
 */

export type ChartGate = 'off' | 'annotate' | 'block';

export function normaliseGate(value: unknown): ChartGate {
  return value === 'block' || value === 'off' ? value : 'annotate';
}

export interface GateDecision {
  block: boolean;
  reason: string | null;
}

export function chartGateDecision(gate: ChartGate, annotation: ChartAnnotation | null): GateDecision {
  if (!annotation) return { block: false, reason: null };
  // 'annotate' and 'off' never change a decision. 'off' is filtered before annotation is fetched.
  if (gate !== 'block') return { block: false, reason: null };
  if (annotation.classification !== 'REJECT' && annotation.classification !== 'CONFLICT') {
    return { block: false, reason: null };
  }
  return {
    block: true,
    reason: `chart gate ${annotation.classification}${annotation.disagreements.length ? ` (${annotation.disagreements.join('; ')})` : ''} — ${annotation.summary}`,
  };
}
