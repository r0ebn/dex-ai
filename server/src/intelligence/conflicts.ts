import type { Db } from '../db/client.js';
import { compareMetric, type MetricComparison } from './overview.js';

/**
 * Cross-provider disagreement handling.
 *
 * When Jupiter and an existing source (DexScreener, the Solana RPC, or our own stored data)
 * report different numbers for the same mint and metric, the rule is: never overwrite a valid
 * internal value, record the disagreement, and treat the metric as uncertain while it is
 * unresolved. The record goes into the existing `risk_events` ledger (code `DATA_CONFLICT`), so
 * there is no new table and no migration; the Risk Center already reads that ledger.
 *
 * Deduplicated per mint+metric for one hour: an hourly disagreement is a fact, one logged every
 * scan cycle is noise that would bury a real risk event.
 */

export const DATA_CONFLICT_CODE = 'DATA_CONFLICT';
const DEDUPE_WINDOW_MS = 60 * 60 * 1000;

export interface DataConflictInput {
  mint: string;
  metric: string;
  internal: number | null;
  external: number | null;
  internalSource: string;
  externalSource: string;
  /** Free-text context: which endpoint, which token, which sample. Never a secret. */
  detail?: string;
  now?: Date;
}

export interface DataConflict {
  mint: string;
  metric: string;
  internal: number | null;
  external: number | null;
  internalSource: string;
  externalSource: string;
  comparison: MetricComparison;
  recorded: boolean;
  at: string;
}

/**
 * Records a conflict if the two values disagree and no identical metric was recorded for this
 * mint in the last hour. Returns the comparison either way, so the caller can decide to mark the
 * value uncertain regardless of whether a row was written.
 */
export function recordDataConflict(db: Db, input: DataConflictInput, comparison?: MetricComparison): DataConflict {
  const now = input.now ?? new Date();
  const cmp = comparison ?? compareMetric(input.metric, input.internal, input.external, { relTolerance: 0.25 });
  const at = now.toISOString();
  const result: DataConflict = {
    mint: input.mint,
    metric: input.metric,
    internal: input.internal,
    external: input.external,
    internalSource: input.internalSource,
    externalSource: input.externalSource,
    comparison: cmp,
    recorded: false,
    at,
  };
  if (cmp.agrees !== false) return result;

  const since = new Date(now.getTime() - DEDUPE_WINDOW_MS).toISOString();
  const message = `${input.metric} differs between ${input.internalSource} and ${input.externalSource}`;
  const existing = db
    .prepare(
      `SELECT id FROM risk_events
        WHERE code = ? AND token_mint = ? AND message = ? AND created_at >= ?
        LIMIT 1`,
    )
    .get(DATA_CONFLICT_CODE, input.mint, message, since) as { id: number } | undefined;
  if (existing) return result;

  try {
    db.prepare(
      `INSERT INTO risk_events (created_at, severity, code, token_mint, message, meta_json)
       VALUES (?, 'warning', ?, ?, ?, ?)`,
    ).run(
      at,
      DATA_CONFLICT_CODE,
      input.mint,
      message,
      JSON.stringify({
        metric: input.metric,
        internal: input.internal,
        external: input.external,
        ratio: cmp.ratio,
        internalSource: input.internalSource,
        externalSource: input.externalSource,
        detail: input.detail ?? null,
      }),
    );
    result.recorded = true;
  } catch {
    // The ledger is best-effort: losing the audit row must never break a scan or a risk check.
  }
  return result;
}

/**
 * Fills only the fields the internal source left empty. A provider never replaces a value we
 * computed ourselves — that is how a silent overwrite creeps in.
 */
export function fillMissing<T extends Record<string, unknown>>(internal: T, external: Partial<T>): { merged: T; filled: string[] } {
  const merged = { ...internal };
  const filled: string[] = [];
  for (const [key, value] of Object.entries(external)) {
    if (value === undefined || value === null) continue;
    const current = (merged as Record<string, unknown>)[key];
    if (current === undefined || current === null) {
      (merged as Record<string, unknown>)[key] = value;
      filled.push(key);
    }
  }
  return { merged, filled };
}
