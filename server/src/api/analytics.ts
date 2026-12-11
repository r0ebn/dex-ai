import express from 'express';
import type { Db } from '../db/client.js';
import { smartMoneyFlow } from '../analytics/smart-money.js';

export function createAnalyticsRouter({ db }: { db: Db }): express.Router {
  const router = express.Router();

  router.get('/smart-money', (req, res) => {
    const windowHours = Number(req.query.windowHours ?? 24);
    const limit = Number(req.query.limit ?? 25);
    const hours = Number.isFinite(windowHours) ? Math.min(168, Math.max(1, Math.round(windowHours))) : 24;
    const capped = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.round(limit))) : 25;
    res.json(smartMoneyFlow(db, { windowHours: hours, limit: capped }));
  });

  return router;
}
