import type { Db } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { redact } from '../lib/security.js';
import { isAuthorizedUserId } from './auth.js';
import { handleTelegramCommand, repeatLimitMsFor, type TelegramHandlers } from './commands.js';
import {
  callWithRetry,
  createTelegramTransport,
  recordTelegramMessage,
  type TelegramTransport,
} from './messages.js';

export interface TelegramMessage {
  message_id?: number;
  text?: string;
  from?: { id?: number };
  chat?: { id?: number; type?: string };
}

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
}

export type UpdateOutcome = 'ok' | 'unauthorized' | 'ignored' | 'error';

export interface TelegramBot {
  handleUpdate(update: TelegramUpdate): Promise<{ outcome: UpdateOutcome; action?: string }>;
  /** Bot API getMe: proves the token belongs to a real bot without exposing the token. */
  verifyIdentity(): Promise<TelegramIdentity>;
  start(): void;
  stop(): void;
  readonly running: boolean;
}

export interface TelegramIdentity {
  id: number;
  username: string;
  isBot: boolean;
}

const truncate = (text: string, max = 3900): string => (text.length > max ? `${text.slice(0, max - 10)}…` : text);

/**
 * Long-polling Telegram bot. Authorization is enforced on every update before any state is
 * read: only numeric user ids from TELEGRAM_ALLOWED_USER_IDS in a private chat get a reply,
 * and every update is recorded (never with the bot token).
 */
export function createTelegramBot({
  db,
  logger,
  token,
  allowedUserIds,
  handlers,
  transport,
  pollTimeoutSeconds = 25,
}: {
  db: Db;
  logger: Logger;
  token: string;
  allowedUserIds: number[];
  handlers: TelegramHandlers;
  transport?: TelegramTransport;
  pollTimeoutSeconds?: number;
}): TelegramBot {
  const send = transport ?? createTelegramTransport(token);
  const redactToken = (text: string): string => redact(text, [token]);

  let stopped = false;
  let running = false;
  let offset: number | undefined;
  const lastReplyAt = new Map<number, number>();
  const lastActionAt = new Map<string, number>();
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const reply = async (chatId: number | undefined, text: string, kind: string): Promise<boolean> => {
    if (!chatId) return false;
    try {
      await send.call('sendMessage', { chat_id: chatId, text: truncate(text), disable_web_page_preview: true });
      recordTelegramMessage(db, {
        direction: 'out',
        chatId,
        kind,
        status: 'sent',
        preview: redactToken(text),
      });
      return true;
    } catch (err) {
      const detail = redactToken(String(err));
      logger.warn('telegram', 'Reply failed', { detail });
      recordTelegramMessage(db, { direction: 'out', chatId, kind, status: 'failed', detail });
      return false;
    }
  };

  const handleUpdate = async (update: TelegramUpdate): Promise<{ outcome: UpdateOutcome; action?: string }> => {
    const message = update.message;
    const userId = message?.from?.id;
    const chatId = message?.chat?.id;
    const chatType = message?.chat?.type;
    const text = message?.text;

    if (!message || typeof text !== 'string' || !text.trim()) return { outcome: 'ignored' };
    const firstToken = text.trim().split(/\s+/)[0]?.slice(0, 32) ?? '';
    const authorized = isAuthorizedUserId(userId, allowedUserIds);

    if (!authorized || chatType !== 'private') {
      recordTelegramMessage(db, {
        direction: 'in',
        chatId,
        userId,
        kind: firstToken,
        status: 'rejected',
        detail: authorized ? 'non_private_chat' : 'unauthorized_user',
        preview: firstToken,
      });
      // Log the id only: an unauthorized sender must never learn anything about the system.
      logger.warn('telegram', 'Rejected Telegram update', {
        userId: userId ?? null,
        reason: authorized ? 'non_private_chat' : 'unauthorized_user',
      });
      if (authorized && chatId) {
        // Authorized user writing from a group: say nothing in the group.
        return { outcome: 'unauthorized' };
      }
      const nowMs = Date.now();
      const last = userId ? lastReplyAt.get(userId) ?? 0 : 0;
      if (chatId && nowMs - last > 30_000) {
        if (userId) lastReplyAt.set(userId, nowMs);
        await reply(chatId, 'Unauthorized.', 'auth');
      }
      return { outcome: 'unauthorized' };
    }

    const command = `/` + (firstToken.slice(1).split('@')[0] ?? '').toLowerCase();
    const limit = repeatLimitMsFor(command);
    if (limit > 0) {
      const last = lastActionAt.get(command) ?? 0;
      if (Date.now() - last < limit) {
        await reply(chatId, 'Please wait before repeating that command.', 'cooldown');
        return { outcome: 'ok', action: 'cooldown' };
      }
      lastActionAt.set(command, Date.now());
    }

    recordTelegramMessage(db, {
      direction: 'in',
      chatId,
      userId,
      kind: command,
      status: 'accepted',
      preview: redactToken(text),
    });

    try {
      const result = await handleTelegramCommand(text, { db, logger, handlers });
      await reply(chatId, result.reply, result.action);
      return { outcome: 'ok', action: result.action };
    } catch (err) {
      logger.error('telegram', 'Command failed', { error: redactToken(String(err)) });
      await reply(chatId, 'Command failed. See the dashboard logs.', 'error');
      return { outcome: 'error' };
    }
  };

  const loop = async (): Promise<void> => {
    running = true;
    let backoffMs = 5_000;
    while (!stopped) {
      try {
        const updates = (await send.call('getUpdates', {
          ...(offset !== undefined ? { offset } : {}),
          timeout: pollTimeoutSeconds,
          allowed_updates: ['message'],
        })) as TelegramUpdate[] | undefined;
        backoffMs = 5_000;
        for (const update of Array.isArray(updates) ? updates : []) {
          if (typeof update.update_id === 'number') offset = Math.max(offset ?? 0, update.update_id + 1);
          await handleUpdate(update);
        }
      } catch (err) {
        if (stopped) break;
        const detail = redactToken(String(err));
        logger.warn('telegram', 'Polling failed; backing off', { detail, backoffMs });
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 120_000);
      }
    }
    running = false;
  };

  return {
    handleUpdate,
    async verifyIdentity(): Promise<TelegramIdentity> {
      const me = (await callWithRetry(send, 'getMe')) as
        | { id?: number; username?: string; is_bot?: boolean }
        | undefined;
      if (!me || typeof me.id !== 'number' || me.is_bot !== true) {
        throw new Error('telegram getMe returned no bot identity');
      }
      return { id: me.id, username: me.username ?? '', isBot: true };
    },
    start() {
      if (running || stopped) return;
      stopped = false;
      logger.info('telegram', `Telegram bot polling started for ${allowedUserIds.length} authorized user(s)`);
      void loop();
    },
    stop() {
      stopped = true;
      running = false;
      logger.info('telegram', 'Telegram bot stopped');
    },
    get running() {
      return running;
    },
  };
}
