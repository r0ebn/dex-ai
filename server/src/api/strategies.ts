import express from 'express';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { rateLimit } from '../lib/security.js';
import { listStrategies, updateStrategy } from '../strategies/service.js';
import { getBacktestRun, listBacktestRuns, runBacktest } from '../backtest/engine.js';
import type { TelegramNotifier } from '../telegram/messages.js';

export interface StrategyDeps {
  db: Db;
  logger: Logger;
  telegram?: TelegramNotifier;
}

const paramsSchema = z.record(z.string(), z.number().finite());

const patchSchema = z
  .object({
    enabled: z.boolean().optional(),
    params: paramsSchema.optional(),
    note: z.string().trim().max(200).optional(),
  })
  .strict()
  .refine((b) => b.enabled !== undefined || b.params !== undefined, {
    message: 'Provide enabled and/or params',
  });

const runSchema = z
  .object({
    strategyKey: z.string().trim().min(1).max(40).regex(/^[a-z0-9_]+$/),
    params: paramsSchema.optional(),
    tune: z.boolean().optional(),
  })
  .strict();

export function createStrategyRouter({ db, logger }: StrategyDeps): express.Router {
  const router = express.Router();
  const writeLimit = rateLimit({ name: 'strategy-write', windowMs: 60_000, max: 30 });
  const backtestLimit = rateLimit({ name: 'backtest', windowMs: 60_000, max: 6 });

  router.get('/strategies', (_req, res) => {
    res.json({ strategies: listStrategies(db), runs: listBacktestRuns(db, 10) });
  });

  router.patch('/strategies/:key', writeLimit, (req, res) => {
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'bad_request',
        message: parsed.error.issues[0]?.message ?? 'Invalid strategy update',
      });
      return;
    }
    try {
      const strategy = updateStrategy(db, logger, String(req.params.key), parsed.data, `dashboard:${req.ip ?? 'unknown'}`);
      res.json({ ok: true, strategy });
    } catch (err) {
      // Domain errors carry statusCode + code; pass any 4xx through generically.
      const status = (err as { statusCode?: number }).statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        res.status(status).json({
          error: (err as { code?: string }).code ?? 'request_rejected',
          message: (err as Error).message,
        });
        return;
      }
      throw err;
    }
  });

  router.get('/backtest', (req, res) => {
    const limit = Number(req.query.limit ?? 20);
    res.json({ runs: listBacktestRuns(db, Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.floor(limit))) : 20) });
  });

  router.get('/backtest/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'bad_request', message: 'id must be a positive integer' });
      return;
    }
    const run = getBacktestRun(db, id);
    if (!run) {
      res.status(404).json({ error: 'not_found', message: 'Backtest run not found' });
      return;
    }
    res.json(run);
  });

  router.post('/backtest', backtestLimit, (req, res) => {
    const parsed = runSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid backtest request' });
      return;
    }
    try {
      const report = runBacktest({
        db,
        logger,
        strategyKey: parsed.data.strategyKey,
        overrides: parsed.data.params,
        tune: parsed.data.tune !== false,
        actor: `dashboard:${req.ip ?? 'unknown'}`,
      });
      res.json(report);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404) {
        res.status(404).json({ error: 'not_found', message: 'Unknown strategy' });
        return;
      }
      if (status === 409) {
        res.status(409).json({ error: 'no_data', message: (err as Error).message });
        return;
      }
      throw err;
    }
  });

  return router;
}
