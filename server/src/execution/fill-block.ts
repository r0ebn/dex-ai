/**
 * The exact reason an approved BUY never became a position, kept on the
 * decision row itself (`ai_decisions.fill_block_json`, migration 016).
 *
 * Before this, the paper executor did write a blocked `orders` row — but
 * orders carry no decision id, the scanner's circuit-breaker refusal was
 * only a log line, and the live engine's refusals were only a return value,
 * so the Brain could do no better than "cash, slots, a technical guard, or
 * the fill itself can still say no". A real case made that unacceptable: a
 * P6 candidate cleared every gate and the fill refused it for 8.37% price
 * impact against a 3% limit, and the page said none of that.
 *
 * One shape for every last-step refusal, paper and live:
 *   { code, at, mode, detail }
 * where `detail` holds the numbers the refusal was actually made on
 * (impact and limit, cash free, slots open, the failed capital checks with
 * their own figures, or the live engine's exact sentence). Nothing here
 * decides anything: recording only, after the existing logic already said
 * no, and a successful fill clears it again.
 *
 * Rows written before migration 016 are not abandoned: a blocked paper
 * order's idempotency key embeds the decision id, and a live order's key
 * names it outright, so `legacyFillBlock` can still read the exact reason
 * those rows recorded. A decision with neither is reported as exactly
 * that — the reason was not recorded at the time — never reconstructed.
 */
import type { Db } from '../db/client.js';
import { MIN_TRADE_USD } from '../capital/limits.js';

export interface FillBlock {
  code: string;
  at: string;
  mode: 'paper' | 'live' | null;
  detail: Record<string, unknown>;
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const money = (v: number): string => `$${v.toFixed(2)}`;
/** 8.37 stays 8.37, 3 stays 3: the number that was recorded, not a padded copy. */
const pct = (v: number): string => `${Math.round(v * 100) / 100}%`;

/** Stamp the refusal on the decision. No decision id (manual buys) is a no-op. */
export function recordFillBlock(
  db: Db,
  decisionId: number | null | undefined,
  block: Omit<FillBlock, 'at'> & { at?: string },
): void {
  if (!decisionId) return;
  const full: FillBlock = { ...block, at: block.at ?? new Date().toISOString() };
  try {
    db.prepare('UPDATE ai_decisions SET fill_block_json = ? WHERE id = ?').run(JSON.stringify(full), decisionId);
  } catch {
    // Recording why must never break (or unblock) the refusal itself.
  }
}

/** A fill that landed has no block to explain any more. */
export function clearFillBlock(db: Db, decisionId: number | null | undefined): void {
  if (!decisionId) return;
  try {
    db.prepare('UPDATE ai_decisions SET fill_block_json = NULL WHERE id = ?').run(decisionId);
  } catch {
    /* the position is the truth either way; the Brain checks it first */
  }
}

export function parseFillBlock(raw: string | null | undefined): FillBlock | null {
  if (!raw) return null;
  try {
    const v = rec(JSON.parse(raw) as unknown);
    const code = str(v.code);
    if (!code) return null;
    return {
      code,
      at: str(v.at) ?? '',
      mode: v.mode === 'paper' || v.mode === 'live' ? v.mode : null,
      detail: rec(v.detail),
    };
  } catch {
    return null;
  }
}

/**
 * A paper executor refusal, from the same error string and raw record the
 * blocked `orders` row gets — one translation, used when the refusal happens
 * and again when reading a pre-016 order row, so old and new rows can never
 * be described two different ways.
 */
export function fillBlockFromPaperOrder(error: string, raw: Record<string, unknown>, at?: string): Omit<FillBlock, 'at'> & { at?: string } {
  const [head, ...rest] = error.split(':');
  const code = (head ?? error).trim();
  const detail: Record<string, unknown> = { ...raw };
  // Capital refusals arrive as every failed code joined with commas; the
  // first is the one the executor returned, the rest stay on the record.
  if (code.includes(',')) {
    const codes = code.split(',').map((c) => c.trim()).filter(Boolean);
    return { code: codes[0] ?? 'CAPITAL_LIMIT', mode: 'paper', at, detail: { ...detail, blockedBy: codes } };
  }
  if (code === 'PRICE_IMPACT_LIMIT' && num(detail.impactPct) === null) {
    const m = /([\d.]+)%/.exec(rest.join(':'));
    if (m) detail.impactPct = Number(m[1]);
  }
  if (code === 'SLIPPAGE_LIMIT') {
    const slip = rec(detail.slippage);
    if (num(detail.requiredBps) === null) detail.requiredBps = num(slip.requiredBps);
    if (num(detail.impactPct) === null) detail.impactPct = num(slip.impactPct);
    if (num(detail.maxSlippageBps) === null) {
      const m = />\s*(\d+)bps/.exec(rest.join(':'));
      if (m) detail.maxSlippageBps = Number(m[1]);
    }
  }
  if (code === 'FILL_FAILED' && !str(detail.message)) detail.message = rest.join(':').trim() || null;
  return { code, mode: 'paper', at, detail };
}

/**
 * The exact refusal a pre-016 row still holds, or null when nothing was
 * recorded. Paper blocked/rejected orders embed `…:<mint>:<decisionId>:…`
 * in their idempotency key (checked segment by segment, never a loose LIKE
 * that decision 12 could match inside 123); a live order's key ends in
 * `decision:<id>` and its error column is the executor's exact sentence.
 */
export function legacyFillBlocks(
  db: Db,
  decisions: { id: number; token_mint: string }[],
): Map<number, FillBlock> {
  const out = new Map<number, FillBlock>();
  if (!decisions.length) return out;
  const wanted = new Map(decisions.map((d) => [d.id, d.token_mint]));
  const mints = [...new Set(decisions.map((d) => d.token_mint))];
  const rows = db
    .prepare(
      `SELECT id, idempotency_key, created_at, token_mint, mode, status, error, raw_json FROM orders
        WHERE side = 'buy' AND error IS NOT NULL AND status IN ('blocked', 'rejected', 'failed', 'unconfirmed')
          AND token_mint IN (${mints.map(() => '?').join(', ')})
        ORDER BY id ASC`,
    )
    .all(...mints) as {
    id: number; idempotency_key: string; created_at: string; token_mint: string;
    mode: string; status: string; error: string; raw_json: string | null;
  }[];
  for (const row of rows) {
    const parts = row.idempotency_key.split(':');
    let decisionId: number | null = null;
    if (row.mode === 'live') {
      const i = parts.indexOf('decision');
      if (i >= 0 && /^\d+$/.test(parts[i + 1] ?? '')) decisionId = Number(parts[i + 1]);
    } else if (parts[0] === 'paper' && parts[1] === 'buy') {
      // paper:buy:<session>:<strategy>:<mint>:<decisionId>:<status>:…
      const i = parts.indexOf(row.token_mint);
      if (i >= 0 && /^\d+$/.test(parts[i + 1] ?? '')) decisionId = Number(parts[i + 1]);
    }
    if (decisionId === null || wanted.get(decisionId) !== row.token_mint) continue;
    // Later rows win: the last refusal is the one that kept it out.
    if (row.mode === 'live') {
      const [head, ...rest] = row.error.split(':');
      out.set(decisionId, {
        code: /^[A-Z_]+$/.test((head ?? '').trim()) ? (head as string).trim() : 'LIVE_ORDER_FAILED',
        at: row.created_at,
        mode: 'live',
        detail: { message: rest.join(':').trim() || row.error, orderStatus: row.status },
      });
    } else {
      let raw: Record<string, unknown> = {};
      try {
        raw = rec(row.raw_json ? (JSON.parse(row.raw_json) as unknown) : null);
      } catch {
        raw = {};
      }
      const block = fillBlockFromPaperOrder(row.error, raw, row.created_at);
      out.set(decisionId, { ...block, at: row.created_at });
    }
  }
  return out;
}

/** The failed capital check for a code, in the figures it was judged on. */
function checkDetail(detail: Record<string, unknown>, code: string): string | null {
  const checks = Array.isArray(detail.checks) ? detail.checks.map(rec) : [];
  const hit = checks.find((c) => c.code === code && c.passed === false) ?? checks.find((c) => c.code === code);
  return hit ? str(hit.detail) : null;
}

/**
 * One exact English clause for the refusal — "the fill was refused because
 * price impact was 8.37%, above the 3% limit" — built only from numbers on
 * the record. A code this does not know still names itself and any exact
 * sentence the engine stored, rather than dissolving into a shrug.
 */
export function fillBlockPhrase(block: FillBlock): string {
  const d = block.detail;
  const message = str(d.message);
  switch (block.code) {
    case 'PRICE_IMPACT_LIMIT': {
      const impact = num(d.impactPct);
      const limit = num(d.limit) ?? num(d.limitPct);
      const size = num(d.sizeUsd);
      return `the fill was refused because price impact was ${impact !== null ? pct(impact) : 'too high'}` +
        `${limit !== null ? `, above the ${pct(limit)} limit` : ''}${size !== null ? ` for a ${money(size)} buy` : ''}`;
    }
    case 'SLIPPAGE_LIMIT': {
      const required = num(d.requiredBps);
      const max = num(d.maxSlippageBps);
      const impact = num(d.impactPct);
      return `the fill was refused because it needed ${required !== null ? `${required} bps` : 'more'} of slippage` +
        `${max !== null ? `, above the ${max} bps cap` : ''}${impact !== null ? ` (price impact ${pct(impact)})` : ''}`;
    }
    case 'LIQUIDITY_UNKNOWN': {
      const quoteError = str(rec(d.quote).quoteError);
      return 'the fill was refused because the pool depth was unknown and Jupiter gave no quote to price the impact on' +
        `${quoteError ? ` (${quoteError})` : ''}`;
    }
    case 'STRATEGY_SLOTS': {
      const max = num(d.maxPositions);
      const open = num(d.openPositions);
      const who = str(d.strategyKey);
      return `all ${max !== null ? `${max} ` : ''}${who ? `${who} ` : ''}slots were already full` +
        `${open !== null && max !== null ? ` (${open}/${max} open)` : ''}`;
    }
    case 'POSITION_SLOTS':
      return `every position slot was full${checkDetail(d, block.code) ? ` (${checkDetail(d, block.code)})` : ''}`;
    case 'DUPLICATE_POSITION':
      return message ?? 'we already held this coin, so no second position was opened';
    case 'RESERVE_PROTECTED':
      return `the cash left was inside the protected reserve${checkDetail(d, block.code) ? ` (${checkDetail(d, block.code)})` : ''}`;
    case 'EXPOSURE_LIMIT':
      return `the book was already at its exposure limit${checkDetail(d, block.code) ? ` (${checkDetail(d, block.code)})` : ''}`;
    case 'POSITION_CAP':
      return `the per-position cap left no room for a real trade${checkDetail(d, block.code) ? ` (${checkDetail(d, block.code)})` : ''}`;
    case 'LIQUIDITY_CAP':
      return `the pool was too thin for the minimum trade${checkDetail(d, block.code) ? ` (${checkDetail(d, block.code)})` : ''}`;
    case 'BELOW_MIN_TRADE': {
      const cash = num(d.cash) ?? num(rec(d.limits).cashUsd);
      const min = num(d.minTradeUsd) ?? MIN_TRADE_USD;
      const checked = checkDetail(d, 'LIQUIDITY_CAP') ?? checkDetail(d, block.code);
      return cash !== null && num(d.cash) !== null
        ? `only ${money(cash)} of cash was free, below the ${money(min)} minimum trade once fees were counted`
        : `what could be allocated fell below the ${money(min)} minimum trade${checked ? ` (${checked})` : ''}`;
    }
    case 'STRATEGY_BUDGET': {
      const budget = rec(d.budget);
      const remaining = num(budget.remainingUsd);
      const total = num(budget.budgetUsd);
      return `its hunter's share of the money was spent` +
        `${remaining !== null ? ` (${money(remaining)} left${total !== null ? ` of ${money(total)}` : ''})` : ''}`;
    }
    case 'TECHNICAL_GUARD': {
      const breakers = Array.isArray(d.breakers) ? d.breakers.map(rec) : [];
      const named = breakers.map((b) => `${String(b.key ?? 'guard')}${str(b.reason) ? ` — ${str(b.reason)}` : ''}`);
      return message ?? `a technical guard was holding back new buys${named.length ? ` (${named.join('; ')})` : ''}`;
    }
    case 'SYSTEM_PAUSED':
      return 'the engine was paused before the fill';
    case 'PAPER_TRADING_STOPPED':
      return 'the paper session had stopped (or changed) before the fill landed';
    case 'MODE_NOT_PAPER':
      return `the engine was not in paper mode${str(d.mode) ? ` (it was in ${str(d.mode)})` : ''} and no live session took the buy`;
    case 'NO_LIVE_SESSION':
      return 'no live session was running to take the buy';
    case 'LIVE_ENGINE_MISSING':
      return 'a live session was running but no live engine was wired, so nothing was sent';
    case 'EXECUTION_SKIPPED':
      return 'that scan ran with execution switched off, so no order was ever attempted';
    case 'STRATEGY_NOT_SELECTED':
      return message ?? 'its hunter was not ticked for the running session';
    case 'NO_REFERENCE_PRICE':
      return 'there was no usable reference price left to fill against';
    case 'STALE_SOL_PRICE':
      return message ?? 'there was no fresh SOL price to size real money on';
    case 'WALLET_LOCKED':
      return message ?? 'the wallet was locked';
    case 'SESSION_BUDGET':
    case 'UNCERTAIN_ORDER':
    case 'DECIMALS_UNKNOWN':
      return message ?? `the live fill was refused (${block.code})`;
    case 'FILL_FAILED':
      return `the fill itself failed${message ? ` (${message})` : ''}`;
    default:
      // Live executor codes (NO_ROUTE, BUILD_FAILED, SEND_FAILED, …) and
      // anything newer: the engine's own exact sentence, code named.
      return message
        ? `the ${block.mode === 'live' ? 'live ' : ''}fill was refused (${block.code}: ${message})`
        : `the fill was refused (${block.code})`;
  }
}
