import express, { type Request } from 'express';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { getSettings } from '../db/seed.js';
import { audit, rateLimit } from '../lib/security.js';
import {
  evaluateBreakers,
  freshness,
  listBreakers,
  openBreakers,
  resetBreaker,
  tradingBlock,
} from '../safety/breakers.js';
import { emergencyStop, resumeTrading } from '../safety/emergency.js';
import { readReconcileResult, reconcileOnBoot } from '../safety/reconcile.js';
import type { TelegramNotifier } from '../telegram/messages.js';
import type { TelegramBot } from '../telegram/bot.js';

export interface SafetyDeps {
  db: Db;
  logger: Logger;
  telegram?: TelegramNotifier;
  telegramBot?: TelegramBot;
  telegramConfigured?: boolean;
  telegramAllowedUsers?: number;
}

const emergencySchema = z
  .object({
    confirm: z.literal('EMERGENCY STOP'),
    reason: z.string().trim().min(1).max(300).optional(),
    liquidate: z.boolean().optional(),
  })
  .strict();

const resumeSchema = z.object({ confirm: z.literal('RESUME') }).strict();
const resetSchema = z.object({ confirm: z.literal('RESET') }).strict();
const reconcileSchema = z.object({ confirm: z.literal('RECONCILE') }).strict();

export function createSafetyRouter(deps: SafetyDeps): express.Router {
  const { db, logger, telegram } = deps;
  const router = express.Router();
  const writeLimit = rateLimit({ name: 'safety-write', windowMs: 60_000, max: 20 });
  const emergencyLimit = rateLimit({ name: 'emergency', windowMs: 60_000, max: 10 });
  const reconcileLimit = rateLimit({ name: 'reconcile', windowMs: 60_000, max: 6 });

  const actorOf = (req: Request): string => `dashboard:${req.ip ?? 'unknown'}`;

  router.get('/safety', (_req, res) => {
    const settings = getSettings(db);
    res.json({
      paused: settings.system_paused === true,
      tradingMode: String(settings.trading_mode ?? 'paper'),
      liveTradingEnabled: settings.live_trading_enabled === true,
      breakers: listBreakers(db),
      openBreakers: openBreakers(db),
      tradingBlock: tradingBlock(db),
      freshness: freshness(db, settings),
      limits: {
        dailyLossLimitUsd: Number(settings.daily_loss_limit_usd ?? 0),
        maxDrawdownPct: Number(settings.max_drawdown_pct ?? 0),
        reserveCapitalUsd: Number(settings.reserve_capital_usd ?? 0),
        maxOpenPositions: Number(settings.max_open_positions ?? 0),
      },
      reconciliation: readReconcileResult(db),
      telegram: {
        configured: deps.telegramConfigured === true,
        enabled: settings.telegram_enabled === true,
        polling: deps.telegramBot?.running === true,
        allowedUsers: deps.telegramAllowedUsers ?? 0,
      },
    });
  });

  router.get('/telegram/messages', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT id, created_at, direction, kind, status, detail FROM telegram_messages ORDER BY id DESC LIMIT 25`,
      )
      .all();
    res.json({
      configured: deps.telegramConfigured === true,
      enabled: getSettings(db).telegram_enabled === true,
      messages: rows,
    });
  });

  router.post('/safety/breakers/:key/reset', writeLimit, (req, res) => {
    const parsed = resetSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'Body must be {"confirm":"RESET"}' });
      return;
    }
    const key = String(req.params.key);
    const changed = resetBreaker(db, logger, key, actorOf(req));
    if (!changed) {
      res.status(404).json({ error: 'not_found', message: 'Breaker is unknown or already closed' });
      return;
    }
    audit(db, `Breaker ${key} reset`, { actor: actorOf(req) });
    res.json({ ok: true, breakers: listBreakers(db) });
  });

  router.post('/safety/emergency-stop', emergencyLimit, async (req, res) => {
    const parsed = emergencySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'bad_request',
        message: 'Body must contain confirm:"EMERGENCY STOP" (optional reason, liquidate)',
      });
      return;
    }
    const result = await emergencyStop({ db, logger }, {
      actor: actorOf(req),
      reason: parsed.data.reason,
      liquidate: parsed.data.liquidate === true,
    });
    audit(db, 'Emergency stop engaged', { actor: actorOf(req), liquidate: parsed.data.liquidate === true });
    void telegram?.notify(
      'emergency_stop',
      `EMERGENCY STOP engaged (${actorOf(req)}).\n${result.reason}\nLiquidated: ${result.liquidated.length}.`,
    );
    res.status(202).json(result);
  });

  router.post('/safety/resume', emergencyLimit, (req, res) => {
    const parsed = resumeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'Body must be {"confirm":"RESUME"}' });
      return;
    }
    const result = resumeTrading({ db, logger }, actorOf(req));
    void telegram?.notify(
      'resume',
      `Trading resumed (${actorOf(req)}).${result.stillBlocked.length ? ` Still blocked by: ${result.stillBlocked.map((b) => b.key).join(', ')}` : ''}`,
    );
    res.json(result);
  });

  router.post('/safety/reconcile', reconcileLimit, (req, res) => {
    const parsed = reconcileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'Body must be {"confirm":"RECONCILE"}' });
      return;
    }
    const result = reconcileOnBoot({ db, logger });
    audit(db, 'Manual reconcile', { actor: actorOf(req) });
    res.json(result);
  });

  router.post('/safety/evaluate', reconcileLimit, (req, res) => {
    const parsed = reconcileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: 'Body must be {"confirm":"RECONCILE"}' });
      return;
    }
    const result = evaluateBreakers({ db, logger });
    res.json(result);
  });

  return router;
}
