import type { Db } from '../db/client.js';
import { inspect } from 'node:util';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class Logger {
  constructor(
    private readonly db: Db | null,
    private readonly minLevel: LogLevel = 'info',
  ) {}

  private write(level: LogLevel, scope: string, message: string, meta?: unknown): void {
    if (order[level] < order[this.minLevel]) return;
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
