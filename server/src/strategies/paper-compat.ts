/**
 * Paper-execution compatibility for the strategies that also run in Backtesting.
 *
 * A backtest strategy is a parameter set the simulator replays; that does not make it a paper
 * strategy. A strategy is selectable for a paper session only when a live code path produces
 * BUY decisions attributed to its key, those decisions pass the shared gate stack, and the
 * paper executor can fill them (see `ai-brain/decision.ts:selectStrategy` for the producer and
 * `execution/paper.ts` for the fill path).
 *
 * Audit result (2026-12-02):
 *   - momentum   — produced by `selectStrategy`, fills through the shared executor. Compatible.
 *   - new_token  — produced by `selectStrategy`, fills through the shared executor. Compatible.
 *   - smart_money — no runtime producer: `selectStrategy` never returns it and the registry row
 *     is disabled ("needs tracked wallets"). The smart-money provider only annotates signals.
 *     Requires implementation before it may be selected; it is shown, but cannot be picked.
 */
import type { Db } from '../db/client.js';

export type PaperCompatibility = 'compatible' | 'requires_implementation';

export interface PaperStrategyAudit {
  key: string;
  paperCompatibility: PaperCompatibility;
  /** One line on why the strategy is or is not selectable. */
  compatibilityNote: string;
  /** Short explanation of what the strategy is for. */
  summary: string;
  /** How it decides to enter, in plain words. */
  logic: string;
  requiredData: string[];
  riskProfile: string;
}

export const PAPER_STRATEGY_AUDIT: Record<string, PaperStrategyAudit> = {
  momentum: {
    key: 'momentum',
    paperCompatibility: 'compatible',
    compatibilityNote: 'Live selector in the decision engine; fills through the shared paper executor.',
    summary: 'Buys tokens whose current hour is trading far above their daily hourly average while price and buy pressure are rising.',
    logic:
      'Entry when 1 h volume ≥ 1.5× the 24 h hourly average, 1 h change > 2% and the buy/sell pressure component scores ≥ 50. ' +
      'Exits by take profit, stop loss, trailing stop or max hold from the position lifecycle.',
    requiredData: ['Price', '1 h and 24 h volume', '1 h change', 'Buy/sell pressure', 'Liquidity', 'Score and risk gates'],
    riskProfile: 'Momentum entries near local tops; slippage risk on fast movers. Subject to every global risk and coverage gate.',
  },
  new_token: {
    key: 'new_token',
    paperCompatibility: 'compatible',
    compatibilityNote: 'Live selector in the decision engine; fills through the shared paper executor.',
    summary: 'Buys recently listed pairs that already clear the composite score threshold.',
    logic:
      'Entry when the pair is younger than 360 minutes and the composite score is ≥ 55. ' +
      'Exits by take profit, stop loss, trailing stop or max hold from the position lifecycle.',
    requiredData: ['Pair age', 'Price and volume', 'Liquidity', 'Holder concentration', 'Score and risk gates'],
    riskProfile: 'Thin liquidity and short history; higher rug and drawdown risk. Liquidity and coverage gates still apply.',
  },
  smart_money: {
    key: 'smart_money',
    paperCompatibility: 'requires_implementation',
    compatibilityNote:
      'No live signal path: the decision engine never attributes a BUY to this key and the registry row is disabled until tracked wallets exist.',
    summary: 'Would follow wallets with a strong track record into tokens they accumulate.',
    logic:
      'Not implemented for execution. The smart-money provider only annotates score components; no BUY decision is attributed to this key.',
    requiredData: ['Tracked wallet list', 'Wallet trade history', 'Holder and transfer data'],
    riskProfile: 'Unknown until the signal exists; would inherit the same shared risk limits as every other strategy.',
  },
  p6: {
    key: 'p6',
    paperCompatibility: 'compatible',
    compatibilityNote: 'Fast loop in the scheduler (strategies/p6.ts); fills through the shared paper executor.',
    summary: 'The fast hunter: pairs under 6 hours old whose 5-minute bar just closed with real volume and real momentum.',
    logic:
      'A 45-60 second loop while a session runs with P6 ticked. Entry only within 150 seconds of a 5m bar closing with volume > $5k and momentum > 5%, ' +
      'non-fresh pairs need pre-1h <= 0%, cancelled if the price has drifted > 8% from the bar close, liquidity >= $25k, RugCheck required, distribution and wash vetoes. ' +
      'Exits: the ticket TP/SL/trailing, a 10-minute dead-exit, a 60-minute hold limit, and the liquidity guard.',
    requiredData: ['GeckoTerminal 5m candles', 'Pair age', 'Liquidity', 'RugCheck', 'DexScreener behaviour data'],
    riskProfile: 'Very young, fast-moving pairs; the narrow entry window and tight time brakes are the protection.',
  },
};

export const PAPER_STRATEGY_ORDER = ['momentum', 'new_token', 'p6', 'smart_money'] as const;

/** Strategies a session gets when the caller selects none: the pre-2.0 pair, unchanged. P6 is opt-in. */
export const DEFAULT_STRATEGY_KEYS = ['momentum', 'new_token'] as const;

export interface PaperStrategyOption extends PaperStrategyAudit {
  name: string;
  version: number;
  /** Registry `enabled` flag — separate from paper compatibility. */
  registryEnabled: boolean;
  selectable: boolean;
}

/** Every known strategy with its paper compatibility, for the selection UI. */
export function paperStrategyOptions(db: Db): PaperStrategyOption[] {
  const rows = db.prepare(`SELECT key, name, version, enabled FROM strategies`).all() as {
    key: string;
    name: string;
    version: number;
    enabled: number;
  }[];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const keys = [...PAPER_STRATEGY_ORDER, ...rows.map((r) => r.key).filter((k) => !PAPER_STRATEGY_ORDER.includes(k as never))];
  return keys
    .map((key) => {
      const row = byKey.get(key);
      const audit = PAPER_STRATEGY_AUDIT[key];
      if (!row || !audit) return null;
      return {
        ...audit,
        name: row.name,
        version: row.version,
        registryEnabled: row.enabled === 1,
        selectable: audit.paperCompatibility === 'compatible',
      };
    })
    .filter((v): v is PaperStrategyOption => v !== null);
}

export interface SessionStrategyRef {
  key: string;
  name: string;
  version: number;
}

/**
 * Validate a requested selection and resolve it to the version snapshot a session records.
 * Throws `PaperStrategySelectionError` with a stable code the route maps to a 400.
 */
export class PaperStrategySelectionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PaperStrategySelectionError';
  }
}

export function resolveStrategySelection(db: Db, requested: string[] | undefined): SessionStrategyRef[] {
  const options = paperStrategyOptions(db);
  const selectable = new Map(options.filter((o) => o.selectable).map((o) => [o.key, o]));

  // No explicit selection keeps the pre-selection behaviour: every paper-compatible strategy.
  const keys = requested === undefined ? DEFAULT_STRATEGY_KEYS.filter((k) => selectable.has(k)) : requested;
  if (keys.length === 0) {
    throw new PaperStrategySelectionError('no_strategies_selected', 'Select at least one strategy before starting a paper session.');
  }
  const unique = [...new Set(keys)];
  if (unique.length !== keys.length) {
    throw new PaperStrategySelectionError('duplicate_strategy_selected', 'The same strategy was selected more than once.');
  }
  return unique.map((key) => {
    const option = selectable.get(key);
    if (!option) {
      const known = options.find((o) => o.key === key);
      throw new PaperStrategySelectionError(
        'strategy_not_paper_compatible',
        known
          ? `${known.name} (v${known.version}) is not compatible with paper execution yet: ${known.compatibilityNote}`
          : `Unknown strategy: ${key}`,
      );
    }
    return { key: option.key, name: option.name, version: option.version };
  });
}
