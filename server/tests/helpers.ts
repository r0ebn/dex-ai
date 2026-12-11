import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import express, { type Express } from 'express';
import { openDb, type Db } from '../src/db/client.js';
import { createApp, type AppOptions } from '../src/app.js';
import { OWNER_COOKIE, hasOwnerPassphrase, issueOwnerSession, setOwnerPassphrase } from '../src/auth/owner.js';
import { SETUP_TOKEN_HEADER } from '../src/api/auth.js';
import { bootstrapSetupToken } from '../src/auth/setup-token.js';
import { DEFAULT_SETTINGS, getSettings, setSetting } from '../src/db/seed.js';
import { activeSessionId, startPaperSession } from '../src/trading/paper-session.js';
import type { Logger } from '../src/lib/logger.js';
import type { JupiterClient, SwapQuote } from '../src/execution/jupiter.js';

export const MINT = 'So11111111111111111111111111111111111111112';
export const PAIR = 'pair-test-1';

export function makeDb(overrides: Record<string, unknown> = {}): Db {
  const db = openDb({ path: ':memory:' });
  configure(db, overrides);
  seedDecisions(db, 30);
  return db;
}

/**
 * positions.decision_id is a real foreign key. Tests that do not run a full scan need the
 * decision rows a scan would have written, so ids 1..n exist up front.
 */
export function seedDecisions(db: Db, count = 10, mint = MINT): void {
  const at = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO ai_decisions (id, created_at, token_mint, action, status, reasoning, model_version, symbol, strategy_key)
     VALUES (?, ?, ?, 'BUY', 'approved', 'test fixture', 'test', 'TEST', 'momentum')`,
  );
  for (let id = 1; id <= count; id += 1) {
    const existing = db.prepare('SELECT id FROM ai_decisions WHERE id = ?').get(id);
    if (!existing) stmt.run(id, at, mint);
  }
}

export function makeFileDb(overrides: Record<string, unknown> = {}): { db: Db; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexai-test-'));
  const file = path.join(dir, 'trader.db');
  const db = openDb({ path: file });
  configure(db, overrides);
  seedDecisions(db, 30);
  return {
    db,
    file,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function configure(db: Db, overrides: Record<string, unknown> = {}): void {
  for (const [key, value] of Object.entries({ ...DEFAULT_SETTINGS, ...overrides })) {
    if (key in DEFAULT_SETTINGS) setSetting(db, key, value);
  }
  // The paper run is owner-started in production. Fixtures assume an active run, so give them a
  // session at the configured capital (tests that need the stopped state stop it explicitly).
  if (!('paper_trading_state' in overrides) && activeSessionId(db) === null) {
    startPaperSession(db, { startingEquityUsd: Number(getSettings(db).total_capital_usd ?? 1000) });
  }
  // Test-only compatibility for legacy fixtures that directly mutate portfolio/insert unscoped trades.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS test_sync_portfolio_to_active_session
    AFTER UPDATE OF starting_capital_usd, cash_usd, reserved_usd, realized_pnl_usd, fees_paid_usd, high_water_usd
    ON portfolio WHEN NEW.mode = 'paper' AND EXISTS (SELECT 1 FROM paper_sessions WHERE status = 'running')
    BEGIN
      UPDATE paper_session_ledgers SET starting_capital_usd=NEW.starting_capital_usd, cash_usd=NEW.cash_usd,
        reserved_usd=NEW.reserved_usd, realized_pnl_usd=NEW.realized_pnl_usd, fees_paid_usd=NEW.fees_paid_usd,
        high_water_usd=NEW.high_water_usd, updated_at=NEW.updated_at
      WHERE session_id=(SELECT id FROM paper_sessions WHERE status='running' LIMIT 1);
    END;
    CREATE TRIGGER IF NOT EXISTS test_attribute_legacy_trade_to_active_session
    AFTER INSERT ON trades WHEN NEW.mode='paper' AND NEW.session_id IS NULL
      AND EXISTS (SELECT 1 FROM paper_sessions WHERE status='running')
    BEGIN
      UPDATE trades SET session_id=(SELECT id FROM paper_sessions WHERE status='running' LIMIT 1) WHERE id=NEW.id;
    END;
  `);
}

export const settingsOf = (db: Db): Record<string, unknown> => getSettings(db);

/** The passphrase the test owner uses. Long enough to satisfy the 12-character policy. */
export const OWNER_PASSPHRASE = 'test-owner-passphrase-2026';

/**
 * Creates the owner credential (if absent) and a real session row, returning the cookie and CSRF
 * header a browser would hold. The session is validated by the real middleware on every request.
 */
export function ownerCredentials(db: Db, now = new Date()): { cookie: string; csrf: string; token: string } {
  if (!hasOwnerPassphrase(db)) setOwnerPassphrase(db, OWNER_PASSPHRASE, now);
  const issued = issueOwnerSession(db, { ip: '127.0.0.1', userAgent: 'vitest', now });
  return { cookie: `${OWNER_COOKIE}=${issued.token}`, csrf: issued.session.csrfToken, token: issued.token };
}

/**
 * The app as an authenticated owner sees it: the existing suites keep their request code, while the
 * owner gate still runs and verifies the session against the database on every call.
 */
export function authedApp(options: AppOptions): Express {
  // Sign-in is off by default in the product; these suites exercise the optional gate on purpose.
  const app = createApp({ ownerAuth: true, ...options });
  const { cookie, csrf } = ownerCredentials(options.db);
  const wrapper = express();
  wrapper.disable('x-powered-by');
  wrapper.use((req, _res, next) => {
    if (req.headers.cookie === undefined) req.headers.cookie = cookie;
    if (req.headers['x-csrf-token'] === undefined) req.headers['x-csrf-token'] = csrf;
    next();
  });
  wrapper.use(app);
  return wrapper;
}

export const quietLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** A fresh one-time setup token, generated the way boot does. */
export const newSetupToken = (): string => randomBytes(24).toString('hex');

/** Arms first-run setup the way boot does when OWNER_SETUP_TOKEN is set. No file is written. */
export function armSetupToken(db: Db, token = newSetupToken(), dbPath?: string, now = new Date()): string {
  bootstrapSetupToken({ db, logger: quietLogger, dbPath, envToken: token, now: () => now });
  return token;
}

/** Completes first-run setup with a valid setup token and returns the owner session response. */
export async function setupOwner(
  app: Express,
  db: Db,
  passphrase = OWNER_PASSPHRASE,
  token = newSetupToken(),
): Promise<request.Response> {
  armSetupToken(db, token);
  return request(app).post('/api/auth/setup').set(SETUP_TOKEN_HEADER, token).send({ passphrase }).expect(201);
}

export function fakeQuoteClient(outAmount = '75000000000', impactPct = 0.05): JupiterClient & { calls: () => number } {
  let calls = 0;
  let lastError: string | null = null;
  return {
    calls: () => calls,
    lastError: () => lastError,
    async quote(): Promise<SwapQuote | null> {
      calls += 1;
      if (outAmount === 'none') {
        lastError = 'no route';
        return null;
      }
      return {
        inputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        outputMint: MINT,
        inAmount: '75000000',
        outAmount,
        priceImpactPct: impactPct,
        slippageBps: 100,
        routeLabels: ['Raydium'],
        quotedAt: new Date().toISOString(),
        source: 'jupiter',
      };
    },
  };
}

export function insertSnapshot(
  db: Db,
  opts: { mint?: string; price: number; liquidity?: number | null; chgH1?: number | null; chgM5?: number | null; at?: string },
): void {
  db.prepare(
    `INSERT INTO market_snapshots (pair_address, token_mint, captured_at, price_usd, liquidity_usd, chg_m5_pct, chg_h1_pct)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    PAIR,
    opts.mint ?? MINT,
    opts.at ?? new Date().toISOString(),
    opts.price,
    opts.liquidity ?? 100_000,
    opts.chgM5 ?? 0,
    opts.chgH1 ?? 0,
  );
}

export function portfolioRow(db: Db) {
  const sessionId = activeSessionId(db);
  if (sessionId) return db.prepare(`SELECT starting_capital_usd, cash_usd, realized_pnl_usd, fees_paid_usd, high_water_usd
    FROM paper_session_ledgers WHERE session_id = ?`).get(sessionId) as {
      starting_capital_usd: number; cash_usd: number; realized_pnl_usd: number;
      fees_paid_usd: number; high_water_usd: number;
    };
  return db.prepare(`SELECT * FROM portfolio WHERE mode = 'paper'`).get() as {
    starting_capital_usd: number; cash_usd: number; realized_pnl_usd: number;
    fees_paid_usd: number; high_water_usd: number;
  };
}

export function openCostBasis(db: Db): number {
  const sessionId = activeSessionId(db);
  const row = sessionId
    ? db.prepare(`SELECT COALESCE(SUM(cost_basis_usd), 0) AS basis FROM positions
        WHERE state='open' AND mode='paper' AND session_id=?`).get(sessionId) as { basis: number }
    : db.prepare(`SELECT COALESCE(SUM(cost_basis_usd), 0) AS basis FROM positions
        WHERE state='open' AND mode='paper' AND session_id IS NULL`).get() as { basis: number };
  return Math.round(row.basis * 100) / 100;
}

/** The accounting invariant: cash + open cost basis == starting capital + realized P&L. */
export function assertLedgerInvariant(db: Db): void {
  const p = portfolioRow(db);
  const lhs = Math.round((p.cash_usd + openCostBasis(db)) * 100) / 100;
  const rhs = Math.round((p.starting_capital_usd + p.realized_pnl_usd) * 100) / 100;
  if (Math.abs(lhs - rhs) > 0.011) {
    throw new Error(`ledger invariant broken: cash+basis=${lhs} vs starting+realized=${rhs}`);
  }
}
