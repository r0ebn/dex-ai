import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { getSettings, SETTING_KEYS, setSetting, DEFAULT_SETTINGS } from '../db/seed.js';
import type { Logger } from '../lib/logger.js';
import type { DexScreenerClient } from '../market-data/dexscreener.js';
import { runScan, readJobState, isScanning, type ChartAnnotator } from '../scanner/scanner.js';
import { readSchedulerState } from '../scheduler/scheduler.js';
import {
  getToken,
  listDecisions,
  listLogs,
  listRiskEvents,
  listSnapshots,
  listTokens,
  overview,
  statusPayload,
} from './repo.js';
import { listPositions, listTrades, performancePayload, portfolioPayload } from './portfolio.js';
import { executePaperSell } from '../execution/paper.js';
import { markPriceFor } from '../positions/lifecycle.js';
import { activeLiveSession } from '../trading/live-session.js';
import type { LiveEngine } from '../execution/live-engine.js';
import { audit, rateLimit } from '../lib/security.js';
import {
  DEFAULT_SCAN_INTERVAL_SECONDS,
  PaperControlError,
  SUPPORTED_SCAN_INTERVALS,
  listPaperSessions,
  paperRunState,
  paperSessionSummary,
  paperStatePayload,
  scanIntervalSeconds,
  setScanInterval,
  startPaperSession,
  stopPaperTrading,
} from '../trading/paper-session.js';
import { DEFAULT_STRATEGY_KEYS, paperStrategyOptions, PaperStrategySelectionError } from '../strategies/paper-compat.js';
import { DEFAULT_TICKET_SETTINGS, StrategySettingsError, strategyAllocation } from '../trading/session-strategies.js';
import { API_VERSION } from '../version.js';

export interface ApiDeps {
  db: Db;
  market: DexScreenerClient;
  logger: Logger;
  /** Chart Intelligence annotator (optional; annotates, never approves). */
  chart?: ChartAnnotator | null;
  /** Re-arms the scheduler after an interval change; absent in tests that do not run one. */
  reschedule?: () => void;
  liveEngine?: LiveEngine;
}

const numericKeys: Record<string, { min: number; max: number; int?: boolean }> = {
  total_capital_usd: { min: 0, max: 10_000_000 },
  reserve_capital_usd: { min: 0, max: 10_000_000 },
  max_position_usd: { min: 1, max: 1_000_000 },
  max_position_pct: { min: 0.5, max: 100 },
  max_open_positions: { min: 1, max: 50, int: true },
  max_portfolio_exposure_pct: { min: 1, max: 100 },
  daily_loss_limit_usd: { min: 1, max: 1_000_000 },
  max_drawdown_pct: { min: 1, max: 100 },
  min_sol_reserve: { min: 0, max: 1000 },
  max_slippage_bps: { min: 10, max: 1000, int: true },
  max_price_impact_pct: { min: 0.1, max: 25 },
  swap_fee_bps: { min: 0, max: 500 },
  priority_fee_usd: { min: 0, max: 50 },
  min_liquidity_usd: { min: 1000, max: 100_000_000 },
  min_volume_h24_usd: { min: 0, max: 1_000_000_000 },
  buy_score_threshold: { min: 50, max: 100 },
  watch_score_threshold: { min: 30, max: 100 },
  min_score_coverage: { min: 0.3, max: 1 },
  min_net_edge_pct: { min: 0, max: 50 },
  take_profit_pct: { min: 1, max: 1000 },
  stop_loss_pct: { min: 0.5, max: 90 },
  trailing_stop_pct: { min: 0.5, max: 90 },
  max_position_age_minutes: { min: 5, max: 10080, int: true },
  liquidity_drop_exit_pct: { min: 10, max: 99 },
  momentum_reversal_pct: { min: -99, max: -1 },
  scan_interval_seconds: { min: 30, max: 14_400, int: true },
  scan_max_tokens: { min: 1, max: 120, int: true },
  max_pair_age_days: { min: 0.01, max: 3650 },
  paper_starting_equity_usd: { min: 1, max: 1_000_000 },
};

const patchSchema = z.record(z.string(), z.unknown());

export function createRouter({ db, market, logger, chart, reschedule, liveEngine }: ApiDeps): express.Router {
  const router = express.Router();
  const scanLimit = rateLimit({ name: 'scan', windowMs: 60_000, max: 6 });
  const settingsLimit = rateLimit({ name: 'settings-write', windowMs: 60_000, max: 30 });

  // Liveness: the process is up and serving. It does NOT touch the database, so a slow or locked
  // disk cannot make a supervision probe restart a healthy process mid-request.
  router.get('/health', (_req, res) => {
    res.status(200).json({ ok: true, uptimeSeconds: Math.round(process.uptime()), version: API_VERSION });
  });

  // Readiness: everything a request needs is usable. A failing dependency answers 503 with the
  // name of the dependency, so the caller can tell "API down" from "database unavailable".
  router.get('/ready', (_req, res) => {
    const checks: Record<string, 'ok' | 'error'> = {};
    let ready = true;
    try {
      db.prepare('SELECT 1').get();
      checks.database = 'ok';
    } catch (err) {
      checks.database = 'error';
      ready = false;
      logger.error('api', 'Readiness check failed', { dependency: 'database', error: String(err) });
    }
    res.status(ready ? 200 : 503).json({
      ready,
      checks,
      tradingMode: (() => {
        try {
          return getSettings(db).trading_mode;
        } catch {
          return null;
        }
      })(),
      uptimeSeconds: Math.round(process.uptime()),
      version: API_VERSION,
    });
  });

  router.get('/status', (_req, res) => {
    res.json(statusPayload(db));
  });

  router.get('/overview', (_req, res) => {
    res.json(overview(db));
  });

  router.get('/market/tokens', (req, res) => {
    const q = req.query;
    const num = (v: unknown) => (typeof v === 'string' && v !== '' ? Number(v) : undefined);
    const result = listTokens(db, {
      limit: num(q.limit),
      offset: num(q.offset),
      minScore: num(q.minScore),
      risk: typeof q.risk === 'string' ? q.risk.toUpperCase() : undefined,
      action: typeof q.action === 'string' ? q.action.toUpperCase() : undefined,
      band: typeof q.band === 'string' ? q.band : undefined,
      search: typeof q.search === 'string' ? q.search : undefined,
      includeStale: q.stale === '1' || q.stale === 'true',
      sort: (['score', 'liquidity', 'volume', 'recent'] as const).includes(q.sort as never)
        ? (q.sort as 'score' | 'liquidity' | 'volume' | 'recent')
        : 'score',
    });
    res.json(result);
  });

  router.get('/market/tokens/:mint', (req, res) => {
    const detail = getToken(db, req.params.mint!);
    if (!detail) {
      res.status(404).json({ error: 'not_found', message: 'Token has not been scanned yet' });
      return;
    }
    res.json(detail);
  });

  router.get('/market/snapshots', (req, res) => {
    const mint = typeof req.query.mint === 'string' ? req.query.mint : undefined;
    const pair = typeof req.query.pair === 'string' ? req.query.pair : undefined;
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 200;
    if (!mint && !pair) {
      res.status(400).json({ error: 'bad_request', message: 'mint or pair query parameter is required' });
      return;
    }
    res.json({ items: listSnapshots(db, { mint, pair, limit }) });
  });

  router.get('/decisions', (req, res) => {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    res.json({
      items: listDecisions(db, {
        limit,
        action: typeof req.query.action === 'string' ? req.query.action.toUpperCase() : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        mint: typeof req.query.mint === 'string' ? req.query.mint : undefined,
      }),
    });
  });

  router.get('/risk/events', (req, res) => {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    res.json({ items: listRiskEvents(db, limit) });
  });

  router.get('/logs', (req, res) => {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
    const level = typeof req.query.level === 'string' ? req.query.level : undefined;
    res.json({ items: listLogs(db, Math.min(limit, 300), level) });
  });

  router.get('/settings', (_req, res) => {
    const settings = getSettings(db);
    res.json({ settings, defaults: DEFAULT_SETTINGS, editable: SETTING_KEYS.filter((k) => k !== 'live_trading_enabled' && k !== 'trading_mode' && (k in numericKeys || typeof DEFAULT_SETTINGS[k] === 'boolean' || k === 'chart_gate')) });
  });

  router.patch('/settings', settingsLimit, (req, res) => {
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'Body must be a JSON object of setting keys' });
      return;
    }
    const body = parsed.data;
    const errors: string[] = [];
    const accepted: Record<string, unknown> = {};

    // Mode is the big switch (POST /mode) and live is a session (POST /live/start);
    // neither is a settings field any more, so no stale form can flip real money.
    if ('live_trading_enabled' in body || 'trading_mode' in body) {
      errors.push('trading_mode/live_trading_enabled: use POST /mode for the switch and POST /live/start for a live session');
    }

    for (const [key, raw] of Object.entries(body)) {
      if (!SETTING_KEYS.includes(key)) {
        errors.push(`${key}: unknown setting`);
        continue;
      }
      if (key === 'live_trading_enabled' || key === 'trading_mode') {
        continue;
      }
      if (key === 'paper_trading_state') {
        errors.push('paper_trading_state: use POST /paper/start or POST /paper/stop');
        continue;
      }
      if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
        if (typeof raw !== 'boolean') {
          errors.push(`${key}: expected boolean`);
          continue;
        }
        accepted[key] = raw;
        continue;
      }
      if (typeof DEFAULT_SETTINGS[key] === 'string') {
        if (typeof raw !== 'string') {
          errors.push(`${key}: expected string`);
          continue;
        }
        if (key === 'chart_gate' && !['off', 'annotate', 'block'].includes(raw)) {
          errors.push('chart_gate: expected off, annotate or block');
          continue;
        }
        accepted[key] = raw;
        continue;
      }
      const range = numericKeys[key];
      const value = typeof raw === 'string' ? Number(raw) : raw;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${key}: expected a finite number`);
        continue;
      }
      if (range && (value < range.min || value > range.max)) {
        errors.push(`${key}: must be between ${range.min} and ${range.max}`);
        continue;
      }
      if (range?.int && !Number.isInteger(value)) {
        errors.push(`${key}: expected an integer`);
        continue;
      }
      if (key === 'scan_interval_seconds' && !(SUPPORTED_SCAN_INTERVALS as readonly number[]).includes(value)) {
        errors.push(`scan_interval_seconds: expected one of ${SUPPORTED_SCAN_INTERVALS.join(', ')}`);
        continue;
      }
      accepted[key] = value;
    }

    const merged = { ...getSettings(db), ...accepted };
    const consistency: string[] = [];
    if (Number(merged.reserve_capital_usd) > Number(merged.total_capital_usd)) {
      consistency.push('reserve_capital_usd cannot exceed total_capital_usd');
    }
    if (Number(merged.max_position_usd) > Number(merged.total_capital_usd)) {
      consistency.push('max_position_usd cannot exceed total_capital_usd');
    }
    if (Number(merged.watch_score_threshold) >= Number(merged.buy_score_threshold)) {
      consistency.push('watch_score_threshold must be below buy_score_threshold');
    }
    if (Number(merged.max_portfolio_exposure_pct) > 100) {
      consistency.push('max_portfolio_exposure_pct cannot exceed 100');
    }

    if (Object.keys(accepted).length > 0 && consistency.length === 0) {
      const write = db.transaction(() => {
        for (const [key, value] of Object.entries(accepted)) setSetting(db, key, value);
      });
      write();
      if ('scan_interval_seconds' in accepted) reschedule?.();
      logger.info('settings', `Settings updated: ${Object.keys(accepted).join(', ')}`);
      audit(db, 'Settings updated', { keys: Object.keys(accepted), ip: req.ip ?? null });
    }

    const allErrors = [...errors, ...consistency];
    if (allErrors.length) {
      res.status(400).json({ error: 'invalid_settings', messages: allErrors, applied: Object.keys(accepted).length ? accepted : {} });
      return;
    }
    res.json({ ok: true, settings: getSettings(db) });
  });

  router.post('/scan', scanLimit, async (_req, res) => {
    if (isScanning()) {
      res.status(202).json({ accepted: false, message: 'A scan is already running' });
      return;
    }
    try {
      const result = await runScan({ db, market, logger, chart, liveBuy: liveEngine ? (c) => liveEngine.buy(c) : undefined });
      res.json({
        accepted: true,
        skipped: result.skipped,
        skipReason: result.skipReason,
        discovered: result.discovered,
        priced: result.priced,
        scored: result.scored,
        decisions: result.decisions,
        executed: result.executed,
        holders: result.holders ?? null,
        blocked: result.blocked,
        errors: result.errors,
        finishedAt: result.finishedAt,
      });
    } catch (err) {
      logger.error('api', 'Manual scan failed', { error: String(err) });
      res.status(502).json({ error: 'scan_failed', message: String(err) });
    }
  });

  router.get('/scanner/state', (_req, res) => {
    const schedule = readSchedulerState(db);
    res.json({
      scanning: isScanning(),
      state: readJobState(db),
      scanIntervalSeconds: scanIntervalSeconds(db),
      nextScanAt: schedule.nextScanAt,
    });
  });

  router.get('/scanner/schedule', (_req, res) => {
    res.json({
      scanIntervalSeconds: scanIntervalSeconds(db),
      supported: SUPPORTED_SCAN_INTERVALS,
      default: DEFAULT_SCAN_INTERVAL_SECONDS,
      nextScanAt: readSchedulerState(db).nextScanAt,
    });
  });

  router.patch('/scanner/schedule', (req, res) => {
    const parsed = z.object({ scan_interval_seconds: z.number().int() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'Body must be { scan_interval_seconds: number }' });
      return;
    }
    try {
      setScanInterval(db, parsed.data.scan_interval_seconds);
    } catch (err) {
      if (err instanceof PaperControlError) {
        res.status(err.status).json({ error: err.code, message: err.message, supported: SUPPORTED_SCAN_INTERVALS });
        return;
      }
      throw err;
    }
    reschedule?.();
    logger.info('scanner', 'Scan interval changed', { scanIntervalSeconds: parsed.data.scan_interval_seconds });
    res.json({
      ok: true,
      scanIntervalSeconds: parsed.data.scan_interval_seconds,
      nextScanAt: readSchedulerState(db).nextScanAt,
    });
  });

  // --- Paper run control ---------------------------------------------------
  router.get('/paper/state', (_req, res) => {
    res.json({ ...paperStatePayload(db), sessions: listPaperSessions(db, 10).map(paperSessionSummary) });
  });

  // Strategies offered for a paper session, each with its audit verdict. Paper compatibility is
  // decided by whether a live signal path exists, not by whether the backtest can replay it.
  router.get('/paper/strategies', (_req, res) => {
    const settings = getSettings(db);
    const options = paperStrategyOptions(db);
    const selectable = options.filter((o) => o.selectable).map((o) => ({ key: o.key, name: o.name, version: o.version }));
    const starting = Number(settings.paper_starting_equity_usd ?? 100);
    // Preview the budgets a $100 session would actually get: starting opens the session by scaling
    // the capital policy to the bankroll, so the reserve is a ratio of it, not the raw setting.
    const total = Number(settings.total_capital_usd ?? 0);
    const reserveRatio = total > 0 ? Number(settings.reserve_capital_usd ?? 0) / total : 0;
    const previewSettings = {
      total_capital_usd: starting,
      reserve_capital_usd: Math.round(starting * reserveRatio * 100) / 100,
    };
    res.json({
      items: options,
      defaults: DEFAULT_STRATEGY_KEYS.filter((k) => selectable.some((s) => s.key === k)),
      allocationPreview: strategyAllocation(selectable, previewSettings),
      startingEquityUsd: starting,
      scanIntervalSeconds: Number(settings.scan_interval_seconds ?? 0),
      risk: {
        max_position_usd: Number(settings.max_position_usd ?? 0),
        max_open_positions: Number(settings.max_open_positions ?? 0),
        reserve_capital_usd: Number(settings.reserve_capital_usd ?? 0),
        max_slippage_bps: Number(settings.max_slippage_bps ?? 0),
        daily_loss_limit_usd: Number(settings.daily_loss_limit_usd ?? 0),
      },
      ticketDefaults: DEFAULT_TICKET_SETTINGS,
      liveTradingEnabled: settings.live_trading_enabled === true,
      simulatedOnly: true,
    });
  });

  router.post('/paper/start', (req, res) => {
    const parsed = z
      .object({
        startingEquityUsd: z.number().positive().max(1_000_000).optional(),
        strategyKeys: z.array(z.string().min(1)).max(20).optional(),
        // DEX AI 2.0 ticket: per-strategy settings, every field optional over
        // 20/10/10/5/$20. Ranges are enforced in resolveTicketSettings so the
        // error names the exact field; unknown keys/fields refuse the start.
        strategySettings: z
          .record(
            z.string().min(1).max(40),
            z.object({
              takeProfitPct: z.number().optional(),
              stopLossPct: z.number().optional(),
              trailingPct: z.number().optional(),
              maxPositions: z.number().optional(),
              sizeUsd: z.number().optional(),
            }).strict(),
          )
          .optional(),
        note: z.string().max(500).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', messages: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    if (activeLiveSession(db)) {
      res.status(409).json({ error: 'live_running', message: 'A live session is running with real money. Stop it first — paper and live never run at the same time.' });
      return;
    }
    try {
      setSetting(db, 'trading_mode', 'paper');
      const result = startPaperSession(db, {
        startingEquityUsd: parsed.data.startingEquityUsd,
        strategyKeys: parsed.data.strategyKeys,
        ...(parsed.data.strategySettings !== undefined ? { strategySettings: parsed.data.strategySettings } : {}),
        note: parsed.data.note ?? null,
        actor: 'owner',
      });
      res.status(201).json({ ok: true, ...result, state: paperStatePayload(db) });
    } catch (err) {
      if (err instanceof PaperControlError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof StrategySettingsError) {
        res.status(400).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof PaperStrategySelectionError) {
        res.status(400).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
  });

  router.post('/paper/stop', (_req, res) => {
    const result = stopPaperTrading(db, { actor: 'owner', reason: 'owner_stop' });
    res.json({ ok: true, ...result, state: paperStatePayload(db) });
  });

  router.get('/paper/sessions', (req, res) => {
    const limit = Number(req.query.limit ?? 20);
    res.json({ items: listPaperSessions(db, Number.isFinite(limit) ? limit : 20).map(paperSessionSummary) });
  });

  // --- Paper portfolio -----------------------------------------------------
  router.get('/portfolio', (_req, res) => {
    res.json(portfolioPayload(db));
  });

  router.get('/positions', (req, res) => {
    const state = String(req.query.state ?? 'open');
    const limit = Number(req.query.limit ?? 100);
    res.json(listPositions(db, { state, limit: Number.isFinite(limit) ? limit : 100 }));
  });

  router.post('/positions/:id/close', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'bad_request', message: 'position id must be a positive integer' });
      return;
    }
    const position = db.prepare(`SELECT * FROM positions WHERE id = ? AND mode = 'paper'`).get(id) as
      | { id: number; token_mint: string; state: string; last_price: number | null; entry_price: number; last_liquidity_usd: number | null }
      | undefined;
    if (!position) {
      res.status(404).json({ error: 'not_found', message: 'Position not found' });
      return;
    }
    if (position.state !== 'open') {
      res.status(409).json({ error: 'position_closed', message: 'Position is already closed' });
      return;
    }
    const mark = markPriceFor(db, position.token_mint);
    const price = mark?.priceUsd ?? position.last_price ?? position.entry_price;
    const result = await executePaperSell(
      { db, settings: getSettings(db) },
      {
        positionId: id,
        reason: 'manual',
        markPrice: price,
        liquidityUsd: mark?.liquidityUsd ?? position.last_liquidity_usd,
        idempotencyKey: `paper:sell:${id}:manual`,
      },
    );
    if (!result.ok && !result.duplicate) {
      res.status(409).json({ error: 'close_failed', message: result.reason ?? 'Could not close position', result });
      return;
    }
    res.json({ ok: true, duplicate: result.duplicate, result });
  });

  router.get('/trades', (req, res) => {
    const limit = Number(req.query.limit ?? 100);
    const side = req.query.side ? String(req.query.side) : undefined;
    const mint = req.query.mint ? String(req.query.mint) : undefined;
    res.json(listTrades(db, { limit: Number.isFinite(limit) ? limit : 100, ...(side ? { side } : {}), ...(mint ? { mint } : {}) }));
  });

  router.get('/performance', (_req, res) => {
    res.json(performancePayload(db));
  });

  router.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  return router;
}

export function errorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = (res.locals as { requestId?: string }).requestId ?? null;
    // `errorLogged` stops the request middleware from logging the same failure a second time.
    res.locals.errorLogged = true;
    const stack = err instanceof Error ? (err.stack ?? null) : null;
    logger.error('api', 'Unhandled route error', {
      requestId,
      method: req.method,
      path: req.originalUrl,
      error: String(err),
      stack,
    });
    if (res.headersSent) return;
    // Client-side failures (body parser, typed route errors) carry an HTTP status. Pass the status
    // through generically; never echo internal error text to the client.
    const status = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: (err as { code?: unknown }).code ?? 'request_rejected', message: 'Request rejected', requestId });
      return;
    }
    const code = err instanceof Error && typeof (err as unknown as { code?: unknown }).code === 'string' ? (err as unknown as { code: string }).code : null;
    // A busy/locked database is a dependency problem, not an internal bug: 503 says "retry" and
    // keeps it out of the 500 count, where it would read as a code fault. No lock wait is retried
    // here — the write path decides whether repeating is safe.
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
      logger.warn('api', 'Database busy while serving a request', { requestId, path: req.originalUrl });
      res.status(503).json({ error: 'database_busy', message: 'The database is busy; retry shortly', requestId });
      return;
    }
    // The request id is echoed so a user can quote it and the matching log line be found.
    res.status(500).json({ error: 'internal_error', message: 'Unexpected server error', requestId });
  };
}
