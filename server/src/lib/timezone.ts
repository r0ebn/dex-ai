/**
 * The operator's calendar timezone.
 *
 * A self-hosted engine must not inherit the developer's clock. `DEX_AI_TIME_ZONE`
 * accepts an IANA name such as `Asia/Jakarta`, `Europe/London` or
 * `America/New_York`; without it, the machine's own timezone is used. An invalid
 * configured value falls back to UTC rather than silently using somebody else's
 * local day. Calendar bounds are found as instants, so 23/25-hour daylight-saving
 * days and skipped midnights stay honest.
 */

export interface CalendarDay {
  dayKey: string;
  startIso: string;
  endIso: string;
  hour: number;
  timeZone: string;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function validTimeZone(value: string | undefined): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: candidate }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function configuredTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DEX_AI_TIME_ZONE?.trim()) return validTimeZone(env.DEX_AI_TIME_ZONE) ?? 'UTC';
  return validTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC';
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

function partsAt(instant: Date, timeZone: string): ZonedParts {
  const values = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(instant)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<string, number>;
  return {
    year: values.year!,
    month: values.month!,
    day: values.day!,
    hour: values.hour! % 24,
  };
}

const dateNumber = (year: number, month: number, day: number): number => year * 10_000 + month * 100 + day;

/** First instant whose local calendar date is the requested date (or later, if a zone skips it). */
function startOfZonedDate(year: number, month: number, day: number, timeZone: string): number {
  const target = dateNumber(year, month, day);
  const wall = Date.UTC(year, month - 1, day);
  let low = wall - 48 * 3_600_000;
  let high = wall + 48 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const parts = partsAt(new Date(middle), timeZone);
    if (dateNumber(parts.year, parts.month, parts.day) < target) low = middle;
    else high = middle;
  }
  return high;
}

export function calendarDay(now: Date, timeZone = configuredTimeZone()): CalendarDay {
  const zone = validTimeZone(timeZone) ?? 'UTC';
  const parts = partsAt(now, zone);
  const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  const start = startOfZonedDate(parts.year, parts.month, parts.day, zone);
  const end = startOfZonedDate(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), zone);
  return {
    dayKey: `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`,
    startIso: new Date(start).toISOString(),
    endIso: new Date(end).toISOString(),
    hour: parts.hour,
    timeZone: zone,
  };
}

export function localDayStart(now = new Date(), timeZone = configuredTimeZone()): Date {
  return new Date(calendarDay(now, timeZone).startIso);
}
