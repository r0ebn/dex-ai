import type { Db } from '../db/client.js';
import { inspect } from 'node:util';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** One GeckoTerminal rate-limit line per window, then a counted summary. */
export const RATE_LIMIT_LOG_WINDOW_MS = 60_000;

/**
 * GeckoTerminal is keyless and shared, so when its budget is spent every
 * caller finds out separately: P6 per candidate, the chart engine per
 * timeframe, the scanner per annotation — 17 near-identical warnings in the
 * first minute of a real run, in the terminal and in system_logs alike. The
 * first one is news; the rest are a count. Matched on the provider's own
 * words wherever they ride (message or meta), so every caller is covered
 * without each one growing its own throttle.
 */
const GECKO_RATE_LIMIT = /geckoterminal (rate limit|cooling down)/i;

export class Logger {
  private geckoWindow: { until: number; suppressed: number; timer: ReturnType<typeof setTimeout> | null } | null = null;

  constructor(
    private readonly db: Db | null,
    private readonly minLevel: LogLevel = 'info',
  ) {}

  /** True when this warning was folded into the current window's count. */
  private foldGeckoRateLimit(level: LogLevel, message: string, meta?: unknown): boolean {
    if (level !== 'warn') return false;
    let haystack = message;
    if (meta !== undefined) {
      try { haystack += ` ${JSON.stringify(meta)}`; } catch { haystack += ` ${String(meta)}`; }
    }
    if (!GECKO_RATE_LIMIT.test(haystack)) return false;
    const now = Date.now();
    if (this.geckoWindow && now < this.geckoWindow.until) {
      this.geckoWindow.suppressed += 1;
      return true;
    }
    this.flushGeckoWindow();
    const window = { until: now + RATE_LIMIT_LOG_WINDOW_MS, suppressed: 0, timer: null as ReturnType<typeof setTimeout> | null };
    this.geckoWindow = window;
    // The summary must arrive even if the provider recovers and nobody
    // warns again; unref so a quiet process can still exit.
    window.timer = setTimeout(() => { if (this.geckoWindow === window) this.flushGeckoWindow(); }, RATE_LIMIT_LOG_WINDOW_MS);
    window.timer.unref?.();
    return false; // the first line of the window is written in full
  }

  private flushGeckoWindow(): void {
    const window = this.geckoWindow;
    this.geckoWindow = null;
    if (!window) return;
    if (window.timer) clearTimeout(window.timer);
    if (window.suppressed > 0) {
      this.emit('warn', 'geckoterminal',
        `GeckoTerminal rate limit: ${window.suppressed} more warning${window.suppressed === 1 ? '' : 's'} folded into the last ${Math.round(RATE_LIMIT_LOG_WINDOW_MS / 1000)}s window (shared keyless budget; callers fell back to stored data or skipped)`,
        { suppressed: window.suppressed, windowSeconds: RATE_LIMIT_LOG_WINDOW_MS / 1000 });
    }
  }

  private write(level: LogLevel, scope: string, message: string, meta?: unknown): void {
    if (order[level] < order[this.minLevel]) return;
    if (this.foldGeckoRateLimit(level, message, meta)) return;
    this.emit(level, scope, message, meta);
  }

  private emit(level: LogLevel, scope: string, message: string, meta?: unknown): void {
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${scope}: ${message}`;
    // Written as one already-formatted string: a message containing `%s` can never act as a
    // printf format and pull extra arguments in, and metadata goes through the same redaction
    // the database copy gets.
    const text = meta === undefined ? line : `${line} ${inspect(redact(meta), { depth: 6, breakLength: 160 })}`;
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(`${text}\n`);

    if (!this.db) return;
    try {
      this.db
        .prepare('INSERT INTO system_logs (created_at, level, scope, message, meta_json) VALUES (?, ?, ?, ?, ?)')
        .run(new Date().toISOString(), level, scope, message, meta ? JSON.stringify(redact(meta)) : null);
    } catch {
      // Logging must never break the caller.
    }
  }

  debug(scope: string, message: string, meta?: unknown) {
    this.write('debug', scope, message, meta);
  }
  info(scope: string, message: string, meta?: unknown) {
    this.write('info', scope, message, meta);
  }
  warn(scope: string, message: string, meta?: unknown) {
    this.write('warn', scope, message, meta);
  }
  error(scope: string, message: string, meta?: unknown) {
    this.write('error', scope, message, meta);
  }
}

const SECRET_PATTERN = /(private[_-]?key|secret|seed|mnemonic|passphrase|api[_-]?key|token)$/i;

/** Defence in depth: never persist anything that looks like key material. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_PATTERN.test(k)) out[k] = '[redacted]';
      else out[k] = redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return `${value.slice(0, 2000)}…`;
  return value;
}
