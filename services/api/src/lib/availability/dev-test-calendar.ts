/**
 * Local no-op calendar used to exercise integrations in development.
 * Busy blocks are computed on demand and are never stored.
 */
export const DEV_TEST_PLUGIN_SLUG = 'dev-test-calendar';
export const DEV_TEST_CONNECTOR_ID = 'dev-test-calendar';
export const DEV_TEST_ACCOUNT_EMAIL = 'dev-test@index.local';
export const DEV_TEST_PROVIDER_ACCOUNT = 'dev-test';
export const DEV_TEST_PLACEHOLDER_SECRET = 'dev-test-placeholder';
export const DEV_TEST_TIME_ZONE = 'America/Chicago';

const WORK_DAYS = new Set([1, 2, 3, 4, 5]); // Mon-Fri, Date.getUTC* after conversion
const BUSY_HOURS = [
  { startHour: 12, endHour: 13 },
  { startHour: 16, endHour: 17 },
] as const;

export function isDevTestCalendar(pluginSlug: string, connectorId?: string): boolean {
  return pluginSlug === DEV_TEST_PLUGIN_SLUG && (connectorId === undefined || connectorId === DEV_TEST_CONNECTOR_ID);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function partsInZone(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: string } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: parts.weekday ?? '',
  };
}

/** Convert a wall-clock time in `timeZone` to a UTC Date. */
export function zonedLocalToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const parts = partsInZone(new Date(utcGuess), timeZone);
  const asIfLocal = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  return new Date(utcGuess - (asIfLocal - utcGuess));
}

function weekdayNumber(year: number, month: number, day: number, timeZone: string): number {
  // 0 Sun .. 6 Sat in the zone
  const date = zonedLocalToUtc(year, month, day, 12, 0, timeZone);
  const weekday = partsInZone(date, timeZone).weekday;
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
}

function addDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/**
 * Deterministic weekday busy blocks (noon–1pm and 4–5pm) in America/Chicago,
 * clipped to the requested window. Nothing is read from or written to storage.
 */
export function queryDevTestFreeBusy(window: { start: string; end: string }, timeZone = DEV_TEST_TIME_ZONE): { busy: { start: string; end: string }[]; timeZone: string } {
  const start = new Date(window.start);
  const end = new Date(window.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return { busy: [], timeZone };
  }
  const startParts = partsInZone(start, timeZone);
  const endParts = partsInZone(new Date(end.getTime() - 1), timeZone);
  const busy: { start: string; end: string }[] = [];
  let cursor = { year: startParts.year, month: startParts.month, day: startParts.day };
  const last = `${endParts.year}-${pad(endParts.month)}-${pad(endParts.day)}`;
  for (let i = 0; i < 31; i += 1) {
    const key = `${cursor.year}-${pad(cursor.month)}-${pad(cursor.day)}`;
    const weekday = weekdayNumber(cursor.year, cursor.month, cursor.day, timeZone);
    if (WORK_DAYS.has(weekday)) {
      for (const block of BUSY_HOURS) {
        const blockStart = zonedLocalToUtc(cursor.year, cursor.month, cursor.day, block.startHour, 0, timeZone);
        const blockEnd = zonedLocalToUtc(cursor.year, cursor.month, cursor.day, block.endHour, 0, timeZone);
        const clippedStart = new Date(Math.max(blockStart.getTime(), start.getTime()));
        const clippedEnd = new Date(Math.min(blockEnd.getTime(), end.getTime()));
        if (clippedEnd > clippedStart) {
          busy.push({ start: clippedStart.toISOString(), end: clippedEnd.toISOString() });
        }
      }
    }
    if (key === last) break;
    cursor = addDays(cursor.year, cursor.month, cursor.day, 1);
  }
  return { busy, timeZone };
}

export function devTestAccountEmail(index: number): string {
  return index === 0 ? DEV_TEST_ACCOUNT_EMAIL : `dev-test+${index + 1}@index.local`;
}
