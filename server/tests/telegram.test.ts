import { describe, expect, it } from 'vitest';
import { createTelegramBot } from '../src/telegram/bot.js';
import { parseAllowedUserIds, isAuthorizedUserId, validateBotConfig } from '../src/telegram/auth.js';
import { createTelegramNotifier, type TelegramTransport } from '../src/telegram/messages.js';
import { makeDb, quietLogger } from './helpers.js';
import type { TelegramHandlers } from '../src/telegram/commands.js';
import { settingsOf } from './helpers.js';

const TOKEN = '123456789:AAH-test-token-value-should-never-be-persisted';

function fakeTransport(record: { method: string; payload?: Record<string, unknown> }[]) {
  return {
    async call(method: string, payload?: Record<string, unknown>) {
      record.push({ method, payload });
      return method === 'getUpdates' ? [] : { message_id: 1 };
    },
  } satisfies TelegramTransport;
}

function handlers(overrides: Partial<TelegramHandlers> = {}): TelegramHandlers & { scans: number; stops: number; resumes: number } {
  const state = { scans: 0, stops: 0, resumes: 0 };
  return {
    ...state,
    get scans() {
      return state.scans;
    },
    get stops() {
      return state.stops;
    },
    get resumes() {
      return state.resumes;
    },
    async runScan() {
      state.scans += 1;
      return {
        discovered: 12,
        priced: 9,
        decisions: { buy: 1, wait: 2, reject: 6 },
        executed: 1,
        errors: [],
      };
    },
    async emergencyStop(reason: string) {
      state.stops += 1;
      return { tripped: ['emergency_stop'], reason };
    },
    resume() {
      state.resumes += 1;
      return { paused: false, stillBlocked: [] };
    },
    ...overrides,
  };
}

function update(text: string, from = 111, chatType = 'private') {
  return {
    update_id: 1,
    message: { text, from: { id: from }, chat: { id: from, type: chatType } },
  };
}

describe('Telegram authorization', () => {
  it('parses only numeric ids', () => {
    expect(parseAllowedUserIds('111, 222 abc -5 0 333')).toEqual([111, 222, 333]);
    expect(parseAllowedUserIds(undefined)).toEqual([]);
    expect(parseAllowedUserIds('@username')).toEqual([]);
    expect(isAuthorizedUserId(111, [111])).toBe(true);
    expect(isAuthorizedUserId(112, [111])).toBe(false);
    expect(isAuthorizedUserId(undefined, [111])).toBe(false);
  });

  it('answers an unknown user with a generic refusal and no system data', async () => {
    const db = makeDb();
    const sent: { method: string; payload?: Record<string, unknown> }[] = [];
    const bot = createTelegramBot({
      db,
      logger: quietLogger,
      token: TOKEN,
      allowedUserIds: [111],
      handlers: handlers(),
      transport: fakeTransport(sent),
    });

    const outcome = await bot.handleUpdate(update('/status', 999));
    expect(outcome.outcome).toBe('unauthorized');
    const replies = sent.filter((s) => s.method === 'sendMessage');
    expect(replies).toHaveLength(1);
    expect(replies[0]?.payload?.text).toBe('Unauthorized.');

    const rows = db
      .prepare(`SELECT direction, status, detail, preview FROM telegram_messages WHERE direction = 'in'`)
      .all() as { direction: string; status: string; detail: string; preview: string }[];
    expect(rows[0]).toMatchObject({ status: 'rejected', detail: 'unauthorized_user' });
    const stored = JSON.stringify(db.prepare('SELECT * FROM telegram_messages').all());
    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain('equity');
  });

  it('refuses an authorized user writing from a group chat', async () => {
    const db = makeDb();
    const sent: { method: string; payload?: Record<string, unknown> }[] = [];
    const bot = createTelegramBot({
      db,
      logger: quietLogger,
      token: TOKEN,
      allowedUserIds: [111],
      handlers: handlers(),
      transport: fakeTransport(sent),
    });
    const outcome = await bot.handleUpdate(update('/status', 111, 'group'));
    expect(outcome.outcome).toBe('unauthorized');
    expect(sent.filter((s) => s.method === 'sendMessage')).toHaveLength(0);
  });
});

describe('Telegram commands', () => {
  const makeBot = (deps: { handlers?: TelegramHandlers } = {}) => {
    const db = makeDb();
    const sent: { method: string; payload?: Record<string, unknown> }[] = [];
    const bot = createTelegramBot({
      db,
      logger: quietLogger,
      token: TOKEN,
      allowedUserIds: [111],
      handlers: deps.handlers ?? handlers(),
      transport: fakeTransport(sent),
    });
    return { db, bot, sent };
  };

  it('replies to /status with mode, equity, breakers and data age', async () => {
    const { bot, sent } = makeBot();
    const outcome = await bot.handleUpdate(update('/status'));
    expect(outcome.outcome).toBe('ok');
    const text = String(sent.find((s) => s.method === 'sendMessage')?.payload?.text);
    expect(text).toContain('Mode: paper');
    expect(text).toContain('Equity:');
    expect(text).toContain('Breakers:');
    expect(text).toContain('Data:');
  });

  it('answers /start with the command list and changes no state', async () => {
    const h = handlers();
    const { db, bot, sent } = makeBot({ handlers: h });
    const before = settingsOf(db);
    const outcome = await bot.handleUpdate(update('/start', 111));
    expect(outcome).toEqual({ outcome: 'ok', action: 'help' });
    const text = String(sent.find((s) => s.method === 'sendMessage')?.payload?.text);
    expect(text).toContain('/status');
    expect(text).toContain('/portfolio');
    expect(text).toContain('/emergency_stop');
    expect(h.scans).toBe(0);
    expect(h.stops).toBe(0);
    expect(settingsOf(db)).toEqual(before);
  });

  it('ignores /start from an unlisted user and still sends nothing useful', async () => {
    const { bot, sent } = makeBot();
    const outcome = await bot.handleUpdate(update('/start', 999));
    expect(outcome.outcome).toBe('unauthorized');
    const text = String(sent.find((s) => s.method === 'sendMessage')?.payload?.text ?? '');
    expect(text).toBe('Unauthorized.');
  });

  it('verifies bot identity through getMe without exposing the token', async () => {
    const calls: { method: string; payload?: Record<string, unknown> }[] = [];
    const db = makeDb();
    const bot = createTelegramBot({
      db,
      logger: quietLogger,
      token: TOKEN,
      allowedUserIds: [111],
      handlers: handlers(),
      transport: {
        async call(method: string, payload?: Record<string, unknown>) {
          calls.push({ method, payload });
          if (method === 'getMe') return { id: 987654321, is_bot: true, username: 'dex_ai_test_bot', first_name: 'DEX' };
          return { message_id: 2 };
        },
      } satisfies TelegramTransport,
    });
    const identity = await bot.verifyIdentity();
    expect(identity).toEqual({ id: 987654321, username: 'dex_ai_test_bot', isBot: true });
    expect(calls[0]?.method).toBe('getMe');
    expect(JSON.stringify(identity)).not.toContain(TOKEN.split(':')[1]!);
    expect(JSON.stringify(calls)).not.toContain(TOKEN.split(':')[1]!);
  });

  it('refuses to treat an API error or a non-bot as a valid identity', async () => {
    const make = (reply: unknown) =>
      createTelegramBot({
        db: makeDb(),
        logger: quietLogger,
        token: TOKEN,
        allowedUserIds: [111],
        handlers: handlers(),
        transport: { async call() { return reply; } } satisfies TelegramTransport,
      });
    await expect(make({ ok: false, error_code: 401, description: 'Unauthorized' }).verifyIdentity()).rejects.toThrow(
      /identity/i,
    );
    await expect(make({ id: 1, is_bot: false, username: 'human' }).verifyIdentity()).rejects.toThrow(/identity/i);
    await expect(make(undefined).verifyIdentity()).rejects.toThrow(/identity/i);
  });

  it('rejects invalid bot configuration before polling', () => {
    expect(validateBotConfig(undefined, '111')).toEqual({ ok: false, reason: 'missing_token' });
    expect(validateBotConfig('not-a-token', '111')).toEqual({ ok: false, reason: 'malformed_token' });
    expect(validateBotConfig(TOKEN, '')).toEqual({ ok: false, reason: 'empty_allowlist' });
    expect(validateBotConfig(TOKEN, 'abc 0 -5')).toEqual({ ok: false, reason: 'empty_allowlist' });
    expect(validateBotConfig(TOKEN, '111, 222 111')).toEqual({
      ok: true,
      config: { token: TOKEN, allowedUserIds: [111, 222] },
    });
    expect(JSON.stringify(validateBotConfig('not-a-token', '111'))).not.toContain('not-a-token');
  });

  it('does not stop trading without the CONFIRM word', async () => {
    const h = handlers();
    const { db, bot, sent } = makeBot({ handlers: h });
    await bot.handleUpdate(update('/emergency_stop'));
    expect(h.stops).toBe(0);
    expect(settingsOf(db).system_paused).toBe(false);
    expect(String(sent.find((s) => s.method === 'sendMessage')?.payload?.text)).toContain('/emergency_stop CONFIRM');
  });

  it('runs /emergency_stop CONFIRM through the handler', async () => {
    const h = handlers();
    const { bot, sent } = makeBot({ handlers: h });
    const outcome = await bot.handleUpdate(update('/emergency_stop CONFIRM'));
    expect(outcome.action).toBe('emergency_stop');
    expect(h.stops).toBe(1);
    expect(String(sent.find((s) => s.method === 'sendMessage')?.payload?.text)).toContain('EMERGENCY STOP engaged');
  });

  it('runs /scan and reports counts, with a cooldown', async () => {
    const h = handlers();
    const { bot, sent } = makeBot({ handlers: h });
    await bot.handleUpdate(update('/scan'));
    expect(h.scans).toBe(1);
    expect(String(sent[0]?.payload?.text)).toContain('9/12 priced');
    await bot.handleUpdate(update('/scan'));
    expect(h.scans).toBe(1);
  });

  it('answers /help and unknown commands without touching state', async () => {
    const { bot, sent } = makeBot();
    await bot.handleUpdate(update('/help'));
    expect(String(sent[0]?.payload?.text)).toContain('/status');
    await bot.handleUpdate(update('/rm_rf'));
    expect(String(sent[1]?.payload?.text)).toContain('Unknown command');
  });
});

describe('Telegram outbound events', () => {
  it('does nothing while telegram_enabled is false', async () => {
    const db = makeDb({ telegram_enabled: false });
    const sent: { method: string; payload?: Record<string, unknown> }[] = [];
    const notifier = createTelegramNotifier({
      db,
      logger: quietLogger,
      token: TOKEN,
      chatIds: [111],
      transport: fakeTransport(sent),
    });
    expect(notifier.enabled()).toBe(false);
    await notifier.notify('breaker', 'RPC breaker tripped');
    expect(sent).toHaveLength(0);
  });

  it('sends only to authorized chats and never stores the token', async () => {
    const db = makeDb({ telegram_enabled: true });
    const sent: { method: string; payload?: Record<string, unknown> }[] = [];
    const notifier = createTelegramNotifier({
      db,
      logger: quietLogger,
      token: TOKEN,
      chatIds: [111],
      transport: fakeTransport(sent),
    });
    expect(notifier.enabled()).toBe(true);
    await notifier.notify('breaker', 'RPC breaker tripped');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload?.chat_id).toBe(111);
    const stored = JSON.stringify(db.prepare('SELECT * FROM telegram_messages').all());
    expect(stored).not.toContain(TOKEN);
    expect(stored).toContain('RPC breaker tripped');
  });

  it('redacts the token from failed-send errors and records the failure', async () => {
    const db = makeDb({ telegram_enabled: true });
    const transport: TelegramTransport = {
      async call() {
        throw new Error(`telegram sendMessage failed for ${TOKEN}`);
      },
    };
    const notifier = createTelegramNotifier({ db, logger: quietLogger, token: TOKEN, chatIds: [111], transport });
    await notifier.notify('breaker', 'RPC breaker tripped');
    const row = db
      .prepare(`SELECT status, detail FROM telegram_messages WHERE direction = 'out'`)
      .get() as { status: string; detail: string };
    expect(row.status).toBe('failed');
    expect(row.detail).toContain('[redacted]');
    expect(row.detail).not.toContain(TOKEN);
  });
});

describe('Telegram transient network recovery', () => {
  const fetchFailed = (code: string): Error => {
    const err = new TypeError('fetch failed');
    (err as Error & { cause?: unknown }).cause = { code };
    return err;
  };

  it('retries a pre-connect failure and records exactly one sent message', async () => {
    const db = makeDb({ telegram_enabled: true });
    const sent: { method: string; payload?: Record<string, unknown> }[] = [];
    let attempts = 0;
    const transport: TelegramTransport = {
      async call(method, payload) {
        attempts += 1;
        if (attempts === 1) throw fetchFailed('ENOTFOUND');
        sent.push({ method, payload });
        return { ok: true };
      },
    };
    const notifier = createTelegramNotifier({ db, logger: quietLogger, token: TOKEN, chatIds: [111], transport });
    await notifier.notify('startup', 'Trader online');
    expect(attempts).toBe(2);
    expect(sent).toHaveLength(1);
    const rows = db
      .prepare(`SELECT status FROM telegram_messages WHERE direction = 'out'`)
      .all() as { status: string }[];
    expect(rows).toEqual([{ status: 'sent' }]);
  });

  it('never resends after a timeout or an HTTP error, which may already have been delivered', async () => {
    const db = makeDb({ telegram_enabled: true });
    let attempts = 0;
    const transport: TelegramTransport = {
      async call() {
        attempts += 1;
        throw new Error('telegram sendMessage failed: 502 Bad Gateway');
      },
    };
    const notifier = createTelegramNotifier({ db, logger: quietLogger, token: TOKEN, chatIds: [111], transport });
    await notifier.notify('startup', 'Trader online');
    expect(attempts).toBe(1);
  });

  it('gives up after the bounded attempts and keeps the engine running', async () => {
    const db = makeDb({ telegram_enabled: true });
    let attempts = 0;
    const transport: TelegramTransport = {
      async call() {
        attempts += 1;
        throw fetchFailed('EAI_AGAIN');
      },
    };
    const notifier = createTelegramNotifier({ db, logger: quietLogger, token: TOKEN, chatIds: [111], transport });
    await expect(notifier.notify('startup', 'Trader online')).resolves.toBeUndefined();
    expect(attempts).toBe(3);
    const row = db
      .prepare(`SELECT status FROM telegram_messages WHERE direction = 'out'`)
      .get() as { status: string };
    expect(row.status).toBe('failed');
  });

  it('verifyIdentity recovers from a transient connect failure', async () => {
    const db = makeDb({ telegram_enabled: true });
    let attempts = 0;
    const transport: TelegramTransport = {
      async call(method) {
        attempts += 1;
        if (attempts === 1) throw fetchFailed('ECONNREFUSED');
        if (method === 'getMe') return { id: 42, username: 'trader_bot', is_bot: true };
        return { ok: true };
      },
    };
    const bot = createTelegramBot({
      db,
      logger: quietLogger,
      token: TOKEN,
      allowedUserIds: [111],
      handlers: {} as never,
      transport,
    });
    await expect(bot.verifyIdentity()).resolves.toEqual({ id: 42, username: 'trader_bot', isBot: true });
    expect(attempts).toBe(2);
  });
});
