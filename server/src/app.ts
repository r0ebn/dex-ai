import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Db } from './db/client.js';
import type { Logger } from './lib/logger.js';
import type { DexScreenerClient } from './market-data/dexscreener.js';
import { createRouter, errorHandler } from './api/routes.js';
import { createChartRouter, createChartAnnotator } from './api/chart.js';
import { createChartService, type ChartService } from './chart/service.js';
import { mediaRouter } from './api/media.js';
import { createAuthRouter } from './api/auth.js';
import { ownerAuth } from './auth/middleware.js';
import { createTradingRouter } from './api/trading.js';
import { createSafetyRouter } from './api/safety.js';
import { createStrategyRouter } from './api/strategies.js';
import { createAnalyticsRouter } from './api/analytics.js';
import { createProvidersRouter } from './api/providers.js';
import { createSahabatRouter } from './api/sahabat.js';
import { createSigner } from './wallet/signer.js';
import { createSolanaTransport } from './execution/solana-rpc.js';
import { createJupiterSwapClient } from './execution/jupiter-swap.js';
import { securityHeaders } from './lib/security.js';
import { ownerAuthEnabled } from './config/env.js';
import { createLiveEngine, type LiveEngine } from './execution/live-engine.js';
import type { PriceSource } from './market-data/price-source.js';
import { requestId } from './lib/request-id.js';
import type { TelegramNotifier } from './telegram/messages.js';
import type { TelegramBot } from './telegram/bot.js';

export interface AppOptions {
  db: Db;
  market: DexScreenerClient;
  logger: Logger;
  /** Directory with the built client, served when present. */
  staticDir?: string;
  /** Overrides for tests: the wallet signer and the chain/aggregator transports. */
  signer?: ReturnType<typeof createSigner>;
  transport?: ReturnType<typeof createSolanaTransport>;
  jupiter?: ReturnType<typeof createJupiterSwapClient>;
  /** Jupiter price source override for offline tests. */
  prices?: PriceSource;
  /** Outbound Telegram event notifier (absent in tests). */
  telegram?: TelegramNotifier;
  telegramBot?: TelegramBot;
  telegramConfigured?: boolean;
  telegramAllowedUsers?: number;
  /** Clock and session lifetime overrides for the owner-auth tests. */
  now?: () => Date;
  sessionTtlMs?: number;
  /** Database file path; the setup token file sits next to it. */
  dbPath?: string;
  /** Chart Intelligence service override for tests; `null` disables OHLCV fetching. */
  chart?: ChartService | null;
  /** Re-arms the scheduler after an interval change; omitted when no scheduler runs. */
  reschedule?: () => void;
  /** Owner sign-in. Default: OWNER_AUTH_ENABLED env, which defaults OFF. */
  ownerAuth?: boolean;
  /** Shared live engine (index passes the scheduler's, so one signer signs everything). */
  liveEngine?: LiveEngine;
}

export function createApp({
  db,
  market,
  logger,
  staticDir,
  signer: signerOverride,
  transport: transportOverride,
  jupiter: jupiterOverride,
  telegram,
  telegramBot,
  telegramConfigured,
  telegramAllowedUsers,
  now,
  sessionTtlMs,
  dbPath,
  chart: chartOverride,
  prices,
  reschedule,
  ownerAuth: ownerAuthOption,
  liveEngine: liveEngineOverride,
}: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  // First, so every response — including one rejected by the auth gate — carries the id that its
  // log line uses.
  app.use(requestId(logger));
  app.use(securityHeaders({ production: process.env.NODE_ENV === 'production' }));
  app.use(express.json({ limit: '100kb' }));

  // Owner sign-in is OFF by default (loopback dashboard, zero friction) and one env var away
  // for anyone exposing the server: OWNER_AUTH_ENABLED=true restores setup, sessions and CSRF
  // tokens in front of every /api route. Cross-site writes are rejected either way.
  const authOn = ownerAuthOption ?? ownerAuthEnabled();
  app.use('/api', createAuthRouter({ db, logger, dbPath, now, ttlMs: sessionTtlMs, enabled: authOn }));
  app.use('/api', ownerAuth({ db, logger, now, enabled: authOn }));

  const transport = transportOverride ?? createSolanaTransport();
  const signer =
    signerOverride ??
    createSigner({
      db,
      lookupLoader: async (tables) => {
        const data = await transport.getMultipleAccountsBase64(tables);
        return Object.fromEntries(tables.map((table, i) => [table, data[i]]).filter((entry): entry is [string, string] => Boolean(entry[1])));
      },
    });
  const jupiter = jupiterOverride ?? createJupiterSwapClient();
  const liveEngine = liveEngineOverride ?? createLiveEngine({ db, logger, signer, jupiter, transport, prices, now, notify: telegram ? (k, t) => void telegram.notify(k, t) : undefined });

  app.use('/api', mediaRouter());
  app.use('/api', createTradingRouter({ db, logger, signer, jupiter, transport, prices, liveEngine, ownerAuth: authOn }));
  app.use('/api', createSafetyRouter({ db, logger, telegram, telegramBot, telegramConfigured, telegramAllowedUsers }));
  app.use('/api', createStrategyRouter({ db, logger, telegram }));
  app.use('/api', createAnalyticsRouter({ db }));
  // Provider health: names and states only — never a URL, since provider URLs carry API keys.
  app.use('/api', createProvidersRouter({ now }));
  // Sahabat (DEX AI 2.0): home, catatan, and the SSE state stream.
  app.use('/api', createSahabatRouter({ db, logger }));

  // Chart Intelligence: analysis, candles, rendered chart and the walk-forward study. The service
  // only reads market data; it has no path to the signer, the wallet or the executor.
  const chart = chartOverride === undefined ? createChartService({ db, logger, now: now ? () => now().getTime() : undefined }) : chartOverride;
  if (chart) {
    app.use('/api', createChartRouter({ db, logger, chart }));
  }
  const chartAnnotator = chart ? createChartAnnotator(chart, db, logger) : null;
  // The general router ends with a 404 catch-all, so it is mounted last.
  app.use('/api', createRouter({ db, market, logger, chart: chartAnnotator, reschedule, liveEngine }));

  const dir = staticDir ?? path.resolve(process.cwd(), 'client/dist');
  if (fs.existsSync(path.join(dir, 'index.html'))) {
    app.use(express.static(dir, { maxAge: '1h', index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(dir, 'index.html'));
    });
  }

  app.use(errorHandler(logger));
  return app;
}
