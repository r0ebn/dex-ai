import { describe, expect, it } from 'vitest';
import { createTelegramNotifier, type TelegramTransport } from '../src/telegram/messages.js';
import { exitLabel } from '../src/scheduler/scheduler.js';
import { buyNotificationText } from '../src/scanner/scanner.js';
import { makeDb, settingsOf } from './helpers.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

function transport() {
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const impl: TelegramTransport = {
    async call(method, payload) {
      calls.push({ method, payload });
      return { ok: true, result: { message_id: calls.length } };
    },
  };
  return { impl, calls };
}

function kinds(db: ReturnType<typeof makeDb>) {
  return (db.prepare(`SELECT kind, status, preview FROM telegram_messages ORDER BY id`).all() as {
    kind: string;
    status: string;
    preview: string;
  }[]);
}

describe('notification labels', () => {
  it('names a closed position by the reason a reader expects', () => {
    expect(exitLabel('take_profit')).toBe('TAKE-PROFIT');
    expect(exitLabel('stop_loss')).toBe('STOP-LOSS');
    expect(exitLabel('trailing_stop')).toBe('TRAILING-STOP');
    expect(exitLabel('momentum_reversal')).toBe('MOMENTUM-EXIT');
    expect(exitLabel('manual_close')).toBe('MANUAL-CLOSE');
  });
});

describe('outbound notification kinds', () => {
  it('delivers and records startup, buy, exit and recovery messages', async () => {
    const db = makeDb();
    settingsOf(db); // seeds defaults
    // Outbound events are off by default (and in production until an operator opts in).
    db.prepare(`UPDATE settings SET value = 'true' WHERE key = 'telegram_enabled'`).run();
    const { impl, calls } = transport();
    const notifier = createTelegramNotifier({ db, logger, token: '123:abc', chatIds: [42], transport: impl });

    await notifier.notify('startup', 'Trader online — PAPER mode, active · live trading OFF');
    await notifier.notify('buy', 'BUY #1 ABC $75.00 @ $0.001234 · impact 0.15% · fee $0.21 · PAPER');
    await notifier.notify('exit', 'SELL #1 ABC — TAKE-PROFIT: +$3.10 @ $0.0014');
    await notifier.notify('recovery', 'Scan recovered after 3 degraded runs');

    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.method === 'sendMessage' && c.payload.chat_id === 42)).toBe(true);
    expect(kinds(db).map((r) => [r.kind, r.status])).toEqual([
      ['startup', 'sent'],
      ['buy', 'sent'],
      ['exit', 'sent'],
      ['recovery', 'sent'],
    ]);
    expect(kinds(db)[1]?.preview).toContain('BUY #1');
  });

  it('stays silent when outbound events are switched off', async () => {
    const db = makeDb();
    db.prepare(`UPDATE settings SET value = 'false' WHERE key = 'telegram_enabled'`).run();
    const { impl, calls } = transport();
    const notifier = createTelegramNotifier({ db, logger, token: '123:abc', chatIds: [42], transport: impl });

    expect(notifier.enabled()).toBe(false);
    await notifier.notify('buy', 'BUY #1 ABC $75.00');
    expect(calls).toHaveLength(0);
    expect(kinds(db)).toHaveLength(0);
  });
});

describe('BUY notification text', () => {
  it('names the fill price, impact and fee so an entry cost is visible in the message', () => {
    const text = buyNotificationText(
      { symbol: 'BONK', mint: 'So11111111111111111111111111111111111111112' },
      { positionId: 7, sizeUsd: 25, fillPrice: 0.0012345, priceImpactPct: 0.15, feeUsd: 0.0263 },
    );
    expect(text).toBe('BUY #7 BONK $25.00 @ $0.0012345 · impact 0.15% · fee $0.03 · PAPER');
  });

  it('falls back to the mint prefix and omits unknown numbers', () => {
    const text = buyNotificationText(
      { symbol: null, mint: 'AbCdEfGhIjKlMnOpQrStUvWxYz' },
      { positionId: null, sizeUsd: 10, fillPrice: null, priceImpactPct: null, feeUsd: null },
    );
    expect(text).toContain('BUY #? AbCdEf');
    expect(text).not.toContain('impact');
    expect(text).not.toContain('fee');
  });
});
