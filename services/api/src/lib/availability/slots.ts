/** Turn free/busy MCP results into a short list of suggested meeting windows. */

export interface AvailabilitySlot {
  start: string;
  end: string;
  label: string;
}

const MIN_SLOT_MS = 30 * 60 * 1000;
const MAX_SLOTS = 8;
const DEFAULT_TIME_ZONE = 'America/Chicago';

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

function asInterval(value: unknown): { start: Date; end: Date } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { start?: unknown; end?: unknown };
  if (typeof record.start !== 'string' || typeof record.end !== 'string') return null;
  const start = new Date(record.start);
  const end = new Date(record.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end.getTime() - start.getTime() < MIN_SLOT_MS) {
    return null;
  }
  return { start, end };
}

function collectFree(data: unknown): { start: Date; end: Date }[] {
  if (!data || typeof data !== 'object') return [];
  const record = data as { free?: unknown; busy?: unknown; events?: unknown };
  const fromFree = Array.isArray(record.free) ? record.free.map(asInterval).filter((item): item is { start: Date; end: Date } => !!item) : [];
  if (fromFree.length > 0) return fromFree;
  return [];
}

/** Clip intervals to the future and merge overlaps, earliest first. */
function normalizeIntervals(intervals: { start: Date; end: Date }[], windowStart: Date, windowEnd: Date): { start: Date; end: Date }[] {
  const now = new Date();
  const clipped = intervals
    .map((interval) => ({
      start: new Date(Math.max(interval.start.getTime(), windowStart.getTime(), now.getTime())),
      end: new Date(Math.min(interval.end.getTime(), windowEnd.getTime())),
    }))
    .filter((interval) => interval.end.getTime() - interval.start.getTime() >= MIN_SLOT_MS)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: { start: Date; end: Date }[] = [];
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

export function slotsFromAvailability(
  payloads: unknown[],
  opts?: { start?: string; end?: string; timeZone?: string },
): { slots: AvailabilitySlot[]; timeZone: string } {
  const timeZone = opts?.timeZone
    || payloads.map((payload) => (payload && typeof payload === 'object' && typeof (payload as { timezone?: unknown }).timezone === 'string'
      ? (payload as { timezone: string }).timezone
      : null)).find((value): value is string => !!value)
    || DEFAULT_TIME_ZONE;
  const windowStart = opts?.start ? new Date(opts.start) : new Date();
  const windowEnd = opts?.end ? new Date(opts.end) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const intervals = normalizeIntervals(payloads.flatMap(collectFree), windowStart, windowEnd);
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
