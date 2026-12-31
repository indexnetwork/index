/** What GET /networks/:id/dashboard returns. Counts only: no names, no intent text. */

export type DashboardFeedKind = 'joined' | 'intent' | 'opened' | 'agreed' | 'accepted';

export interface NetworkDashboardLive {
  at: string;
  members: number;
  liveIntents: number;
  opportunities7d: number;
  opportunitiesPrev7d: number;
  negotiatingNow: number;
  agentsActiveHour: number;
  outsideAgentsHour: number;
  membersJoined7d: number;
  intentsWritten7d: number;
  negotiationsStarted24h: number;
  agentsActiveDay: number;
  outsideAgentsDay: number;
  feed: Array<{ kind: DashboardFeedKind; at: string }>;
}

export type DashboardBucket = 'minute' | 'hour' | 'day' | 'week' | 'month';

export type DashboardPreset =
  | 'realtime' | 'today' | 'yesterday' | '24h' | '7d' | '28d' | '91d'
  | 'mtd' | 'lastmonth' | 'ytd' | '12mo' | 'all' | 'custom';

/** The period every card reads, as the server resolved it. */
export interface NetworkDashboardRange {
  preset: DashboardPreset;
  from: string;
  to: string;
  bucket: DashboardBucket;
  tz: string;
  /** When the network started. */
  min: string;
}

export interface NetworkDashboardBucket {
  /** Local start of the bucket, YYYY-MM-DDTHH:MI. */
  at: string;
  intents: number;
  negotiations: number;
  agreed: number;
  /** Opportunities that got their first yes from a person. Missing from older APIs. */
  firstYes?: number;
  opportunities: number;
  feesCents: number;
}

export interface NetworkDashboardActivity {
  at: string;
  series: NetworkDashboardBucket[];
  totals: {
    intents: number; negotiations: number; agreed: number; firstYes?: number; opportunities: number; feesCents: number;
    membersJoined: number; agentsActive: number;
  };
  timing: { medianAgreeSeconds: number | null; medianTurns: number | null; medianIntentToAgreedSeconds: number | null };
  /** 168 cells, Monday 00:00 in the range's zone first. */
  heat: number[];
  outcomes: { agreed: number; declined: number; closed: number };
  /** Opportunities in the 30 days before each bucket's end per 100 intents open then. */
  index: Array<{ at: string; value: number }>;
}

/** One theme, read as a market. Counts cover the period picked. */
export interface NetworkDashboardTheme {
  label: string;
  /** Demand: different people with a live intent here. */
  people: number;
  intents: number;
  /** Supply: different people on the other side the agents reached agreement with. */
  supply: number;
  freshShare: number;
  negotiations: number;
  agreed: number;
  opportunities: number;
  opportunitiesAll: number;
  feesCents: number;
  waiting: number;
  oldestWaitDays: number | null;
  medianWaitDays: number | null;
  medianClearSeconds: number | null;
  /** The period in eight equal slices, oldest first. */
  sliceIntents: number[];
  sliceOpportunities: number[];
  x: number;
  y: number;
}

/** Asks nobody in the network has agreed to yet, named by who or what they still need. As of now. */
export interface NetworkDashboardGap {
  label: string;
  /** Different people still waiting with an ask here. */
  people: number;
  /** Different other people whose own intents offer something close. */
  offers: number;
  medianWaitDays: number;
}

export interface NetworkDashboardFlow { a: number; b: number; agreed: number; opportunities: number }

export interface NetworkDashboardData {
  /** Whether anyone can watch it at <key>/stats, and whether this viewer may change that. */
  sharing: { public: boolean; canChange: boolean };
  range?: NetworkDashboardRange;
  live: NetworkDashboardLive;
  activity: NetworkDashboardActivity | null;
  themes: { at: string; items: NetworkDashboardTheme[]; slices?: string[]; flows: NetworkDashboardFlow[]; gaps?: NetworkDashboardGap[] } | null;
}

/** What the page asks for: a preset, or two days (YYYY-MM-DD) for a custom range. */
export interface DashboardRangeChoice {
  preset: DashboardPreset;
  from?: string;
  to?: string;
}

export const DEFAULT_RANGE: DashboardRangeChoice = { preset: '28d' };

export const DASHBOARD_PRESET_SET = new Set<string>(['realtime', 'today', 'yesterday', '24h', '7d', '28d', '91d', 'mtd', 'lastmonth', 'ytd', '12mo', 'all', 'custom']);

/** The picker's menu, in groups; each with its keyboard shortcut. */
export const RANGE_GROUPS: Array<Array<{ preset: DashboardPreset; label: string; key: string }>> = [
  [{ preset: 'today', label: 'today', key: 'd' }, { preset: 'yesterday', label: 'yesterday', key: 'e' }, { preset: 'realtime', label: 'realtime', key: 'r' }],
  [{ preset: '24h', label: 'last 24 hours', key: 'h' }, { preset: '7d', label: 'last 7 days', key: 'w' }, { preset: '28d', label: 'last 28 days', key: 'f' }, { preset: '91d', label: 'last 91 days', key: 'n' }],
  [{ preset: 'mtd', label: 'month to date', key: 'm' }, { preset: 'lastmonth', label: 'last month', key: 'p' }],
  [{ preset: 'ytd', label: 'year to date', key: 'y' }, { preset: '12mo', label: 'last 12 months', key: 'l' }],
  [{ preset: 'all', label: 'all time', key: 'a' }, { preset: 'custom', label: 'custom range', key: 'c' }],
];

const PRESET_LABEL = Object.fromEntries(RANGE_GROUPS.flat().map((p) => [p.preset, p.label])) as Record<DashboardPreset, string>;

/** "dec 1 – dec 7", or one day. */
function dayLabel(from: string, to: string): string {
  const f = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).toLowerCase();
  return from === to ? f(from) : `${f(from)} – ${f(to)}`;
}

/** The picker's button text. */
export function rangeLabel(choice: DashboardRangeChoice): string {
  if (choice.preset === 'custom' && choice.from && choice.to) return dayLabel(choice.from, choice.to);
  return PRESET_LABEL[choice.preset];
}

/** How a card's note names the period: "last 28 days", "today", "dec 1 – dec 7". */
export const rangePhrase = rangeLabel;

/** As the query string the API reads. */
export function rangeQuery(choice: DashboardRangeChoice): string {
  const params = new URLSearchParams({ range: choice.preset });
  if (choice.preset === 'custom' && choice.from && choice.to) { params.set('from', choice.from); params.set('to', choice.to); }
  params.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  return params.toString();
}

/** A local day as YYYY-MM-DD. */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * The same span one step earlier or later, as a custom range of whole days:
 * a month moves by a month, anything else by its own length.
 */
export function shiftRange(range: NetworkDashboardRange, dir: -1 | 1): DashboardRangeChoice {
  const from = new Date(range.from);
  // The end is exclusive: the last day is the one before it.
  const last = new Date(new Date(range.to).getTime() - 1);
  if (range.preset === 'mtd' || range.preset === 'lastmonth') {
    const start = new Date(from.getFullYear(), from.getMonth() + dir, 1);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 0);
    return { preset: 'custom', from: localDay(start), to: localDay(end) };
  }
  const a = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const b = new Date(last.getFullYear(), last.getMonth(), last.getDate());
  const days = Math.round((b.getTime() - a.getTime()) / 86_400_000) + 1;
  const move = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + dir * days);
  return { preset: 'custom', from: localDay(move(a)), to: localDay(move(b)) };
}

/** A bucket's start, as a chart's tick or tooltip names it. */
export function bucketLabel(at: string, bucket: DashboardBucket, long = false): string {
  const [day, time] = at.split('T');
  const d = new Date(`${day}T12:00:00Z`);
  const md = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).toLowerCase();
  switch (bucket) {
    case 'minute':
    case 'hour': return long ? `${md} ${time}` : time;
    case 'day': return md;
    case 'week': return long ? `week of ${md}` : md;
    case 'month': return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }).toLowerCase();
  }
}

export const BUCKET_WORD: Record<DashboardBucket, string> = { minute: 'per minute', hour: 'per hour', day: 'per day', week: 'per week', month: 'per month' };

export const fmtCount = (n: number) => n.toLocaleString('en-US');

export function fmtDuration(seconds: number | null): string {
  if (seconds == null) return '—';
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} d`;
}

export function fmtMoney(cents: number): string {
  const dollars = cents / 100;
  return dollars >= 100 ? `$${Math.round(dollars).toLocaleString('en-US')}` : `$${dollars.toFixed(2)}`;
}

export function fmtAgo(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** The hour-of-week grid as 7 rows (monday first) of 24 cells, already in the viewer's zone. */
export function heatRows(heat: number[]): number[][] {
  return Array.from({ length: 7 }, (_, d) => heat.slice(d * 24, d * 24 + 24));
}
