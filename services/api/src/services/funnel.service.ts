import { funnelDatabaseAdapter, type FunnelDatabaseAdapter, type FunnelPersonRow, type FunnelSeatRow, type FunnelSource } from '../adapters/funnel.database.adapter';

/**
 * The staff funnel: one row per step, and a closer view of any one step.
 *
 * People steps are nested. A person counts at a step only if they also reached
 * every step before it, so each step is a subset of the one above and "stuck
 * here" means reached this step but not the next.
 */

const DAY = 86_400_000;
const SNAPSHOT_TTL_MS = 5 * 60_000;

/** Everyone, or only people who arrived on the web or through an MCP agent. */
export type FunnelSourceFilter = 'all' | FunnelSource;

/**
 * What the funnel is narrowed to. They combine: a network, a join-date range
 * (YYYY-MM-DD, both ends inclusive, UTC) and how people arrived. A person
 * replaces all of them with that one person's matches.
 */
export interface FunnelFilters {
  network: string | null;
  from: string | null;
  to: string | null;
  source: FunnelSourceFilter;
  person: string | null;
}

const SOURCE_LABEL: Record<FunnelSource, string> = { web: 'web arrivals', mcp: 'MCP arrivals' };

type Milestone = (p: FunnelPersonRow) => Date | null;

interface StepDef {
  k: string;
  label: string;
  def: string;
  at: Milestone;
}

const PEOPLE_STEPS: StepDef[] = [
  { k: 'joined', label: 'Joined', def: 'signed up (or joined the network)', at: (p) => p.joinedAt },
  { k: 'intent', label: 'Wrote an intent', def: 'said who or what they are looking for', at: (p) => p.firstIntentAt },
  { k: 'found', label: 'Got a match', def: 'an agent found someone for them', at: (p) => p.firstFoundAt },
  { k: 'agreed', label: 'Agents agreed', def: 'both agents said it is worth an intro, so they were shown it', at: (p) => p.firstAgreedAt },
  { k: 'yes', label: 'Said yes', def: 'said yes to at least one match', at: (p) => p.firstYesAt },
  { k: 'intro', label: 'Got an intro', def: 'the other person said yes too', at: (p) => p.firstIntroAt },
  { k: 'talked', label: 'Talked', def: 'both wrote in their chat after the intro', at: (p) => p.firstTalkAt },
];

const STUCK_LABEL: Record<string, string> = {
  joined: "joined but haven't written an intent",
  intent: 'wrote an intent but have no match yet',
  found: 'got matches, but agents never agreed on one',
  agreed: 'were shown matches but never said yes',
  yes: 'said yes but have no intro yet',
  intro: 'got an intro but never talked',
};

/** Steps we can name but do not record yet. Shown greyed, never with a number. */
const UNRECORDED = [
  { k: 'met', label: 'Met', def: 'they told us they met' },
];

export interface FunnelStep {
  k: string;
  label: string;
  def: string;
  n: number | null;
  /** Share who made it from the step before. */
  rate: number | null;
  /** The same step for all of Index, when filters narrow the funnel. */
  ref?: { n: number; rate: number | null };
  recorded: boolean;
}

export interface FunnelBar { label: string; n: number; note?: string }
export interface FunnelPerson { id: string; name: string; username: string | null; detail: string; days: number | null }
export interface FunnelNetworkRate { id: string; title: string; reached: number; next: number; rate: number }

/** One day on a step's timeline. */
export interface FunnelDay {
  /** The UTC day, YYYY-MM-DD. */
  day: string;
  /** First reached this step that day. */
  n: number;
  /** Of those, how many have reached the next step by now. */
  next: number;
  /**
   * Of everyone who reached this step in the 7 days up to and including this
   * day, the share who have reached the next step by now. A single day is too
   * few people to read; null when those 7 days hold too few.
   */
  rate: number | null;
  /** Recent enough that more of them may still move on. */
  settling: boolean;
  /** Today, still in progress. */
  partial: boolean;
}

export interface FunnelTimeline {
  /** The next step's label, or null for the last recorded step. */
  nextLabel: string | null;
  /** Days within which three quarters of recent movers reached the next step. */
  settleDays: number | null;
  /** Days in the rolling window behind each rate. */
  rateWindow: number;
  /** The fewest arrivals in that window for a rate to be shown. */
  minBase: number;
  days: FunnelDay[];
}

export interface FunnelView {
  k: string;
  label: string;
  def: string;
  question: string;
  recorded: boolean;
  reached: number;
  rate: number | null;
  newLast30: number;
  medianDays: number | null;
  medianFrom: string | null;
  timeline: FunnelTimeline | null;
  stuck: { n: number; label: string; aging: FunnelBar[]; agingTitle: string } | null;
  breakdown: { title: string; unit: 'people' | 'matches' | 'intros'; rows: FunnelBar[] } | null;
  extra: { title: string; rows: FunnelBar[] } | null;
  note: string | null;
  networks: FunnelNetworkRate[] | null;
  people: FunnelPerson[];
  ideas: string[];
}

export interface FunnelOverview {
  filters: FunnelFilters;
  scopeLabel: string;
  unit: 'people' | 'matches';
  steps: FunnelStep[];
  step: string;
  view: FunnelView | null;
  person: FunnelPersonView | null;
  options: {
    networks: { id: string; title: string; members: number }[];
    /** How many people arrived each way, within the network and date filters. */
    sources: Record<FunnelSource, number>;
  };
  generatedAt: string;
}

export interface FunnelSeatItem {
  opportunityId: string;
  other: string;
  otherUsername: string | null;
  network: string | null;
  detail: string;
  days: number;
}

export interface FunnelPersonView {
  k: string;
  label: string;
  def: string;
  reached: number;
  rate: number | null;
  stuckN: number;
  timeline: FunnelTimeline | null;
  breakdown: FunnelBar[];
  items: FunnelSeatItem[];
  moreItems: number;
}

interface Snapshot { rows: FunnelPersonRow[]; at: number }

/** One network's people under the current filters. */
interface NetworkRows { id: string; title: string; rows: FunnelPersonRow[] }

/** "today", "1 day", "12 days". */
const dayWords = (n: number) => (n === 0 ? 'today' : n === 1 ? '1 day' : `${n} days`);

const daysSince = (d: Date, now: number) => Math.max(0, Math.floor((now - d.getTime()) / DAY));

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "joined Nov 1, 2026 – Dec 13, 2026", "joined since …", "joined by …", or null for any time. */
function joinedWords(from: string | null, to: string | null): string | null {
  if (from && to) return from === to ? `joined ${shortDate(from)}` : `joined ${shortDate(from)} – ${shortDate(to)}`;
  if (from) return `joined since ${shortDate(from)}`;
  if (to) return `joined by ${shortDate(to)}`;
  return null;
}

function bucket(days: number[], edges: { label: string; max: number }[]): FunnelBar[] {
  return edges.map((e, i) => ({
    label: e.label,
    n: days.filter((d) => d >= (i ? edges[i - 1].max : -Infinity) && d < e.max).length,
  }));
}

const AGE_EDGES = [
  { label: 'under 3 days', max: 3 },
  { label: '3 to 7 days', max: 7 },
  { label: '1 to 4 weeks', max: 28 },
  { label: 'over 4 weeks', max: Infinity },
];

const TIMELINE_DAYS = 90;
/** A long date range still draws daily, up to a year. */
const MAX_TIMELINE_DAYS = 366;
const RATE_WINDOW = 7;
/** A rate needs this many arrivals in its window; fewer is noise. */
const MIN_RATE_BASE = 3;
/** How far back to look when judging how long moving on usually takes. */
const RECENT_GAP_DAYS = 91;

function quantile(xs: number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Day by day from `start` (default: the last 90 days): who first reached a step, and how many of
 * them have reached the next one since. The rate rolls over 7 days, because a
 * single day holds a handful of people. A recent day is "settling" while it is
 * younger than the time three quarters of movers take, so a low recent rate
 * isn't read as a drop.
 */
function timeline<T>(items: T[], at: (t: T) => Date | null, nextAt: ((t: T) => Date | null) | null, nextLabel: string | null, now: number, start?: number): FunnelTimeline {
  const today = Date.parse(`${dayOf(new Date(now))}T00:00:00Z`);
  const byDay = new Map<string, { n: number; next: number }>();
  const gaps: number[] = [];
  let earliest = today;
  for (const t of items) {
    const a = at(t);
    if (!a) continue;
    const d = dayOf(a);
    earliest = Math.min(earliest, Date.parse(`${d}T00:00:00Z`));
    const e = byDay.get(d) ?? { n: 0, next: 0 };
    e.n += 1;
    const b = nextAt?.(t);
    if (b) {
      e.next += 1;
      // Recent movers only: matching started late, so older gaps say how long a backlog took, not how long people take.
      const g = (b.getTime() - a.getTime()) / DAY;
      if (g >= 0 && now - a.getTime() < RECENT_GAP_DAYS * DAY) gaps.push(g);
    }
    byDay.set(d, e);
  }
  const base = { nextLabel, rateWindow: RATE_WINDOW, minBase: MIN_RATE_BASE };
  if (byDay.size === 0) return { ...base, settleDays: null, days: [] };
  const p75 = quantile(gaps, 0.75);
  const settleDays = nextAt && p75 != null ? Math.min(28, Math.max(2, Math.ceil(p75))) : null;
  const first = Math.max(earliest, start ?? today - (TIMELINE_DAYS - 1) * DAY);
  const days: FunnelDay[] = [];
  for (let t = first; t <= today; t += DAY) {
    const key = dayOf(new Date(t));
    const e = byDay.get(key) ?? { n: 0, next: 0 };
    let wn = 0;
    let wnext = 0;
    for (let k = 0; k < RATE_WINDOW; k += 1) {
      const w = byDay.get(dayOf(new Date(t - k * DAY)));
      if (w) { wn += w.n; wnext += w.next; }
    }
    days.push({
      day: key,
      n: e.n,
      next: e.next,
      rate: nextAt && wn >= MIN_RATE_BASE ? wnext / wn : null,
      settling: Boolean(nextAt) && (t === today || (settleDays != null && t + DAY + settleDays * DAY > now)),
      partial: t === today,
    });
  }
  return { ...base, settleDays, days };
}

/** Index of the last step each person reached, -1 if none (nested). */
function depth(p: FunnelPersonRow): number {
  let d = -1;
  for (const s of PEOPLE_STEPS) {
    if (!s.at(p)) break;
    d += 1;
  }
  return d;
}

function counts(rows: FunnelPersonRow[]): number[] {
  const c = PEOPLE_STEPS.map(() => 0);
  for (const p of rows) {
    const d = depth(p);
    for (let i = 0; i <= d; i += 1) c[i] += 1;
  }
  return c;
}

const sum = (rows: FunnelPersonRow[], f: (p: FunnelPersonRow) => number) => rows.reduce((a, p) => a + f(p), 0);

export class FunnelService {
  private cache: Snapshot | null = null;
  private inflight: Promise<Snapshot> | null = null;

  constructor(private readonly db: FunnelDatabaseAdapter = funnelDatabaseAdapter) {}

  private async snapshot(): Promise<Snapshot> {
    if (this.cache && Date.now() - this.cache.at < SNAPSHOT_TTL_MS) return this.cache;
    this.inflight ??= this.db.snapshot()
      .then((rows) => (this.cache = { rows, at: Date.now() }))
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async searchUsers(q: string) {
    return q.trim().length < 2 ? [] : this.db.searchUsers(q.trim());
  }

  /** Rows for one network (or all of Index), joined in the date range, arrived the given way. */
  private select(snap: Snapshot, f: FunnelFilters, scope: string, withSource = true): FunnelPersonRow[] {
    const from = f.from ? Date.parse(`${f.from}T00:00:00Z`) : -Infinity;
    const to = f.to ? Date.parse(`${f.to}T00:00:00Z`) + DAY : Infinity;
    return snap.rows.filter((p) => p.scope === scope
      && p.joinedAt.getTime() >= from && p.joinedAt.getTime() < to
      && (!withSource || f.source === 'all' || p.source === f.source));
  }

  /** The funnel under the given filters, and the closer view of one step. */
  async overview(f: FunnelFilters, stepKey: string | null): Promise<FunnelOverview | { error: string; status: number }> {
    const snap = await this.snapshot();
    const now = snap.at;
    const networks = await this.db.networks();
    const generatedAt = new Date(now).toISOString();
    const net = f.network ? networks.find((n) => n.id === f.network) : null;
    if (f.network && !net) return { error: 'Network not found', status: 404 };
    const scope = f.network ?? 'all';

    const unsourced = this.select(snap, f, scope, false);
    const sources = { web: unsourced.filter((p) => p.source === 'web').length, mcp: unsourced.filter((p) => p.source === 'mcp').length };
    const options = { networks: networks.filter((n) => n.members > 0), sources };

    if (f.person) {
      const user = await this.db.user(f.person);
      if (!user) return { error: 'Person not found', status: 404 };
      const seats = await this.db.seatsFor(f.person);
      const filters = { network: null, from: null, to: null, source: 'all' as const, person: f.person };
      return { ...this.personFunnel(seats, stepKey, now), filters, scopeLabel: user.name || user.email, options, generatedAt };
    }

    const rows = this.select(snap, f, scope);
    const scopeLabel = [net?.title ?? 'All of Index', joinedWords(f.from, f.to), f.source === 'all' ? null : SOURCE_LABEL[f.source]]
      .filter(Boolean).join(' · ');
    const narrowed = Boolean(f.network || f.from || f.to || f.source !== 'all');

    const c = counts(rows);
    const ref = narrowed ? counts(snap.rows.filter((r) => r.scope === 'all')) : null;
    const steps: FunnelStep[] = [
      ...PEOPLE_STEPS.map((s, i) => ({
        k: s.k, label: s.label, def: s.def, n: c[i],
        rate: i && c[i - 1] ? c[i] / c[i - 1] : null,
        ...(ref ? { ref: { n: ref[i], rate: i && ref[i - 1] ? ref[i] / ref[i - 1] : null } } : {}),
        recorded: true,
      })),
      ...UNRECORDED.map((s) => ({ ...s, n: null, rate: null, recorded: false })),
    ];

    // The timeline opens on the date range, or the last 90 days when there is none.
    const today = Date.parse(`${dayOf(new Date(now))}T00:00:00Z`);
    const start = Math.max(today - (MAX_TIMELINE_DAYS - 1) * DAY, f.from ? Date.parse(`${f.from}T00:00:00Z`) : today - (TIMELINE_DAYS - 1) * DAY);
    const step = steps.some((s) => s.k === stepKey) ? stepKey! : this.weakestStep(steps);
    const perNetwork = f.network ? null : networks.map((n) => ({ ...n, rows: this.select(snap, f, n.id) }));
    const view = this.view(step, rows, perNetwork, now, start);
    return { filters: f, scopeLabel, unit: 'people', steps, step, view, person: null, options, generatedAt };
  }

  /** People stuck at one step under the given filters, with their email, for a staff download. */
  async stuckList(f: FunnelFilters, stepKey: string) {
    const snap = await this.snapshot();
    const rows = this.select(snap, f, f.network ?? 'all');
    const i = PEOPLE_STEPS.findIndex((s) => s.k === stepKey);
    if (i < 0 || i === PEOPLE_STEPS.length - 1) return [];
    const at = PEOPLE_STEPS[i].at;
    return rows.filter((p) => depth(p) === i).map((p) => ({
      name: p.name, email: p.email, username: p.username, source: p.source,
      joinedAt: p.joinedAt.toISOString(),
      reachedAt: at(p)?.toISOString() ?? null,
      daysStuck: at(p) ? daysSince(at(p)!, snap.at) : null,
    })).sort((a, b) => (a.daysStuck ?? 0) - (b.daysStuck ?? 0));
  }

  /**
   * Where the most people stop, so the page opens on it. Steps with very few
   * people are skipped: one person out of two is not a signal.
   */
  private weakestStep(steps: FunnelStep[]): string {
    let best = steps[1]?.k ?? 'joined';
    let lo = Infinity;
    for (let i = 1; i < steps.length; i += 1) {
      const s = steps[i];
      const prev = steps[i - 1];
      if (!s.recorded || s.rate == null || (prev.n ?? 0) < 5) continue;
      const score = s.ref?.rate != null ? s.rate - s.ref.rate : s.rate;
      if (score < lo) { lo = score; best = prev.k; }
    }
    return best;
  }

  private view(k: string, rows: FunnelPersonRow[], perNetwork: NetworkRows[] | null, now: number, start: number): FunnelView {
    const unrecorded = UNRECORDED.find((s) => s.k === k);
    if (unrecorded) {
      return {
        k, label: unrecorded.label, def: unrecorded.def, question: 'Did the people who talked actually meet?', recorded: false,
        reached: 0, rate: null, newLast30: 0, medianDays: null, medianFrom: null, timeline: null, stuck: null, breakdown: null, extra: null,
        note: 'Not recorded yet. Index only learns about a meeting when an introducer files a report, which has happened a handful of times. To count meetings, ask both people a week after the intro ("did you two meet?") and store the answer as a met event on the opportunity.',
        networks: null, people: [],
        ideas: ['Send a one-tap "did you meet?" check-in 7 days after an intro and record a met event.', 'Count a calendar invite between the two (when both connected Google) as a meeting.'],
      };
    }

    const i = PEOPLE_STEPS.findIndex((s) => s.k === k);
    const s = PEOPLE_STEPS[i];
    const next = PEOPLE_STEPS[i + 1];
    const reachedRows = rows.filter((p) => depth(p) >= i);
    const stuckRows = rows.filter((p) => depth(p) === i);
    const prevCount = i ? rows.filter((p) => depth(p) >= i - 1).length : 0;
    const at = s.at;
    const since = (p: FunnelPersonRow) => daysSince(at(p)!, now);

    const gaps = i ? reachedRows.map((p) => (at(p)!.getTime() - PEOPLE_STEPS[i - 1].at(p)!.getTime()) / DAY).filter((d) => d >= 0) : [];
    const med = median(gaps);

    const base: FunnelView = {
      k, label: s.label, def: s.def, question: '', recorded: true,
      reached: reachedRows.length,
      rate: i && prevCount ? reachedRows.length / prevCount : null,
      newLast30: reachedRows.filter((p) => now - at(p)!.getTime() < 30 * DAY).length,
      medianDays: med == null ? null : Math.round(med * 10) / 10,
      medianFrom: i ? PEOPLE_STEPS[i - 1].label.toLowerCase() : null,
      timeline: timeline(reachedRows, at, next ? (p) => (depth(p) > i ? next.at(p) : null) : null, next?.label ?? null, now, start),
      stuck: next ? {
        n: stuckRows.length,
        label: STUCK_LABEL[k] ?? `reached "${s.label}" but not "${next.label}"`,
        agingTitle: `Stuck here, by time since "${s.label.toLowerCase()}"`,
        aging: bucket(stuckRows.map(since), AGE_EDGES),
      } : null,
      breakdown: null, extra: null, note: null,
      networks: perNetwork && next ? this.networkRates(perNetwork, i) : null,
      people: stuckRows.sort((a, b) => at(b)!.getTime() - at(a)!.getTime()).slice(0, 8)
        .map((p) => ({ id: p.userId, name: p.name || p.email, username: p.username, detail: '', days: since(p) })),
      ideas: [],
    };

    switch (k) {
      case 'joined': {
        base.question = 'Who is arriving, and do they get started?';
        base.people.forEach((p) => { p.detail = p.days ? `joined ${dayWords(p.days)} ago, no intent` : 'joined today, no intent'; });
        base.ideas = ['Their agent asks one short question ("who are you looking for?") 3 days after joining; the answer becomes a draft intent.', 'Draft an intent from their profile for people quiet over a week; they approve it in one tap.'];
        break;
      }
      case 'intent': {
        base.question = 'Do people who say what they want get a match?';
        const reasons = { inactive: 0, unshared: 0, undiscovered: 0, none: 0 };
        const why = (p: FunnelPersonRow) => (!p.active ? 'inactive' : !p.shared ? 'unshared' : !p.discovered ? 'undiscovered' : 'none');
        for (const p of stuckRows) reasons[why(p)] += 1;
        base.breakdown = {
          title: 'Why there is no match yet (first reason that applies)', unit: 'people',
          rows: [
            { label: 'Every intent archived or paused', n: reasons.inactive },
            { label: 'Intent not shared with any network', n: reasons.unshared },
            { label: 'First search never finished', n: reasons.undiscovered },
            { label: 'Searched, nobody found yet', n: reasons.none },
          ],
        };
        const label: Record<string, string> = { inactive: 'intents archived or paused', unshared: 'intent not in any network', undiscovered: 'first search never finished', none: 'searched, nobody yet' };
        const byId = new Map(stuckRows.map((p) => [p.userId, p]));
        base.people.forEach((p) => { p.detail = `${label[why(byId.get(p.id)!)]} · intent ${p.days ? `${dayWords(p.days!)} old` : 'from today'}`; });
        const orphans = rows.filter((p) => !p.firstIntentAt && p.firstFoundAt).length;
        if (orphans) base.note = `${orphans} more people got a match without writing an intent (someone else's agent found them). They aren't counted past "Joined" here.`;
        base.ideas = ['Share intents that sit in no network with all of Index.', 'Suggest broader wording when a search has found nobody for a week.'];
        break;
      }
      case 'found': {
        base.question = 'When agents find someone, do the two agents agree?';
        base.breakdown = {
          title: 'How their matches ended, before agents agreed', unit: 'matches',
          rows: [
            { label: 'Agents said no', n: sum(stuckRows, (p) => p.nAgentDeclined) },
            { label: 'Timed out', n: sum(stuckRows, (p) => p.nExpiredUnagreed) },
            { label: 'Agents still talking', n: sum(stuckRows, (p) => p.nNegotiating) },
          ],
        };
        const byId = new Map(stuckRows.map((p) => [p.userId, p]));
        base.people.forEach((p) => { const r = byId.get(p.id)!; p.detail = `${r.nFound} found, agents said no to ${r.nAgentDeclined}`; });
        base.ideas = ['Read the agents\' reasons for saying no; if one repeats, the intent or profile is the problem.', 'Let agents retry timed-out matches once.'];
        break;
      }
      case 'agreed': {
        base.question = 'When people are shown a match, do they say yes?';
        base.breakdown = {
          title: 'Matches they were shown, and what happened', unit: 'matches',
          rows: [
            { label: 'Still waiting on them', n: sum(stuckRows, (p) => p.nWaitingMe) },
            { label: 'Someone passed', n: sum(stuckRows, (p) => p.nPassed) },
            { label: 'Expired with no answer', n: sum(stuckRows, (p) => p.nExpiredUnanswered) },
          ],
        };
        base.note = 'Whether they opened a match isn\'t recorded yet, so "waiting on them" mixes unseen and ignored matches. Who passed isn\'t recorded either: "someone passed" can be either person.';
        const byId = new Map(stuckRows.map((p) => [p.userId, p]));
        base.people.forEach((p) => { const r = byId.get(p.id)!; p.detail = `${r.nWaitingMe} waiting on them, ${r.nExpiredUnanswered} expired`; });
        base.ideas = ['Record when a match is opened, and who passes.', 'Send a weekly digest of the best three waiting matches instead of one email each.'];
        break;
      }
      case 'yes': {
        base.question = 'When someone says yes, does the other person answer?';
        base.breakdown = {
          title: 'Matches they said yes to, and the other side', unit: 'matches',
          rows: [
            { label: 'Other person still deciding', n: sum(stuckRows, (p) => p.nOtherPending) },
            { label: 'Other person passed', n: sum(stuckRows, (p) => p.nOtherPassed) },
            { label: 'Expired before they answered', n: sum(stuckRows, (p) => p.nYesExpired) },
          ],
        };
        const byId = new Map(stuckRows.map((p) => [p.userId, p]));
        base.people.forEach((p) => { const r = byId.get(p.id)!; p.detail = `said yes ${r.nMyYes}×, ${r.nOtherPending} still waiting`; });
        base.ideas = ['Remind the other person once when someone has waited 2 days.', 'Close intros waiting over 10 days and tell the person who said yes.'];
        break;
      }
      case 'intro': {
        base.question = 'Do intros turn into a conversation?';
        base.breakdown = {
          title: 'Their intros, by who wrote afterwards', unit: 'intros',
          rows: [
            { label: 'Nobody wrote', n: sum(stuckRows, (p) => p.nIntroNone) },
            { label: 'Only one of them wrote', n: sum(stuckRows, (p) => p.nIntroOne) },
          ],
        };
        const byId = new Map(stuckRows.map((p) => [p.userId, p]));
        base.people.forEach((p) => { const r = byId.get(p.id)!; p.detail = `${r.nIntros} intro${r.nIntros === 1 ? '' : 's'}, ${r.nIntroOne} one-sided`; });
        base.note = 'Only chat on Index counts. Intros that moved to email, Telegram or a call look silent here, which is likely why some event networks show no talking at all.';
        base.ideas = ['Have the agent write the first message for whoever hasn\'t, with one tap to send.', 'Nudge the silent side once when the other person wrote.'];
        break;
      }
      case 'talked': {
        base.question = 'How much do people talk after an intro?';
        const m = reachedRows.map((p) => p.msgsAfterIntro);
        base.breakdown = {
          title: 'Messages after their intros, per person', unit: 'people',
          rows: [
            { label: '2 to 5', n: m.filter((x) => x <= 5).length },
            { label: '6 to 20', n: m.filter((x) => x > 5 && x <= 20).length },
            { label: 'over 20', n: m.filter((x) => x > 20).length },
          ],
        };
        base.stuck = null;
        base.people = reachedRows.sort((a, b) => b.msgsAfterIntro - a.msgsAfterIntro).slice(0, 8)
          .map((p) => ({ id: p.userId, name: p.name || p.email, username: p.username, detail: `${p.msgsAfterIntro} messages after ${p.nIntroBoth} intro${p.nIntroBoth === 1 ? '' : 's'}`, days: daysSince(at(p)!, now) }));
        base.note = 'Whether they then met isn\'t recorded yet (see "Met").';
        base.ideas = ['Ask people who talked for a one-line story, with their OK.', 'Suggest a next intent to people who had a good conversation.'];
        break;
      }
    }
    return base;
  }

  private networkRates(perNetwork: NetworkRows[], i: number): FunnelNetworkRate[] {
    const out: FunnelNetworkRate[] = [];
    for (const { id, title, rows } of perNetwork) {
      const reached = rows.filter((p) => depth(p) >= i).length;
      if (reached < 5) continue;
      const nxt = rows.filter((p) => depth(p) >= i + 1).length;
      out.push({ id, title, reached, next: nxt, rate: nxt / reached });
    }
    return out.sort((a, b) => a.rate - b.rate);
  }

  private personFunnel(seats: FunnelSeatRow[], stepKey: string | null, now: number) {
    const defs: { k: string; label: string; def: string; at: (s: FunnelSeatRow) => Date | null }[] = [
      { k: 'found', label: 'Found', def: 'an agent found someone for them', at: (s) => s.foundAt },
      { k: 'agreed', label: 'Agents agreed', def: 'both agents said it is worth an intro', at: (s) => s.agreedAt },
      { k: 'yes', label: 'They said yes', def: 'they agreed to be introduced', at: (s) => s.myYesAt },
      { k: 'intro', label: 'Got an intro', def: 'the other person said yes too', at: (s) => s.introAt },
      { k: 'talked', label: 'Talked', def: 'both wrote after the intro', at: (s) => s.talkAt },
    ];
    const d = (s: FunnelSeatRow) => { let x = -1; for (const st of defs) { if (!st.at(s)) break; x += 1; } return x; };
    const c = defs.map((_, i) => seats.filter((s) => d(s) >= i).length);
    const steps: FunnelStep[] = [
      ...defs.map((s, i) => ({ k: s.k, label: s.label, def: s.def, n: c[i], rate: i && c[i - 1] ? c[i] / c[i - 1] : null, recorded: true })),
      ...UNRECORDED.map((s) => ({ ...s, n: null, rate: null, recorded: false })),
    ];
    let step = stepKey && defs.some((s) => s.k === stepKey) ? stepKey : null;
    if (!step) {
      let lo = Infinity;
      step = 'found';
      for (let i = 1; i < defs.length; i += 1) {
        const r = c[i - 1] ? c[i] / c[i - 1] : Infinity;
        if (c[i - 1] > 0 && r < lo) { lo = r; step = defs[i - 1].k; }
      }
    }
    const i = defs.findIndex((s) => s.k === step);
    const stuck = seats.filter((s) => d(s) === i);
    const nextDef = defs[i + 1];
    const who = (s: FunnelSeatRow) => s.otherName || 'someone';
    const detail = (s: FunnelSeatRow): string => {
      switch (defs[i].k) {
        case 'found': return s.status === 'rejected' ? 'agents said no' : s.status === 'expired' ? 'timed out' : 'agents still talking';
        case 'agreed': return s.status === 'pending' ? 'waiting on them' : s.status === 'rejected' ? (s.otherYes ? 'they passed' : 'someone passed') : 'expired, no answer';
        case 'yes': return s.status === 'pending' ? `waiting on ${who(s)}` : s.status === 'rejected' ? `${who(s)} passed` : 'expired before an answer';
        case 'intro': return s.meWroteAt ? `they wrote, ${who(s)} hasn't` : s.otherWroteAt ? `${who(s)} wrote, they haven't` : 'nobody wrote yet';
        default: return `${s.msgs} messages`;
      }
    };
    const tally = new Map<string, number>();
    for (const s of stuck) {
      const key = detail(s).replace(who(s), 'the other person');
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    const items = stuck.slice(0, 15).map((s) => ({
      opportunityId: s.opportunityId, other: who(s), otherUsername: s.otherUsername, network: s.network,
      detail: detail(s), days: daysSince(defs[i].at(s)!, now),
    }));
    const person: FunnelPersonView = {
      k: defs[i].k, label: defs[i].label, def: defs[i].def,
      reached: c[i], rate: i && c[i - 1] ? c[i] / c[i - 1] : null,
      stuckN: stuck.length,
      timeline: timeline(seats.filter((s) => d(s) >= i), defs[i].at, nextDef ? (s) => (d(s) > i ? nextDef.at(s) : null) : null, nextDef?.label ?? null, now),
      breakdown: [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([label, n]) => ({ label, n })),
      items, moreItems: Math.max(0, stuck.length - items.length),
    };
    return { unit: 'matches' as const, steps, step: defs[i].k, view: null, person };
  }
}

export const funnelService = new FunnelService();
