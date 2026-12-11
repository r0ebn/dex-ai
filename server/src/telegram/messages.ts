import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { getSettings } from '../db/seed.js';
import { redact } from '../lib/security.js';

export interface TelegramTransport {
  call(method: string, payload?: Record<string, unknown>): Promise<unknown>;
}

/** Minimal Bot API transport. The token lives in the URL, so it is never logged. */
export function createTelegramTransport(token: string, baseUrl = 'https://api.telegram.org'): TelegramTransport {
  return {
    async call(method, payload) {
      const res = await fetch(`${baseUrl}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: unknown };
      if (!res.ok || body.ok !== true) {
        throw new Error(`telegram ${method} failed: ${res.status} ${body.description ?? ''}`.trim());
      }
      return body.result;
    },
  };
}

/** Codes raised when the connection never reached Telegram: the message cannot have been delivered. */
const PRE_CONNECT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * True only for failures raised before Telegram answered. A timeout or an HTTP error is *not*
 * retried: the request may already have been delivered, and a resend would duplicate the message.
 */
export function isPreConnectFailure(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string; errors?: Array<{ code?: string }> } } | null)?.cause;
  if (!cause) return false;
  if (typeof cause.code === 'string' && PRE_CONNECT_CODES.has(cause.code)) return true;
  if (Array.isArray(cause.errors)) {
    return cause.errors.some((e) => typeof e.code === 'string' && PRE_CONNECT_CODES.has(e.code));
  }
  return false;
}

/** One call with bounded retries for the network-not-up-yet case. */
export async function callWithRetry(
  send: TelegramTransport,
  method: string,
  payload?: Record<string, unknown>,
  { attempts = 3, baseDelayMs = 500 }: { attempts?: number; baseDelayMs?: number } = {},
): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send.call(method, payload);
    } catch (err) {
      if (attempt >= attempts || !isPreConnectFailure(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)));
    }
  }
}

export function recordTelegramMessage(
  db: Db,
  entry: {
    direction: 'in' | 'out';
    chatId?: number | string | null;
    userId?: number | string | null;
    kind?: string | null;
    status: string;
    detail?: string | null;
    preview?: string | null;
  },
): void {
  try {
    db.prepare(
      `INSERT INTO telegram_messages (created_at, direction, chat_id, user_id, kind, status, detail, preview)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      new Date().toISOString(),
      entry.direction,
      entry.chatId === null || entry.chatId === undefined ? null : String(entry.chatId),
      entry.userId === null || entry.userId === undefined ? null : String(entry.userId),
      entry.kind ?? null,
      entry.status,
      entry.detail ? entry.detail.slice(0, 300) : null,
      entry.preview ? entry.preview.slice(0, 200) : null,
    );
  } catch {
    // Audit trail must not break notifications.
  }
}

export interface TelegramNotifier {
  notify(kind: string, text: string): Promise<void>;
  /** True when outbound events are switched on in settings. */
  enabled(): boolean;
}

/**
 * Outbound event notifications. Only authorized chat ids are ever targeted, and events are
 * gated by the `telegram_enabled` setting so a configured bot does not chatter unless asked.
 */
export function createTelegramNotifier({
  db,
  logger,
  token,
  chatIds,
  transport,
}: {
  db: Db;
  logger: Logger;
  token: string | undefined;
  chatIds: number[];
  transport?: TelegramTransport;
}): TelegramNotifier {
  const send = transport ?? (token ? createTelegramTransport(token) : null);

  return {
    enabled(): boolean {
      return send !== null && chatIds.length > 0 && getSettings(db).telegram_enabled === true;
    },
    async notify(kind, text): Promise<void> {
      if (!send || chatIds.length === 0) return;
      if (getSettings(db).telegram_enabled !== true) return;
      const body = text.length > 3900 ? `${text.slice(0, 3890)}…` : text;
      for (const chatId of chatIds) {
        try {
          await callWithRetry(send, 'sendMessage', { chat_id: chatId, text: body, disable_web_page_preview: true });
          recordTelegramMessage(db, {
            direction: 'out',
            chatId,
            kind,
            status: 'sent',
            preview: redact(body, [token]),
          });
        } catch (err) {
          const detail = redact(String(err), [token]);
          logger.warn('telegram', `Outbound ${kind} notification failed`, { detail });
          recordTelegramMessage(db, {
            direction: 'out',
            chatId,
            kind,
            status: 'failed',
            detail,
            preview: redact(body, [token]),
          });
        }
      }
    },
  };
}
