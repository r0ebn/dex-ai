import { describe, expect, it } from 'vitest';
import { calendarDay, configuredTimeZone, localDayStart } from '../src/lib/timezone.js';

describe('operator timezone', () => {
  it('uses an explicitly configured IANA zone and rejects an invalid one to UTC', () => {
    expect(configuredTimeZone({ DEX_AI_TIME_ZONE: 'Asia/Jakarta' })).toBe('Asia/Jakarta');
    expect(configuredTimeZone({ DEX_AI_TIME_ZONE: 'not/a-zone' })).toBe('UTC');
  });

  it('finds exact local-day bounds instead of inheriting the developer clock', () => {
    expect(calendarDay(new Date('2026-12-04T13:30:00.000Z'), 'Asia/Makassar')).toMatchObject({
      dayKey: '2026-12-04',
      startIso: '2026-12-03T16:00:00.000Z',
      endIso: '2026-12-04T16:00:00.000Z',
      hour: 21,
      timeZone: 'Asia/Makassar',
    });
    expect(localDayStart(new Date('2026-12-04T13:30:00.000Z'), 'UTC').toISOString()).toBe(
      '2026-12-04T00:00:00.000Z',
    );
  });

  it('keeps daylight-saving days at their real 23 and 25 hours', () => {
    const spring = calendarDay(new Date('2026-03-08T17:00:00.000Z'), 'America/New_York');
    const fall = calendarDay(new Date('2026-11-01T17:00:00.000Z'), 'America/New_York');
    expect(spring.dayKey).toBe('2026-03-08');
    expect(Date.parse(spring.endIso) - Date.parse(spring.startIso)).toBe(23 * 3_600_000);
    expect(fall.dayKey).toBe('2026-11-01');
    expect(Date.parse(fall.endIso) - Date.parse(fall.startIso)).toBe(25 * 3_600_000);
  });
});
