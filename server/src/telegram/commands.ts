import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { getSettings, setSetting } from '../db/seed.js';
import { equityState } from '../portfolio/accounting.js';
import { dailyPnl } from '../execution/paper.js';
import { freshness, listBreakers } from '../safety/breakers.js';
import { audit } from '../lib/security.js';

export interface TelegramHandlers {
  runScan(): Promise<{
    skipped?: boolean;
    skipReason?: string;
    discovered: number;
    priced: number;
    decisions: { buy: number; wait: number; reject: number };
    executed: number;
    errors: string[];
  }>;
  emergencyStop(reason: string): Promise<{ tripped: string[] }>;
  resume(): { paused: boolean; stillBlocked: { key: string; reason: string | null }[] };
  /** Chart Intelligence lookup by symbol or mint. Absent when the engine is not wired. */
  chart?(query: string): Promise<{ ok: boolean; message: string }>;
}

export interface CommandResult {
  reply: string;
  action: string;
}

const HELP = [
  'DEX AI Trader commands',
  '/status — mode, pause state, equity, breakers, data age',
  '/portfolio — equity, cash, open risk, today P&L',
  '/positions — open positions (max 5)',
  '/breakers — circuit breaker states',
  '/scan — run one scan now',
  '/chart <symbol|mint> — chart intelligence: trend, indicators, zones, setup',
  '/pause — stop new scans',
  '/resume CONFIRM — resume scanning',
  '/emergency_stop CONFIRM — pause everything and trip the emergency breaker',
  '/help — this list',
].join('\n');

/**
 * Minimum interval between repeats of the same command, in milliseconds. A command that triggers work
 * against the market API or changes trading state gets a window; read-only commands have none. The
 * policy lives here with the commands, so the bot layer never reasons about command names.
 */
export const COMMAND_REPEAT_LIMIT_MS: readonly (readonly [string, number])[] = [
  ['scan', 20_000],
  ['emergency_stop', 5_000],
  ['stop', 5_000],
  ['resume', 5_000],
];

export function repeatLimitMsFor(command: string): number {
  const name = command.replace(/^\/+/, '').toLowerCase();
  const match = COMMAND_REPEAT_LIMIT_MS.find(([key]) => key === name);
  return match ? match[1] : 0;
}

const money = (n: number): string => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;

export async function handleTelegramCommand(
  text: string,
  { db, logger, handlers, now = () => new Date() }: {
    db: Db;
    logger: Logger;
    handlers: TelegramHandlers;
    now?: () => Date;
  },
): Promise<CommandResult> {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return { reply: 'Send /help for the command list.', action: 'ignored' };
  }
  const first = trimmed.split(/\s+/)[0] ?? '';
  const command = first.slice(1).split('@')[0]?.toLowerCase() ?? '';
  const args = trimmed.split(/\s+/).slice(1);
  const settings = getSettings(db);

  switch (command) {
    case 'start':
    case 'help':
      return { reply: HELP, action: 'help' };

    case 'status': {
      const equity = equityState(db);
      const open = listBreakers(db).filter((b) => b.state !== 'closed');
      const fresh = freshness(db, settings, now().getTime());
      const paused = settings.system_paused === true;
      const scan = db.prepare(`SELECT value_json FROM job_state WHERE key = 'scanner'`).get() as
        | { value_json: string }
        | undefined;
      let scanStatus = 'never';
      if (scan) {
        try {
          const parsed = JSON.parse(scan.value_json) as { status?: string; lastScanAt?: string };
          scanStatus = `${parsed.status ?? 'unknown'} @ ${parsed.lastScanAt ?? '?'}`;
        } catch {
          scanStatus = 'unreadable state';
        }
      }
      const lines = [
        `Mode: ${String(settings.trading_mode ?? 'paper')}${settings.live_trading_enabled === true ? ' (live enabled)' : ''}`,
        `System: ${paused ? 'PAUSED' : 'active'}`,
        `Scanning: ${scanStatus}`,
        `Data: ${fresh.ageSeconds === null ? 'no market data' : `${Math.round(fresh.ageSeconds / 60)} min old`}${fresh.stale ? ' — STALE' : ''}`,
        `Equity: ${money(equity.equityUsd)} (cash ${money(equity.cashUsd)}, drawdown ${equity.drawdownPct.toFixed(1)}%)`,
        `Open positions: ${equity.openPositions}`,
        `Today realized: ${money(dailyPnl(db))}`,
        `Breakers: ${open.length === 0 ? 'all closed' : open.map((b) => `${b.key} OPEN`).join(', ')}`,
      ];
      return { reply: lines.join('\n'), action: 'status' };
    }

    case 'portfolio': {
      const equity = equityState(db);
      const limit = Number(settings.daily_loss_limit_usd ?? 0);
      return {
        reply: [
          `Equity ${money(equity.equityUsd)} | cash ${money(equity.cashUsd)} | invested ${money(equity.investedUsd)}`,
          `Realized ${money(equity.realizedPnlUsd)} | unrealized ${money(equity.unrealizedPnlUsd)} | fees ${money(equity.feesPaidUsd)}`,
          `Drawdown ${equity.drawdownPct.toFixed(1)}% | today ${money(dailyPnl(db))} / limit ${limit > 0 ? money(limit) : 'off'}`,
        ].join('\n'),
        action: 'portfolio',
      };
    }

    case 'positions': {
      const rows = db
        .prepare(
          `SELECT id, symbol, token_mint, entry_amount_usd, last_price, entry_price, qty_remaining, cost_basis_usd
           FROM positions WHERE state = 'open' AND mode = 'paper' ORDER BY opened_at ASC LIMIT 5`,
        )
        .all() as {
        id: number;
        symbol: string | null;
        token_mint: string;
        entry_amount_usd: number;
        last_price: number | null;
        entry_price: number;
        qty_remaining: number;
        cost_basis_usd: number;
      }[];
      if (rows.length === 0) return { reply: 'No open positions.', action: 'positions' };
      const lines = rows.map((p) => {
        const price = p.last_price ?? p.entry_price;
        const value = p.qty_remaining * price;
        const pnlPct = p.cost_basis_usd > 0 ? ((value - p.cost_basis_usd) / p.cost_basis_usd) * 100 : 0;
        return `#${p.id} ${p.symbol ?? p.token_mint.slice(0, 6)} ${money(value)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}%)`;
      });
      return { reply: lines.join('\n'), action: 'positions' };
    }

    case 'breakers': {
      const rows = listBreakers(db);
      return {
        reply: rows
          .map((b) => `${b.key}: ${b.state === 'closed' ? 'closed' : 'OPEN'}${b.reason ? ` — ${b.reason}` : ''}`)
          .join('\n'),
        action: 'breakers',
      };
    }

    case 'scan': {
      try {
        const result = await handlers.runScan();
        if (result.skipped) return { reply: `Scan skipped: ${result.skipReason ?? 'paused'}`, action: 'scan' };
        return {
          reply: [
            `Scan done: ${result.priced}/${result.discovered} priced, ${result.decisions.buy} buy / ${result.decisions.wait} wait / ${result.decisions.reject} reject, ${result.executed} opened`,
            result.errors.length ? `Warnings: ${result.errors.slice(0, 3).join('; ')}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          action: 'scan',
        };
      } catch (err) {
        logger.error('telegram', 'Scan from Telegram failed', { error: String(err) });
        return { reply: 'Scan failed. See Logs for details.', action: 'scan' };
      }
    }

    case 'chart': {
      if (!handlers.chart) return { reply: 'Chart Intelligence is not enabled on this instance.', action: 'chart' };
      const query = args.join(' ');
      if (!query) return { reply: 'Usage: /chart <symbol|mint>', action: 'chart' };
      try {
        const result = await handlers.chart(query);
        return { reply: result.message, action: 'chart' };
      } catch (err) {
        logger.error('telegram', 'Chart command failed', { error: String(err) });
        return { reply: 'Chart analysis failed: the OHLCV provider did not answer. Nothing is inferred from missing data.', action: 'chart' };
      }
    }

    case 'pause': {
      setSetting(db, 'system_paused', true);
      audit(db, 'System paused via Telegram', { source: 'telegram' });
      return { reply: 'Scanning paused. Exit management keeps running.', action: 'pause' };
    }

    case 'resume': {
      if (args[0]?.toUpperCase() !== 'CONFIRM') {
        return { reply: 'To resume send: /resume CONFIRM', action: 'resume_refused' };
      }
      const res = handlers.resume();
      const blocked = res.stillBlocked.map((b) => `${b.key} (${b.reason ?? 'open'})`);
      return {
        reply: res.paused
          ? 'Still paused.'
          : `Resumed.${blocked.length ? ` Still blocked by: ${blocked.join(', ')}` : ' No open breakers.'}`,
        action: 'resume',
      };
    }

    case 'emergency_stop':
    case 'stop': {
      if (args[0]?.toUpperCase() !== 'CONFIRM') {
        return { reply: 'To stop trading send: /emergency_stop CONFIRM', action: 'stop_refused' };
      }
      const result = await handlers.emergencyStop('Emergency stop via Telegram');
      audit(db, 'Emergency stop via Telegram', { tripped: result.tripped });
      return {
        reply: 'EMERGENCY STOP engaged. Scanning paused; new buys blocked. Positions were not sold.',
        action: 'emergency_stop',
      };
    }

    default:
      return { reply: `Unknown command.\n\n${HELP}`, action: 'unknown' };
  }
}
