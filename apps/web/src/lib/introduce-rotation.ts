/**
 * Who you were already shown under "you can help", kept in this browser. A
 * line that led the list on two different days without you acting on it
 * gives way to the others; reloading the page, or coming back the same day,
 * changes nothing. After a week it is forgotten and can lead again.
 */
const KEY = "index.introduce.seen";
const FORGET_MS = 7 * 24 * 60 * 60 * 1000;
/** Led the list on this many different days with nothing done: it steps back. */
const DAYS_BEFORE_STEPPING_BACK = 2;

/** n: on how many different days it led. at: the last time. */
export type Seen = Record<string, { n: number; at: number }>;

/** A person on Index, or one of your contacts, as a key in the record. */
export const memberKey = (userId: string) => `m:${userId}`;
export const contactKey = (contactId: string) => `c:${contactId}`;

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** What this browser remembers showing, without what is old enough to forget. Empty when storage is unavailable. */
export function readSeen(now = Date.now()): Seen {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Seen;
    return Object.fromEntries(Object.entries(stored).filter(([, v]) => v && Number.isFinite(v.n) && now - v.at < FORGET_MS));
  } catch {
    return {};
  }
}

/** These lines led the list on this visit. Counted once a day each, however often the page is opened. */
export function markSeen(keys: string[], now = Date.now()): void {
  if (!keys.length) return;
  try {
    const seen = readSeen(now);
    for (const key of keys) {
      const before = seen[key];
      if (before && sameDay(before.at, now)) continue;
      seen[key] = { n: (before?.n ?? 0) + 1, at: now };
    }
    localStorage.setItem(KEY, JSON.stringify(seen));
  } catch { /* private window: every visit starts from the best */ }
}

/**
 * Whether a line was put in front of you on enough earlier days, with
 * nothing done, to step back. Today's own showing doesn't count against it,
 * so the list holds still all day.
 */
export function steppedBack(seen: Seen, key: string, now = Date.now()): boolean {
  const entry = seen[key];
  if (!entry) return false;
  const earlierDays = sameDay(entry.at, now) ? entry.n - 1 : entry.n;
  return earlierDays >= DAYS_BEFORE_STEPPING_BACK;
}
