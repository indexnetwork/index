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

export interface NetworkDashboardDay {
  day: string;
  intents: number;
  negotiations: number;
  agreed: number;
  opportunities: number;
}

export interface NetworkDashboardActivity {
  at: string;
  daily: NetworkDashboardDay[];
  path: { intents: number; negotiations: number; agreed: number; opportunities: number };
  timing: { medianAgreeSeconds: number | null; medianTurns: number | null; medianIntentToAgreedSeconds: number | null };
  /** 168 cells, Monday 00:00 UTC first. */
  heat: number[];
  market: { feesTodayCents: number; feesDaily: Array<{ day: string; cents: number }>; feesWeekCents: number; feesPrevWeekCents: number };
  outcomes: { agreed: number; declined: number; closed: number };
  /** Intents open at the end of each day, last 90 days. */
  liveByDay: Array<{ day: string; live: number }>;
}

/** One theme, read as a market: people looking on one side, people the agents found on the other. */
export interface NetworkDashboardTheme {
  label: string;
  /** Demand: different people with a live intent here. */
  people: number;
  intents: number;
  /** Supply: different people on the other side the agents reached agreement with. */
  supply: number;
  last7: number;
  prev7: number;
  freshShare: number;
  volume7d: number;
  negotiations30: number;
  agreed30: number;
  opportunities30: number;
  opportunitiesAll: number;
  fees30Cents: number;
  waiting: number;
  oldestWaitDays: number | null;
  medianWaitDays: number | null;
  medianClearSeconds: number | null;
  weeklyIntents: number[];
  weeklyOpportunities: number[];
  x: number;
  y: number;
}

export interface NetworkDashboardFlow { a: number; b: number; agreed: number; opportunities: number }

export interface NetworkDashboardData {
  /** Whether anyone can watch it at <key>/dashboard, and whether this viewer may change that. */
  sharing: { public: boolean; canChange: boolean };
  live: NetworkDashboardLive;
  activity: NetworkDashboardActivity | null;
  themes: { at: string; items: NetworkDashboardTheme[]; flows: NetworkDashboardFlow[] } | null;
}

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

/**
 * The UTC hour-of-week grid moved to the viewer's clock, so "tuesday 9am"
 * means their tuesday morning. Returns 7 rows (monday first) of 24 cells.
 */
export function localHeat(heatUtc: number[]): number[][] {
  const offsetHours = Math.round(-new Date().getTimezoneOffset() / 60);
  const local = new Array<number>(168).fill(0);
  heatUtc.forEach((n, cell) => { local[(((cell + offsetHours) % 168) + 168) % 168] += n; });
  return Array.from({ length: 7 }, (_, d) => local.slice(d * 24, d * 24 + 24));
}
