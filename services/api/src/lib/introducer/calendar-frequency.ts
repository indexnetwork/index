import { log } from '../log';

const logger = log.lib.from('introducer/calendar-frequency');

export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';

const EVENTS_API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
/** How far back meetings count. */
const LOOKBACK_DAYS = 365;
/** A meeting with more people than this is a call or an event, not time with someone. */
const MAX_ATTENDEES = 8;
const PAGE_SIZE = 2500;
const MAX_PAGES = 8;

interface CalendarEvent {
  status?: string;
  attendees?: { email?: string; self?: boolean; resource?: boolean; responseStatus?: string }[];
}

/**
 * How often the member met each address: lowercased address to the number of
 * meetings on their primary calendar in the past year that both were invited
 * to (once per meeting). Skips cancelled meetings, ones the member declined,
 * and ones with more than 8 people. Reads attendee lists only.
 * @returns null when Google refuses (401/403), fails partway or sends an unreadable body, so the caller ranks without it.
 */
export async function meetingFrequency(accessToken: string): Promise<Map<string, number> | null> {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const counts = new Map<string, number>();
  const now = new Date();
  const from = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);

  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({
      timeMin: from.toISOString(),
      timeMax: now.toISOString(),
      singleEvents: 'true',
      maxResults: String(PAGE_SIZE),
      fields: 'items(status,attendees(email,self,resource,responseStatus)),nextPageToken',
      ...(pageToken ? { pageToken } : {}),
    });
    const res = await fetch(`${EVENTS_API}?${query}`, { headers }).catch(() => null);
    if (!res?.ok) {
      logger.warn('Calendar list refused', { status: res?.status ?? 'network' });
      return null;
    }
    const body = await res.json().catch(() => null) as { items?: CalendarEvent[]; nextPageToken?: string } | null;
    if (!body) {
      logger.warn('Calendar list unreadable');
      return null;
    }
    for (const event of body.items ?? []) {
      const attendees = (event.attendees ?? []).filter((a) => !a.resource && a.email);
      if (event.status === 'cancelled' || attendees.length < 2 || attendees.length > MAX_ATTENDEES) continue;
      if (attendees.some((a) => a.self && a.responseStatus === 'declined')) continue;
      const others = new Set(attendees.filter((a) => !a.self).map((a) => a.email!.toLowerCase()));
      for (const address of others) counts.set(address, (counts.get(address) ?? 0) + 1);
    }
    pageToken = body.nextPageToken;
    if (!pageToken) break;
  }
  return counts;
}

/** Two counts per address, added; null when neither was read. */
export function addCounts(a: Map<string, number> | null, b: Map<string, number> | null): Map<string, number> | null {
  if (!a || !b) return a ?? b;
  const sum = new Map(a);
  for (const [address, n] of b) sum.set(address, (sum.get(address) ?? 0) + n);
  return sum;
}
