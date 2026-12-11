import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, settingsOf } from './helpers.js';
import type { Db } from '../src/db/client.js';

const scanResults: { errors: string[] }[] = [];
const runScan = vi.fn(async () => {
  const next = scanResults.shift() ?? { errors: [] };
  return {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    discovered: 4,
    priced: 4,
    scored: 4,
    decisions: { buy: 0, wait: 4, reject: 0 },
    executed: 0,
    blocked: [],
    chart: [],
    errors: next.errors,
    skipped: false,
    top: [],
  };
});

vi.mock('../src/scanner/scanner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/scanner/scanner.js')>();
  return { ...actual, runScan: (...args: unknown[]) => runScan(...(args as [])), isScanning: () => false };
});

const { createScheduler, shouldAnnounceFailure } = await import('../src/scheduler/scheduler.js');

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

/** Advance one scheduler cycle: the first tick fires after 2 s, the rest after the scan interval. */
async function tick(ms: number, first: boolean) {
  await vi.advanceTimersByTimeAsync(first ? 2_000 : ms);
}

function scanMessages(notify: ReturnType<typeof vi.fn>, kind: string): string[] {
  return notify.mock.calls.filter((call) => call[0] === kind).map((call) => String(call[1]));
}

describe('failure announcement cadence', () => {
  it('announces the 1st, 2nd, 4th and 8th consecutive failure and nothing in between', () => {
    const announced = Array.from({ length: 17 }, (_, i) => i + 1).filter(shouldAnnounceFailure);
    expect(announced).toEqual([1, 2, 4, 8, 16]);
    expect(shouldAnnounceFailure(0)).toBe(false);
  });
});

describe('scheduler notifications', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    scanResults.length = 0;
    runScan.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function start(db: Db) {
    const notify = vi.fn().mockResolvedValue(undefined);
    const scheduler = createScheduler({
      db,
      market: {} as never,
      logger,
      telegram: { notify } as never,
    });
    scheduler.start();
    return { notify, scheduler };
  }

  it('reports a single degraded run at once, then the recovery, instead of staying silent', async () => {
    const db = makeDb();
    settingsOf(db);
    db.prepare(`UPDATE settings SET value = '30' WHERE key = 'scan_interval_seconds'`).run();
    scanResults.push({ errors: ['dexscreener: 429 for token list'] });
    scanResults.push({ errors: [] });

    const { notify, scheduler } = start(db);
    await tick(0, true);
    await tick(30_000, false);
    scheduler.stop();

    expect(scanMessages(notify, 'scan')).toEqual(['Scan degraded (1 in a row): dexscreener: 429 for token list']);
    expect(scanMessages(notify, 'recovery')).toEqual([
      'Scan recovered after 1 degraded run · 4/4 priced · 0 buy / 4 wait / 0 reject',
    ]);
  });

  it('thins out repeated alerts geometrically and announces recovery once', async () => {
    const db = makeDb();
    settingsOf(db);
    db.prepare(`UPDATE settings SET value = '30' WHERE key = 'scan_interval_seconds'`).run();
    for (let i = 0; i < 5; i += 1) scanResults.push({ errors: [`rpc down (${i})`] });
    scanResults.push({ errors: [] });

    const { notify, scheduler } = start(db);
    await tick(0, true);
    for (let i = 0; i < 5; i += 1) await tick(30_000, false);
    scheduler.stop();

    const degraded = scanMessages(notify, 'scan');
    expect(degraded).toHaveLength(3);
    expect(degraded[0]).toContain('(1 in a row)');
    expect(degraded[1]).toContain('(2 in a row)');
    expect(degraded[2]).toContain('(4 in a row)');
    expect(scanMessages(notify, 'recovery')).toHaveLength(1);
    expect(scanMessages(notify, 'recovery')[0]).toContain('after 5 degraded runs');
  });
});
