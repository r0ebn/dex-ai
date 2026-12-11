/**
 * Live-mode gates. Live trading is a capital-risk switch, so it turns on only when every gate is
 * satisfied at the moment of the request, and it turns off again whenever a gate lapses. Each gate
 * reports what is missing in words the owner can act on.
 *
 *   1. security   — the security suite ran and passed recently (`npm --prefix server run security:check`)
 *   2. paper      — 14 days of paper trading behind us, with real fills to judge
 *   3. wallet     — a trading wallet exists and its owner proved control by signing a challenge
 *   4. owner      — the owner typed the authorization phrase for this exact wallet
 */
import type { Db } from '../db/client.js';
import { activeWallet, latestAuthorization, latestSecurityCheck, type WalletRow } from './store.js';

export const LIVE_AUTHORIZATION_PHRASE = 'I AUTHORIZE LIVE TRADING';
export const PAPER_PERIOD_DAYS = 14;
export const MIN_PAPER_TRADES = 10;
export const SECURITY_RUN_MAX_AGE_DAYS = 30;

export type LiveGateKey = 'security' | 'paper' | 'wallet' | 'owner';

export interface LiveGate {
  key: LiveGateKey;
  label: string;
  met: boolean;
  detail: string;
  action: string;
}

export interface LiveGateReport {
  allMet: boolean;
  evaluatedAt: string;
  walletAddress: string | null;
  gates: LiveGate[];
  missing: LiveGateKey[];
}

export interface GateOptions {
  now?: Date;
  paperPeriodDays?: number;
  minPaperTrades?: number;
}

const DAY_MS = 86_400_000;

function daysBetween(a: Date, b: Date): number {
  return Math.max(0, (a.getTime() - b.getTime()) / DAY_MS);
}

function securityGate(db: Db, now: Date): LiveGate {
  const latest = latestSecurityCheck(db);
  if (!latest) {
    return {
      key: 'security',
      label: 'Security suite passed',
      met: false,
      detail: 'No security run recorded',
      action: 'Run `npm --prefix server run security:check`',
    };
  }
  const age = daysBetween(now, new Date(latest.run_at));
  const fresh = age <= SECURITY_RUN_MAX_AGE_DAYS;
  const passed = latest.passed === 1 && latest.failed === 0 && latest.total > 0;
  const day = latest.run_at.slice(0, 10);
  return {
    key: 'security',
    label: 'Security suite passed',
    met: passed && fresh,
    detail: passed
      ? fresh
        ? `${latest.total - latest.failed}/${latest.total} checks passed on ${day}`
        : `Last passing run on ${day} is more than ${SECURITY_RUN_MAX_AGE_DAYS} days old`
      : `${latest.failed} of ${latest.total} checks failed on ${day}`,
    action: 'Run `npm --prefix server run security:check`',
  };
}

function paperGate(db: Db, now: Date, periodDays: number, minTrades: number): LiveGate {
  const row = db
    .prepare(
      `SELECT MIN(executed_at) AS first_at, COUNT(*) AS fills
         FROM trades WHERE mode = 'paper' AND side = 'buy'`,
    )
    .get() as { first_at: string | null; fills: number };
  if (!row.first_at) {
    return {
      key: 'paper',
      label: `Paper period (${periodDays} days)`,
      met: false,
      detail: 'No paper fills yet',
      action: 'Let the paper engine trade and revisit',
    };
  }
  const elapsed = daysBetween(now, new Date(row.first_at));
  const day = Math.min(periodDays, Math.floor(elapsed) + 1);
  const enoughDays = elapsed >= periodDays;
  const enoughFills = row.fills >= minTrades;
  const parts = [`Paper day ${day} of ${periodDays}`, `${row.fills}/${minTrades} paper fills`];
  return {
    key: 'paper',
    label: `Paper period (${periodDays} days)`,
    met: enoughDays && enoughFills,
    detail: parts.join(' · '),
    action: enoughDays ? 'Paper engine needs more fills' : 'Paper trading must run uninterrupted for the full period',
  };
}

function walletGate(wallet: WalletRow | undefined): LiveGate {
  if (!wallet) {
    return {
      key: 'wallet',
      label: 'Verified trading wallet',
      met: false,
      detail: 'No trading wallet exists',
      action: 'Create a wallet on the Wallet page',
    };
  }
  if (!wallet.verified_at) {
    return {
      key: 'wallet',
      label: 'Verified trading wallet',
      met: false,
      detail: 'Wallet exists but its control has not been proven',
      action: 'Sign the verification challenge on the Wallet page',
    };
  }
  return {
    key: 'wallet',
    label: 'Verified trading wallet',
    met: true,
    detail: `Control verified ${wallet.verified_at.slice(0, 10)}`,
    action: 'Nothing to do',
  };
}

function ownerGate(wallet: WalletRow | undefined, db: Db): LiveGate {
  const auth = latestAuthorization(db);
  if (!auth) {
    return {
      key: 'owner',
      label: 'Owner authorization',
      met: false,
      detail: 'Live mode has not been authorized',
      action: 'Type the authorization phrase in Settings',
    };
  }
  if (auth.phrase !== LIVE_AUTHORIZATION_PHRASE) {
    return {
      key: 'owner',
      label: 'Owner authorization',
      met: false,
      detail: 'Stored authorization does not match the required phrase',
      action: 'Authorize again in Settings',
    };
  }
  if (!wallet || auth.wallet_address !== wallet.address) {
    return {
      key: 'owner',
      label: 'Owner authorization',
      met: false,
      detail: 'Authorization was given for a different wallet',
      action: 'Authorize the current wallet in Settings',
    };
  }
  return {
    key: 'owner',
    label: 'Owner authorization',
    met: true,
    detail: `Authorized ${auth.authorized_at.slice(0, 10)}`,
    action: 'Nothing to do',
  };
}

export function evaluateLiveGates(db: Db, options: GateOptions = {}): LiveGateReport {
  const now = options.now ?? new Date();
  const periodDays = options.paperPeriodDays ?? PAPER_PERIOD_DAYS;
  const minTrades = options.minPaperTrades ?? MIN_PAPER_TRADES;
  const wallet = activeWallet(db);
  const gates = [securityGate(db, now), paperGate(db, now, periodDays, minTrades), walletGate(wallet), ownerGate(wallet, db)];
  const missing = gates.filter((gate) => !gate.met).map((gate) => gate.key);
  return {
    allMet: missing.length === 0,
    evaluatedAt: now.toISOString(),
    walletAddress: wallet?.address ?? null,
    gates,
    missing,
  };
}

export class LiveGateError extends Error {
  constructor(readonly report: LiveGateReport) {
    super(`Live mode is locked: ${report.gates.filter((g) => !g.met).map((g) => g.label).join(', ')}`);
    this.name = 'LiveGateError';
  }
}

/** Throws unless every gate is met right now. The executor calls this before every live order. */
export function assertLiveAllowed(db: Db, options: GateOptions = {}): LiveGateReport {
  const report = evaluateLiveGates(db, options);
  if (!report.allMet) throw new LiveGateError(report);
  return report;
}
