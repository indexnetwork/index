/** Turn free/busy results into a short list of suggested meeting windows. */

export interface AvailabilitySlot {
  start: string;
  end: string;
  label: string;
}

const MIN_SLOT_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_SLOTS = 8;
const DEFAULT_TIME_ZONE = 'America/Chicago';
const WORK_START_HOUR = 9;
const WORK_END_HOUR = 17;
const WEEKEND = new Set(['Sat', 'Sun']);

export function formatSlotLabel(startIso: string, endIso: string, timeZone: string): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(start);
  const t1 = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(start);
  const t2 = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(end);
  const tz = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short', timeZone, hour: 'numeric' })
    .formatToParts(start)
    .find((part) => part.type === 'timeZoneName')?.value ?? timeZone;
  return `${day}, ${t1}–${t2} ${tz}`;
}

type Interval = { start: Date; end: Date };

function asInterval(value: unknown, minMs = MIN_SLOT_MS): Interval | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { start?: unknown; end?: unknown };
  if (typeof record.start !== 'string' || typeof record.end !== 'string') return null;
  const start = new Date(record.start);
  const end = new Date(record.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end.getTime() <= start.getTime()) {
    return null;
  }
  if (end.getTime() - start.getTime() < minMs) return null;
  return { start, end };
}

function payloadTimeZone(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as { timezone?: unknown; timeZone?: unknown };
  if (typeof record.timezone === 'string' && record.timezone) return record.timezone;
  if (typeof record.timeZone === 'string' && record.timeZone) return record.timeZone;
  return null;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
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
    weekday: parts.weekday,
  };
}

/** Instant corresponding to a wall-clock time in `timeZone`. */
export function instantFromZoned(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): Date {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 4; i += 1) {
    const actual = zonedParts(new Date(guess), timeZone);
    const wanted = Date.UTC(year, month - 1, day, hour, minute, 0);
    const got = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0);
    const delta = wanted - got;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess);
}

function eachLocalDay(windowStart: Date, windowEnd: Date, timeZone: string): ZonedParts[] {
  const days: ZonedParts[] = [];
  const seen = new Set<string>();
  let cursor = windowStart.getTime();
  const stop = windowEnd.getTime() + 12 * HOUR_MS;
  while (cursor <= stop && days.length < 14) {
    const parts = zonedParts(new Date(cursor), timeZone);
    const key = `${parts.year}-${parts.month}-${parts.day}`;
    if (!seen.has(key)) {
      seen.add(key);
      days.push(parts);
    }
    cursor += 12 * HOUR_MS;
  }
  return days;
}

function subtractBusy(window: Interval, busy: Interval[]): Interval[] {
  let open: Interval[] = [{ start: new Date(window.start), end: new Date(window.end) }];
  const ordered = [...busy].sort((a, b) => a.start.getTime() - b.start.getTime());
  for (const block of ordered) {
    const next: Interval[] = [];
    for (const slot of open) {
      if (block.end.getTime() <= slot.start.getTime() || block.start.getTime() >= slot.end.getTime()) {
        next.push(slot);
        continue;
      }
      if (block.start.getTime() > slot.start.getTime()) {
        next.push({ start: slot.start, end: new Date(Math.min(block.start.getTime(), slot.end.getTime())) });
      }
      if (block.end.getTime() < slot.end.getTime()) {
        next.push({ start: new Date(Math.max(block.end.getTime(), slot.start.getTime())), end: slot.end });
      }
    }
    open = next;
  }
  return open.filter((slot) => slot.end.getTime() - slot.start.getTime() >= MIN_SLOT_MS);
}

/** Invert busy intervals into weekday work-hour free windows. */
export function freeFromBusy(
  busy: { start: string; end: string }[] | Interval[],
  windowStart: Date,
  windowEnd: Date,
  timeZone: string,
): Interval[] {
  const blocks: Interval[] = busy
    .map((item) => asInterval(item, 0))
    .filter((item): item is Interval => !!item);
  const free: Interval[] = [];
  for (const day of eachLocalDay(windowStart, windowEnd, timeZone)) {
    if (WEEKEND.has(day.weekday)) continue;
    const start = instantFromZoned(timeZone, day.year, day.month, day.day, WORK_START_HOUR, 0);
    const end = instantFromZoned(timeZone, day.year, day.month, day.day, WORK_END_HOUR, 0);
    const clippedStart = new Date(Math.max(start.getTime(), windowStart.getTime()));
    const clippedEnd = new Date(Math.min(end.getTime(), windowEnd.getTime()));
    if (clippedEnd.getTime() - clippedStart.getTime() < MIN_SLOT_MS) continue;
    free.push(...subtractBusy({ start: clippedStart, end: clippedEnd }, blocks));
  }
  return free;
}

function collectFree(data: unknown, windowStart: Date, windowEnd: Date, timeZone: string): Interval[] {
  if (!data || typeof data !== 'object') return [];
  const record = data as { free?: unknown; busy?: unknown };
  const fromFree = Array.isArray(record.free)
    ? record.free.map((item) => asInterval(item)).filter((item): item is Interval => !!item)
    : [];
  if (fromFree.length > 0) return fromFree;
  if (Array.isArray(record.busy)) {
    const busy = record.busy
      .map((item) => asInterval(item, 0))
      .filter((item): item is Interval => !!item)
      .map((item) => ({ start: item.start.toISOString(), end: item.end.toISOString() }));
    return freeFromBusy(busy, windowStart, windowEnd, timeZone);
  }
  return [];
}

/** Clip intervals to the future and merge overlaps, earliest first. */
function normalizeIntervals(intervals: Interval[], windowStart: Date, windowEnd: Date): Interval[] {
  const now = new Date();
  const clipped = intervals
    .map((interval) => ({
      start: new Date(Math.max(interval.start.getTime(), windowStart.getTime(), now.getTime())),
      end: new Date(Math.min(interval.end.getTime(), windowEnd.getTime())),
    }))
    .filter((interval) => interval.end.getTime() - interval.start.getTime() >= MIN_SLOT_MS)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: Interval[] = [];
  for (const interval of clipped) {
    const last = merged[merged.length - 1];
    if (last && interval.start.getTime() <= last.end.getTime()) {
      last.end = new Date(Math.max(last.end.getTime(), interval.end.getTime()));
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  return merged;
}

function snapToNextHalfHour(date: Date, timeZone: string): Date {
  const parts = zonedParts(date, timeZone);
  const remainder = parts.minute % 30;
  const needsSnap = remainder !== 0 || date.getSeconds() !== 0 || date.getMilliseconds() !== 0;
  if (!needsSnap) return date;
  const { year, month, day } = parts;
  let { hour } = parts;
  const minute = remainder === 0 || parts.minute < 30 ? 30 : 0;
  if (parts.minute >= 30) hour += 1;
  if (hour >= 24) {
    const nextDay = new Date(instantFromZoned(timeZone, year, month, day, 23, 59).getTime() + 60_000);
    const next = zonedParts(nextDay, timeZone);
    return instantFromZoned(timeZone, next.year, next.month, next.day, 0, 0);
  }
  return instantFromZoned(timeZone, year, month, day, hour, minute);
}

/** Prefer hour-long meeting windows when a free block is a long work-day span. */
function splitLongWindows(intervals: Interval[], timeZone: string): Interval[] {
  const out: Interval[] = [];
  for (const interval of intervals) {
    const duration = interval.end.getTime() - interval.start.getTime();
    if (duration < 2 * HOUR_MS) {
      out.push(interval);
      continue;
    }
    let cursor = snapToNextHalfHour(interval.start, timeZone).getTime();
    while (cursor + HOUR_MS <= interval.end.getTime() && out.length < MAX_SLOTS) {
      out.push({ start: new Date(cursor), end: new Date(cursor + HOUR_MS) });
      cursor += HOUR_MS;
    }
  }
  return out;
}

export function slotsFromAvailability(
  payloads: unknown[],
  opts?: { start?: string; end?: string; timeZone?: string },
): { slots: AvailabilitySlot[]; timeZone: string } {
  const timeZone = opts?.timeZone
    || payloads.map(payloadTimeZone).find((value): value is string => !!value)
    || DEFAULT_TIME_ZONE;
  const windowStart = opts?.start ? new Date(opts.start) : new Date();
  const windowEnd = opts?.end ? new Date(opts.end) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const intervals = splitLongWindows(normalizeIntervals(
    payloads.flatMap((payload) => collectFree(payload, windowStart, windowEnd, timeZone)),
    windowStart,
    windowEnd,
  ), timeZone);
  const slots = intervals.slice(0, MAX_SLOTS).map((interval) => {
    const start = interval.start.toISOString();
    const end = interval.end.toISOString();
    return { start, end, label: formatSlotLabel(start, end, timeZone) };
  });
  return { slots, timeZone };
}

export function suggestedTimesText(slots: AvailabilitySlot[]): string {
  if (slots.length === 0) return 'I connected a calendar, but I do not have any free windows in the next 7 days.';
  const lines = slots.map((slot) => `- ${slot.label}`);
  return `Here are times that work for me over the next 7 days:\n\n${lines.join('\n')}`;
}
