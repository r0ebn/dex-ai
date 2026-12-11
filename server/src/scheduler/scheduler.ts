import type { Db } from '../db/client.js';
import { getSettings } from '../db/seed.js';
import type { Logger } from '../lib/logger.js';
import type { DexScreenerClient } from '../market-data/dexscreener.js';
import { runScan, isScanning, type ChartAnnotator } from '../scanner/scanner.js';
import { managePositions, type MarketMark } from '../positions/lifecycle.js';
import { snapshotEquity, rollupDaily } from '../portfolio/accounting.js';
import { evaluateBreakers } from '../safety/breakers.js';
import type { TelegramNotifier } from '../telegram/messages.js';
import { buildDailyRecap, markRecapSent, recapDue } from '../notifications/recap.js';
import { calendarDay } from '../lib/timezone.js';
import type { ExitReason } from '../positions/lifecycle.js';
import { runP6Tick } from '../strategies/p6.js';
import { analyseBehaviour } from '../scanner/behavior.js';
import { normalizePair } from '../market-data/normalize.js';
import { getPriceSource, type PriceSource } from '../market-data/price-source.js';
import type { LiveEngine } from '../execution/live-engine.js';
import { activeLiveSession } from '../trading/live-session.js';

/** The reason a position was closed, in the words a notification reader expects. */
export function exitLabel(reason: ExitReason | string): string {
  switch (reason) {
    case 'take_profit':
      return 'TAKE-PROFIT';
    case 'stop_loss':
      return 'STOP-LOSS';
    case 'trailing_stop':
      return 'TRAILING-STOP';
    case 'momentum_reversal':
      return 'MOMENTUM-EXIT';
    default:
      return String(reason).replace(/_/g, '-').toUpperCase();
  }
}

/**
 * Whether a degraded run should be announced. True on the 1st, 2nd, 4th, 8th … consecutive
 * failure, so a broken scan is reported at once and the remaining alerts thin out geometrically
 * instead of repeating on every run.
 */
export function shouldAnnounceFailure(failures: number): boolean {
  return failures > 0 && (failures & (failures - 1)) === 0;
}

export interface Scheduler {
  start(): void;
  stop(): void;
  /** Re-arm the timer from the current interval setting. Never triggers a scan. */
  reschedule(): void;
  readonly running: boolean;
}

export interface SchedulerState {
  nextScanAt: string | null;
}

/** The scheduler publishes its next tick in job_state so the API can serve it without a handle. */
export function readSchedulerState(db: Db): SchedulerState {
  const row = db.prepare(`SELECT value_json FROM job_state WHERE key = 'scheduler'`).get() as
    | { value_json: string }
    | undefined;
  if (!row) return { nextScanAt: null };
  try {
    const parsed = JSON.parse(row.value_json) as { nextScanAt?: string | null };
    return { nextScanAt: typeof parsed.nextScanAt === 'string' ? parsed.nextScanAt : null };
  } catch {
    return { nextScanAt: null };
  }
}

/**
 * Interval scanner. Job state lives in SQLite (job_state), so a restart resumes from the
 * last known scan instead of trusting in-process memory.
 *
 * Each tick runs scan → manage open positions → circuit-breaker evaluation → record an equity
 * snapshot. Exit management runs even when scanning is paused or fails, so a pause cannot trap
 * capital; breakers only stop new risk.
 */
export function createScheduler({
  db,
  market,
  logger,
  telegram,
  chart,
  prices,
  liveEngine,
}: {
  db: Db;
  market: DexScreenerClient;
  logger: Logger;
  telegram?: TelegramNotifier;
  /** Chart Intelligence annotator (optional; annotates, never approves). */
  chart?: ChartAnnotator | null;
  /** Primary price source for position marks; `null` keeps DexScreener marks (tests). */
  prices?: PriceSource | null;
  /** Real-money loop; absent means a live session can never execute (tests, safety). */
  liveEngine?: LiveEngine;
}): Scheduler {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running = false;
  let scanFailures = 0;
  let markTimer: NodeJS.Timeout | null = null;
  let markRefreshRunning = false;
  let positionManagementRunning = false;
  let recapTimer: NodeJS.Timeout | null = null;
  let p6Timer: NodeJS.Timeout | null = null;

  // Mark-only refresh: updates displayed prices, never evaluates exits or places orders.
  const refreshPositionMarks = async () => {
    if (markRefreshRunning) return;
    markRefreshRunning = true;
    try {
      const open = db.prepare(
        `SELECT id, token_mint, pair_address FROM positions
         WHERE state = 'open' AND mode IN ('paper', 'live')`,
      ).all() as { id: number; token_mint: string; pair_address: string }[];

      if (open.length === 0) return;

      const mints = [...new Set(open.map((p) => p.token_mint))];
      const pairs = await market.pairsForMints(mints);
      // Jupiter prices the marks; DexScreener still supplies liquidity and the behaviour
      // windows, and its fresh price is the labelled fallback per mint. One batched call,
      // 15 s client cache, shared request gate — a 10 s refresh loop stays inside the
      // keyless limit.
      const priceSource = prices === undefined ? getPriceSource() : prices;
      const capturedAt = new Date().toISOString();
      const freshDex = new Map<string, { priceUsd: number | null; at: string }>();
      for (const pos of open) {
        const pair = pairs.find(
          (c) => c.chainId === 'solana' && c.baseToken.address === pos.token_mint && c.pairAddress === pos.pair_address,
        );
        const value = pair ? Number(pair.priceUsd) : NaN;
        if (Number.isFinite(value) && value > 0) freshDex.set(pos.token_mint, { priceUsd: value, at: capturedAt });
      }
      const resolved = priceSource ? await priceSource.prices(mints, freshDex).catch(() => new Map()) : new Map();
      const update = db.prepare(
        `UPDATE positions
         SET last_price = ?, last_checked_at = ?,
             last_liquidity_usd = COALESCE(?, last_liquidity_usd)
         WHERE id = ? AND token_mint = ? AND pair_address = ?
           AND state = 'open' AND mode IN ('paper', 'live')`,
      );
      const at = new Date().toISOString();
      const freshMarks = new Map<string, MarketMark>();
      const persist = db.transaction(() => {
        for (const pos of open) {
          const pair = pairs.find((candidate) =>
            candidate.chainId === 'solana' &&
            candidate.baseToken.address === pos.token_mint &&
            candidate.pairAddress === pos.pair_address
          );
          if (!pair) continue;
          const priced = resolved.get(pos.token_mint);
          const price = priced?.priceUsd ?? Number(pair.priceUsd);
          if (!Number.isFinite(price) || price <= 0) continue;
          const normalized = normalizePair(pair);
          const mark: MarketMark = {
            priceUsd: price,
            priceSource: priced?.source ?? 'dexscreener',
            liquidityUsd: pair.liquidity?.usd ?? null,
            chgM5Pct: normalized?.chgM5 ?? null,
            chgH1Pct: normalized?.chgH1 ?? null,
            capturedAt: at,
            // The same fresh observation carries the windows the behaviour
            // brake reads, so exits never wait for the next full scan.
            behaviour: normalized ? analyseBehaviour(normalized) : null,
          };
          freshMarks.set(pos.token_mint, mark);
          update.run(price, at, mark.liquidityUsd, pos.id, pos.token_mint, pos.pair_address);
        }
      });
      persist();
      if (freshMarks.size > 0) {
        await manage(freshMarks);
        await manageLive(freshMarks);
      }
    } catch (err) {
      logger.warn('portfolio', 'Independent price refresh failed', { error: String(err) });
    } finally {
      markRefreshRunning = false;
    }
  };

  const scheduleMarkRefresh = () => {
    if (stopped) return;
    if (markTimer) clearTimeout(markTimer);
    markTimer = setTimeout(async () => {
      markTimer = null;
      if (stopped) return;
      await refreshPositionMarks();
      scheduleMarkRefresh();
    }, 10_000);
    markTimer.unref?.();
  };

  const intervalMs = () => Math.max(30, Number(getSettings(db).scan_interval_seconds ?? 3600)) * 1000;

  const publishNextScan = (at: Date | null) => {
    try {
      db.prepare(
        `INSERT INTO job_state (key, value_json, updated_at) VALUES ('scheduler', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(JSON.stringify({ nextScanAt: at ? at.toISOString() : null }), new Date().toISOString());
    } catch (err) {
      logger.warn('scheduler', 'Could not persist next scan time', { error: String(err) });
    }
  };

  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
    publishNextScan(new Date(Date.now() + delayMs));
  };

  const notify = (kind: string, text: string) => {
    void telegram?.notify(kind, text);
  };

  // Daily recap (owner request): one Telegram summary per operator-local day from 21:00 onwards.
  // The due check is job_state-guarded in recap.ts, so this once-a-minute poll can never
  // send twice, even across restarts.
  const maybeSendRecap = () => {
    try {
      const now = new Date();
      if (!recapDue(db, now)) return;
      notify('recap', buildDailyRecap(db, now));
      markRecapSent(db, now);
      logger.info('scheduler', 'Daily recap sent', { day: calendarDay(now).dayKey });
    } catch (err) {
      logger.warn('scheduler', 'Daily recap failed', { error: String(err) });
    }
  };

  // P6 fast loop: every 50 seconds, but runP6Tick itself is a quiet skip
  // unless a session is running with P6 ticked, so the timer costs nothing
  // the rest of the time.
  const scheduleP6 = () => {
    if (stopped) return;
    if (p6Timer) clearTimeout(p6Timer);
    p6Timer = setTimeout(async () => {
      p6Timer = null;
      if (stopped) return;
      try {
        await runP6Tick({ db, market, logger, notify, liveBuy: liveEngine ? (c) => liveEngine.buy(c) : undefined });
      } catch (err) {
        logger.warn('p6', 'P6 loop error', { error: String(err) });
      }
      scheduleP6();
    }, 50_000);
    p6Timer.unref?.();
  };

  const scheduleRecapCheck = () => {
    if (stopped) return;
    if (recapTimer) clearTimeout(recapTimer);
    recapTimer = setTimeout(() => {
      recapTimer = null;
      if (stopped) return;
      maybeSendRecap();
      scheduleRecapCheck();
    }, 60_000);
    recapTimer.unref?.();
  };

  const manage = async (marks?: Map<string, MarketMark>) => {
    if (positionManagementRunning) return;
    positionManagementRunning = true;
    try {
      const result = await managePositions({ db, settings: getSettings(db), ...(marks ? { marks } : {}) });
      for (const exit of result.exits) {
        logger.info('portfolio', `Exit ${exit.reason} on ${exit.symbol ?? exit.mint}`, {
          positionId: exit.positionId,
          realizedPnlUsd: exit.result.realizedPnlUsd,
          detail: exit.detail,
        });
        const pnl = exit.result.realizedPnlUsd;
        notify(
          'exit',
          `SELL #${exit.positionId} ${exit.symbol ?? exit.mint.slice(0, 6)} — ${exitLabel(exit.reason)}` +
            `${pnl === null ? '' : `: ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`}` +
            `${exit.result.fillPrice === null ? '' : ` @ $${exit.result.fillPrice}`}`,
        );
      }
      if (result.errors.length) logger.error('portfolio', 'Position management errors', { errors: result.errors });
    } catch (err) {
      logger.error('portfolio', 'Position management failed', { error: String(err) });
    } finally {
      positionManagementRunning = false;
    }
  };

  // Live exits ride the same 10-second marks as paper; the engine itself is a
  // quiet no-op unless a live session is running with the wallet unlocked.
  const manageLive = async (marks?: Map<string, MarketMark>) => {
    if (!liveEngine || !activeLiveSession(db)) return;
    try {
      const result = await liveEngine.manageExits(marks);
      for (const e of result.errors) logger.warn('live', e);
    } catch (err) {
      logger.error('live', 'Live exit management failed', { error: String(err) });
    }
  };

  let lastLiveReconcile = 0;
  const maybeReconcileLive = async () => {
    if (!liveEngine || !activeLiveSession(db)) return;
    if (Date.now() - lastLiveReconcile < 5 * 60_000) return;
    lastLiveReconcile = Date.now();
    try {
      await liveEngine.reconcile('rhythm');
    } catch (err) {
      logger.warn('live', 'Live reconciliation failed; uncertain orders keep blocking retries', { error: String(err) });
    }
  };

  const evaluateSafety = () => {
    const evaluation = evaluateBreakers({ db, logger });
    for (const trip of evaluation.tripped) {
      notify('breaker', `CIRCUIT BREAKER ${trip.key.toUpperCase()}: ${trip.reason}. New buys are blocked.`);
    }
    for (const cleared of evaluation.autoClosed) {
      logger.info('safety', `Breaker ${cleared} auto-cleared after fresh data`);
      notify('recovery', `CIRCUIT BREAKER CLEARED: ${String(cleared).toUpperCase()}. New buys are allowed again.`);
    }
    return evaluation;
  };

  const tick = async () => {
    if (stopped) return;
    timer = null;
    publishNextScan(null);
    running = true;
    try {
      if (!isScanning()) {
        const result = await runScan({ db, market, logger, chart, notify, liveBuy: liveEngine ? (c) => liveEngine.buy(c) : undefined });
        if (result.skipped) {
          if (result.skipReason && !result.skipReason.startsWith('System paused')) {
            notify('scan', `Scan skipped: ${result.skipReason}`);
          }
        } else if (result.errors.length > 0) {
          scanFailures += 1;
          if (shouldAnnounceFailure(scanFailures)) {
            notify('scan', `Scan degraded (${scanFailures} in a row): ${result.errors.slice(0, 3).join('; ')}`);
          }
        } else {
          // Announce once that the scan broke, then say once that it recovered: a silent recovery
          // reads exactly like a scan that is still failing.
          if (scanFailures >= 1) {
            notify(
              'recovery',
              `Scan recovered after ${scanFailures} degraded ${scanFailures === 1 ? 'run' : 'runs'} · ` +
                `${result.priced}/${result.discovered} priced · ` +
                `${result.decisions.buy} buy / ${result.decisions.wait} wait / ${result.decisions.reject} reject`,
            );
          }
          scanFailures = 0;
        }
      }
    } catch (err) {
      logger.error('scheduler', 'Scheduled scan failed', { error: String(err) });
      scanFailures += 1;
      if (shouldAnnounceFailure(scanFailures)) {
        notify('scan', `Scan failed (${scanFailures} in a row): ${String(err)}`);
      }
    } finally {
      try {
        await manage();
        await manageLive();
        await maybeReconcileLive();
        evaluateSafety();
        snapshotEquity(db);
        rollupDaily(db);
      } catch (err) {
        logger.error('scheduler', 'Post-scan accounting failed', { error: String(err) });
      }
      running = false;
      schedule(intervalMs());
    }
  };

  return {
    start() {
      if (stopped) return;
      if (timer) return;
      logger.info('scheduler', 'Scanner scheduler started');
      void refreshPositionMarks();
      scheduleMarkRefresh();
      scheduleRecapCheck();
      scheduleP6();
      schedule(2_000);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (markTimer) clearTimeout(markTimer);
      markTimer = null;
      if (recapTimer) clearTimeout(recapTimer);
      recapTimer = null;
      if (p6Timer) clearTimeout(p6Timer);
      p6Timer = null;
      publishNextScan(null);
      logger.info('scheduler', 'Scanner scheduler stopped');
    },
    reschedule() {
      if (stopped || !timer) return;
      schedule(intervalMs());
    },
    get running() {
      return running;
    },
  };
}
