import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db/client.js';
import { getSettings } from './db/seed.js';
import { Logger, type LogLevel } from './lib/logger.js';
import { createDexScreenerClient } from './market-data/dexscreener.js';
import { createApp } from './app.js';
import { createScheduler } from './scheduler/scheduler.js';
import { runScan } from './scanner/scanner.js';
import { reconcileOnBoot } from './safety/reconcile.js';
import { emergencyStop, resumeTrading } from './safety/emergency.js';
import { validateBotConfig } from './telegram/auth.js';
import { createTelegramNotifier } from './telegram/messages.js';
import { createTelegramBot } from './telegram/bot.js';
import { hasOwnerPassphrase, setOwnerPassphrase, verifyOwnerPassphrase } from './auth/owner.js';
import { bootstrapSetupToken } from './auth/setup-token.js';
import { createChartService } from './chart/service.js';
import { createChartAnnotator } from './api/chart.js';
import { lookupAndAnalyze } from './chart/telegram.js';
import { haltPaperOnBoot } from './trading/paper-session.js';
import { haltLiveOnBoot } from './trading/live-session.js';
import { isLoopbackHost, ownerAuthEnabled } from './config/env.js';
import { createSigner } from './wallet/signer.js';
import { createSolanaTransport } from './execution/solana-rpc.js';
import { createJupiterSwapClient } from './execution/jupiter-swap.js';
import { createLiveEngine } from './execution/live-engine.js';

const port = Number(process.env.PORT ?? 3001);
const dbPath = process.env.DATABASE_PATH ?? './data/trader.db';
/**
 * Loopback by default: the API is private to this machine unless a deployment explicitly says
 * otherwise. A non-loopback bind is only acceptable together with an owner passphrase, because
 * every /api route except /api/health now requires an authenticated owner session.
 */
const host = process.env.HOST?.trim() || '127.0.0.1';
const loopbackHost = isLoopbackHost(host);
const authOn = ownerAuthEnabled();

const db = openDb({ path: dbPath });
const logger = new Logger(db, (process.env.LOG_LEVEL as LogLevel) ?? 'info');
const market = createDexScreenerClient();

// Owner credential bootstrap. OWNER_PASSPHRASE only seeds the hash on first boot; the passphrase
// itself is never stored, logged or returned.
// First-run setup is gated by a one-time setup token (OWNER_SETUP_TOKEN, or a 0600 file next to the
// database), so an anonymous visitor of a public URL cannot claim ownership before the owner does.
const ownerPassphrase = process.env.OWNER_PASSPHRASE?.trim();
if (authOn && ownerPassphrase) {
  if (ownerPassphrase.length < 12) {
    logger.error('auth', 'OWNER_PASSPHRASE is shorter than 12 characters and was ignored');
  } else if (!hasOwnerPassphrase(db)) {
    setOwnerPassphrase(db, ownerPassphrase);
    logger.info('auth', 'Owner passphrase initialised from OWNER_PASSPHRASE');
  } else if (!verifyOwnerPassphrase(db, ownerPassphrase)) {
    logger.warn('auth', 'OWNER_PASSPHRASE no longer matches the stored owner passphrase and was ignored');
  }
}
if (authOn && !hasOwnerPassphrase(db)) {
  bootstrapSetupToken({ db, logger, dbPath, envToken: process.env.OWNER_SETUP_TOKEN });
}
if (authOn && !hasOwnerPassphrase(db)) {
  logger.warn('auth', 'No owner passphrase configured: first-run setup needs the one-time setup token');
}
if (!loopbackHost && authOn && !hasOwnerPassphrase(db)) {
  logger.error('auth', `Refusing to bind ${host} with owner auth on but no owner passphrase; set OWNER_PASSPHRASE first`);
  process.exit(1);
}
if (!loopbackHost && !authOn) {
  // The owner's machine, the owner's call — but never a quiet one.
  logger.error('auth', `WARNING: binding ${host} (not loopback) with owner sign-in OFF. Anyone who can reach this port can open the dashboard and, with the wallet password, trade real money. Set OWNER_AUTH_ENABLED=true and OWNER_PASSPHRASE, or bind 127.0.0.1.`);
  console.error(`\n  !! DEX AI is exposed on ${host} with sign-in OFF. Anyone who can reach this port gets the dashboard. Set OWNER_AUTH_ENABLED=true, or use HOST=127.0.0.1.\n`);
}
logger.info('auth', authOn ? 'Owner sign-in ON (OWNER_AUTH_ENABLED)' : 'Owner sign-in off — dashboard opens directly on this machine');

const botConfig = validateBotConfig(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_ALLOWED_USER_IDS);
if (!botConfig.ok && botConfig.reason !== 'missing_token') {
  logger.error('telegram', `Telegram configuration rejected (${botConfig.reason}); bot will not start`, {
    fix: botConfig.reason === 'malformed_token'
      ? 'TELEGRAM_BOT_TOKEN is not a Bot API token (<bot id>:<secret>)'
      : 'TELEGRAM_ALLOWED_USER_IDS must list at least one numeric user id',
  });
}
const telegramToken = botConfig.ok ? botConfig.config.token : process.env.TELEGRAM_BOT_TOKEN?.trim();
const telegramAllowedUsers = botConfig.ok ? botConfig.config.allowedUserIds : [];
const telegramConfigured = botConfig.ok;

// One Chart Intelligence service for boot: the API router, the scheduler and Telegram share it, so a
// token analysed from the dashboard is reused by the next scan instead of refetched.
const chart = createChartService({ db, logger });
const chartAnnotator = createChartAnnotator(chart, db, logger);

const telegram = createTelegramNotifier({
  db,
  logger,
  token: telegramToken,
  chatIds: telegramAllowedUsers,
});

const telegramBot = telegramConfigured
  ? createTelegramBot({
      db,
      logger,
      token: telegramToken!,
      allowedUserIds: telegramAllowedUsers,
      handlers: {
        runScan: () => runScan({ db, market, logger, chart: chartAnnotator }),
        chart: (query) => lookupAndAnalyze(db, chart, query),
        emergencyStop: (reason) => emergencyStop({ db, logger }, { actor: 'telegram', reason }),
        resume: () => resumeTrading({ db, logger }, 'telegram'),
      },
    })
  : undefined;

// One signer, one transport, one live engine for the API and the scheduler:
// the wallet password typed at live start unlocks the very key the loop signs with.
const transport = createSolanaTransport();
const signer = createSigner({
  db,
  lookupLoader: async (tables) => {
    const data = await transport.getMultipleAccountsBase64(tables);
    return Object.fromEntries(tables.map((table, i) => [table, data[i]]).filter((entry): entry is [string, string] => Boolean(entry[1])));
  },
});
const jupiter = createJupiterSwapClient();
const liveEngine = createLiveEngine({ db, logger, signer, jupiter, transport, notify: (k, t) => void telegram.notify(k, t) });

const scheduler = createScheduler({ db, market, logger, telegram, chart: chartAnnotator, liveEngine });

const app = createApp({
  // Relative to this module, so `node server/dist/index.js` (repo root) and
  // `npm --prefix server start` (server/) must both find client/dist.
  staticDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist'),
  db,
  market,
  logger,
  chart,
  telegram,
  telegramBot,
  telegramConfigured,
  telegramAllowedUsers: telegramAllowedUsers.length,
  dbPath,
  signer,
  transport,
  jupiter,
  liveEngine,
  ownerAuth: authOn,
  reschedule: () => scheduler.reschedule(),
});

const settings = getSettings(db);
logger.info('boot', `DEX AI Autonomous Trader starting in ${String(settings.trading_mode).toUpperCase()} mode`, {
  db: dbPath,
  liveTradingEnabled: settings.live_trading_enabled,
  paused: settings.system_paused,
  telegramConfigured,
});

// Restart reconciliation runs before any scheduler tick: unknown orders and leftover positions
// are settled (or flagged) while nothing else is executing.
const reconciliation = reconcileOnBoot({ db, logger });
if (reconciliation.warnings.length > 0) {
  void telegram.notify('reconcile', `Restart reconciliation: ${reconciliation.warnings.join('; ')}`);
}

// A paper session never outlives its process: the switch is closed before the scanner starts, so a
// restart cannot silently resume a trading loop whose orders reconciliation just failed.
const paperBoot = haltPaperOnBoot(db);
if (paperBoot.halted) {
  logger.warn('trading', 'Paper session halted on restart; the owner must start a new one', {
    session: paperBoot.session,
  });
  void telegram.notify(
    'session',
    `Paper session ${paperBoot.session ?? ''} was halted by a backend restart and never resumes on its own. ` +
      'Open positions are preserved untouched; their exits resume as soon as you start a new session from the dashboard.',
  );
}

const liveBoot = haltLiveOnBoot(db);
if (liveBoot.halted) {
  logger.warn('live', 'Live session halted on restart; the wallet key lived only in the old process', { session: liveBoot.session });
  void telegram.notify('session', `LIVE session ${liveBoot.session ?? ''} was halted by a backend restart and never resumes on its own. Open live positions stay on chain untouched; start live again with the wallet password and reconciliation will settle every uncertain order first.`);
}

// One message per boot: a process that restarted without saying so is indistinguishable from one
// that was down, and silence after a crash reads as "still broken".
{
  const mode = settings.live_trading_enabled ? 'LIVE' : 'PAPER';
  const state = settings.paused ? 'PAUSED' : 'active';
  void telegram.notify(
    'startup',
    `Trader online — ${mode} mode, ${state} · live trading ${settings.live_trading_enabled ? 'ON' : 'OFF'}` +
      ` · scan every ${Number(settings.scan_interval_seconds ?? 180)}s` +
      `${reconciliation.warnings.length > 0 ? ` · ${reconciliation.warnings.length} reconciliation warning(s)` : ''}`,
  );
}

const server = app.listen(port, host, () => {
  logger.info('boot', `API listening on http://${host}:${port}`, { loopbackOnly: loopbackHost });
});

scheduler.start();

if (telegramBot && process.env.TELEGRAM_POLLING !== 'false') {
  // Identity is proven with getMe before a single update is polled: a token that does not belong
  // to a bot, or an API that answers with an error, keeps the bot offline instead of guessing.
  // A transient network failure (the boot "fetch failed") is retried for a few minutes, because
  // giving up would leave polling off for the whole process lifetime.
  const bootRetries = 10;
  const bootRetryDelayMs = 30_000;
  const startPolling = (attempt = 0): void => {
    const bot = telegramBot;
    if (!bot) return;
    void bot
      .verifyIdentity()
      .then((identity) => {
        logger.info('telegram', `Bot identity verified: @${identity.username} (id ${identity.id})`);
        bot.start();
      })
      .catch((err: unknown) => {
        if (attempt < bootRetries) {
          logger.warn('telegram', 'Bot identity check failed; retrying', {
            detail: String(err),
            attempt: attempt + 1,
            retryInMs: bootRetryDelayMs,
          });
          setTimeout(() => startPolling(attempt + 1), bootRetryDelayMs).unref();
          return;
        }
        logger.error('telegram', 'Bot identity check failed; polling stays off', { detail: String(err) });
      });
  };
  startPolling();
}

const shutdown = (signal: string) => {
  logger.info('boot', `Received ${signal}, shutting down`);
  scheduler.stop();
  telegramBot?.stop();
  server.close(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
  // In-flight requests get five seconds to finish; keep-alive sockets would otherwise hold the
  // listener open past them and leave the port occupied for the restart.
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5_000).unref();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

/**
 * A crash must be visible in the structured log. Node 24 already exits non-zero on an unhandled
 * rejection or uncaught exception, but it writes a bare stack to stderr and nothing else: no scope,
 * no timestamp in the application's format, no way to see which subsystem died. Both are logged
 * here with the stack, then the process exits non-zero so supervision restart is recorded.
 */
function fatal(kind: string) {
  return (err: unknown) => {
    logger.error('boot', `Fatal ${kind}; exiting`, {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? (err.stack ?? null) : null,
    });
    try {
      scheduler.stop();
      telegramBot?.stop();
    } catch {
      /* the process is already going down */
    }
    // Not db.close(): a write in flight elsewhere may own the handle, and SQLite rolls back safely
    // on process exit. The 1 s pause lets the error line reach stderr before the exit.
    setTimeout(() => process.exit(1), 1_000);
  };
}
process.on('uncaughtException', fatal('uncaughtException'));
process.on('unhandledRejection', fatal('unhandledRejection'));
