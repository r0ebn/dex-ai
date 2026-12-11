import type { Db } from '../db/client.js';
import { calendarDay } from '../lib/timezone.js';

/**
 * Daily Telegram recap.
 *
 * One message per operator-local calendar day, sent from 21:00 local time onwards by the
 * scheduler: what closed today (count, win/loss, realized, fees), the best and worst
 * trade with its exit reason, what is still open, and where the latest paper session
 * stands. The recap is a report, never a control: it reads the ledger and positions
 * and writes only its own job_state marker, so a day is never recapped twice even
 * across restarts.
 */

export const RECAP_HOUR = 21;


const REASON_LABELS: Record<string, string> = {
  take_profit: 'take profit',
  stop_loss: 'stop loss',
  trailing_stop: 'trailing stop',
  liquidity_exit: 'liquidity exit',
  max_holding: 'time limit',
  manual: 'manual close',
  reconciliation: 'reconciliation',
  risk_exit: 'risk exit',
};

const reasonLabel = (reason: string | null): string =>
  reason ? (REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')) : 'unknown';

const money = (n: number): string => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
const signed = (n: number): string => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(2)}`;

interface ClosedRow {
  symbol: string;
  realized: number;
  fees: number;
  reason: string | null;
}

export function buildDailyRecap(db: Db, now: Date): string {
  const day = calendarDay(now);
  const closed = db
    .prepare(
      `SELECT symbol, realized_pnl_usd AS realized, fees_usd AS fees, exit_reason AS reason
         FROM positions
        WHERE state = 'closed' AND closed_at >= ? AND closed_at < ?
        ORDER BY realized_pnl_usd DESC`,
    )
    .all(day.startIso, day.endIso) as ClosedRow[];
  const open = db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM((last_price - entry_price) * qty_remaining), 0) AS unreal
         FROM positions WHERE state = 'open'`,
    )
    .get() as { n: number; unreal: number };
  const session = db
    .prepare(`SELECT id, status FROM paper_sessions ORDER BY started_at DESC LIMIT 1`)
    .get() as { id: string; status: string } | undefined;
  const ledger = session
    ? (db
        .prepare(`SELECT cash_usd AS cash, realized_pnl_usd AS realized FROM paper_session_ledgers WHERE session_id = ?`)
        .get(session.id) as { cash: number; realized: number } | undefined)
    : undefined;

  const lines = [`Daily recap — ${day.dayKey} (${day.timeZone})`];
  if (closed.length === 0) {
    lines.push('No positions closed today.');
  } else {
    const wins = closed.filter((c) => c.realized > 0).length;
    const realized = closed.reduce((sum, c) => sum + c.realized, 0);
    const fees = closed.reduce((sum, c) => sum + c.fees, 0);
    lines.push(
      `Closed ${closed.length} position(s): ${wins} win / ${closed.length - wins} loss · realized ${signed(realized)} · fees ${money(fees)}`,
    );
    const best = closed[0]!;
    lines.push(`Best: ${best.symbol} ${signed(best.realized)} (${reasonLabel(best.reason)})`);
    if (closed.length > 1) {
      const worst = closed[closed.length - 1]!;
      lines.push(`Worst: ${worst.symbol} ${signed(worst.realized)} (${reasonLabel(worst.reason)})`);
    }
  }
  lines.push(`Open now: ${open.n} position(s) · unrealized ${signed(open.unreal)}`);
  if (session) {
    lines.push(
      `Session ${session.id}: ${session.status}` +
        (ledger ? ` · cash ${money(ledger.cash)} · session realized ${signed(ledger.realized)}` : ''),
    );
  }
  return lines.join('\n');
}

/** Due from 21:00 local time until midnight, once per local calendar day (job_state guarded). */
export function recapDue(db: Db, now: Date): boolean {
  const day = calendarDay(now);
  if (day.hour < RECAP_HOUR) return false;
  const row = db.prepare(`SELECT value_json FROM job_state WHERE key = 'daily_recap'`).get() as
    | { value_json: string }
    | undefined;
  if (!row) return true;
  try {
    return (JSON.parse(row.value_json) as { day?: string }).day !== day.dayKey;
  } catch {
    return true;
  }
}

export function markRecapSent(db: Db, now: Date): void {
  const day = calendarDay(now);
  db.prepare(
    `INSERT INTO job_state (key, value_json, updated_at) VALUES ('daily_recap', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify({ day: day.dayKey, sentAt: now.toISOString() }), now.toISOString());
}
