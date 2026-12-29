import { NetworkThemeLabeler } from '@indexnetwork/protocol';

import { cacheAdapter, isRedisConfigured } from '../adapters/cache.adapter';
import { DASHBOARD_PRESETS, networkDashboardDatabaseAdapter, type DashboardActivityRow, type DashboardBucket, type DashboardLiveRow, type DashboardPreset, type DashboardRange, type DashboardThemeIntent } from '../adapters/network-dashboard.database.adapter';
import { log } from '../lib/log';

const logger = log.service.from('NetworkDashboardService');

/** A whole dashboard is computed once an hour per period and shared by every API instance. */
const DASHBOARD_TTL_SECONDS = 60 * 60;
/** How long each part of the dashboard is reused before the database is asked again. */
const LIVE_TTL_MS = 15_000;
const ACTIVITY_TTL_MS = 60_000;
/** Grouping intents into themes waits on a model; it runs at most every 15 minutes. */
const CLUSTERS_TTL_MS = 15 * 60_000;
/** The themes' market numbers are fresh within a minute. */
const THEMES_TTL_MS = 60_000;
/** A theme needs at least this many different people behind it, so it never points at anyone. */
const THEME_MIN_PEOPLE = 5;
const MAX_THEMES = 12;

/** One theme, read as a market: people looking on one side, people the agents found on the other. Counts cover the period picked. */
export interface DashboardTheme {
  label: string;
  /** Demand: different people with a live intent in the theme. */
  people: number;
  intents: number;
  /** Supply: different people on the other side the agents reached agreement with. */
  supply: number;
  /** Share of the theme's intents written in the last 14 days; high means a new listing. */
  freshShare: number;
  negotiations: number;
  agreed: number;
  opportunities: number;
  opportunitiesAll: number;
  feesCents: number;
  /** Intents whose agents never agreed with anyone yet, and how long the oldest has waited. */
  waiting: number;
  oldestWaitDays: number | null;
  medianWaitDays: number | null;
  /** Median time from writing an intent (in the period) to its agents' first agreement. */
  medianClearSeconds: number | null;
  /** The period in eight equal slices, oldest first. */
  sliceIntents: number[];
  sliceOpportunities: number[];
  /** Position on the theme map, -1..1: themes close in meaning sit close together. */
  x: number;
  y: number;
}

/** What the viewer asked for: a preset, or two days; in their time zone. */
export interface DashboardRangeQuery {
  preset: DashboardPreset;
  tz: string;
  from?: string;
  to?: string;
}

export interface NetworkDashboard {
  /** Whether anyone can watch it at <key>/stats, and whether this viewer may change that. */
  sharing: { public: boolean; canChange: boolean };
  range: { preset: DashboardPreset; from: string; to: string; bucket: DashboardBucket; tz: string; min: string };
  live: DashboardLiveRow & { at: string };
  activity: (DashboardActivityRow & { at: string }) | null;
  themes: {
    at: string;
    items: DashboardTheme[];
    /** Where each of the eight slices starts. */
    slices: string[];
    /** Negotiations between themes (indexes into items) in the period; a ≤ b. */
    flows: Array<{ a: number; b: number; agreed: number; opportunities: number }>;
  } | null;
}

/** A theme as clustered: refreshed every 15 minutes. Its numbers refresh every minute. */
interface Cluster {
  label: string;
  x: number;
  y: number;
  members: Array<{ id: string; userId: string; createdAt: number; matched: boolean }>;
}

type Entry<T> = { at: number; value: Promise<T> };
const caches = {
  live: new Map<string, Entry<DashboardLiveRow & { at: string }>>(),
  activity: new Map<string, Entry<DashboardActivityRow & { at: string }>>(),
  clusters: new Map<string, Entry<Cluster[]>>(),
  themes: new Map<string, Entry<NonNullable<NetworkDashboard['themes']>>>(),
};

function cached<T>(map: Map<string, Entry<T>>, key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = map.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = load();
  map.set(key, { at: Date.now(), value });
  // A failed read must not be served to the next viewer.
  value.catch(() => { if (map.get(key)?.value === value) map.delete(key); });
  for (const [k, entry] of map) if (Date.now() - entry.at >= ttl * 4) map.delete(k);
  return value;
}

// ─── Themes: spherical k-means over shortened intent embeddings ──────────────

function normalize(v: number[]): number[] {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Small seeded PRNG so the same intents give the same themes between refreshes. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function kmeans(vectors: number[][], k: number): { assign: number[]; centroids: number[][] } {
  const rand = prng(vectors.length * 7919 + k);
  // k-means++ seeding on cosine distance.
  const centroids: number[][] = [vectors[Math.floor(rand() * vectors.length)]];
  while (centroids.length < k) {
    const d = vectors.map((v) => Math.max(0, 1 - Math.max(...centroids.map((c) => dot(v, c)))));
    const total = d.reduce((a, b) => a + b, 0);
    if (total === 0) break;
    let r = rand() * total;
    let pick = 0;
    for (; pick < d.length - 1; pick++) { r -= d[pick]; if (r <= 0) break; }
    centroids.push(vectors[pick]);
  }
  let assign = new Array<number>(vectors.length).fill(0);
  for (let iter = 0; iter < 25; iter++) {
    const next = vectors.map((v) => {
      let best = 0;
      let bestSim = -Infinity;
      centroids.forEach((c, j) => { const s = dot(v, c); if (s > bestSim) { bestSim = s; best = j; } });
      return best;
    });
    const changed = next.some((a, i) => a !== assign[i]);
    assign = next;
    for (let j = 0; j < centroids.length; j++) {
      const sum = new Array<number>(vectors[0].length).fill(0);
      let n = 0;
      vectors.forEach((v, i) => { if (assign[i] === j) { n++; for (let d = 0; d < v.length; d++) sum[d] += v[d]; } });
      if (n > 0) centroids[j] = normalize(sum);
    }
    if (!changed && iter > 0) break;
  }
  return { assign, centroids };
}

/** First two principal components of the centroids, scaled to -1..1, for the theme map. */
function project(points: number[][]): Array<{ x: number; y: number }> {
  if (points.length === 0) return [];
  if (points.length === 1) return [{ x: 0, y: 0 }];
  const dim = points[0].length;
  const mean = new Array<number>(dim).fill(0);
  for (const p of points) for (let d = 0; d < dim; d++) mean[d] += p[d] / points.length;
  const centered = points.map((p) => p.map((x, d) => x - mean[d]));
  const component = (exclude?: number[]) => {
    const rand = prng(dim);
    let v = normalize(Array.from({ length: dim }, () => rand() - 0.5));
    for (let iter = 0; iter < 60; iter++) {
      const w = new Array<number>(dim).fill(0);
      for (const c of centered) { const s = dot(c, v); for (let d = 0; d < dim; d++) w[d] += s * c[d]; }
      if (exclude) { const s = dot(w, exclude); for (let d = 0; d < dim; d++) w[d] -= s * exclude[d]; }
      v = normalize(w);
    }
    return v;
  };
  const pc1 = component();
  const pc2 = component(pc1);
  const raw = centered.map((c) => ({ x: dot(c, pc1), y: dot(c, pc2) }));
  const scale = Math.max(1e-9, ...raw.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
  return raw.map((p) => ({ x: p.x / scale, y: p.y / scale }));
}

let labeler: NetworkThemeLabeler | null = null;

async function buildClusters(networkId: string): Promise<Cluster[]> {
  const rows: DashboardThemeIntent[] = await networkDashboardDatabaseAdapter.themeIntents(networkId);
  const people = new Set(rows.map((r) => r.userId)).size;
  if (rows.length < THEME_MIN_PEOPLE * 2 || people < THEME_MIN_PEOPLE * 2) return [];

  const vectors = rows.map((r) => normalize(r.vector));
  const k = Math.max(3, Math.min(MAX_THEMES, Math.round(Math.sqrt(rows.length / 3))));
  const { assign, centroids } = kmeans(vectors, k);

  const groups = centroids.map((centroid, j) => {
    const members = rows.map((r, i) => ({ r, i })).filter(({ i }) => assign[i] === j);
    return { centroid, members, people: new Set(members.map(({ r }) => r.userId)).size };
  }).filter((g) => g.people >= THEME_MIN_PEOPLE);
  if (groups.length === 0) return [];

  // The labeler reads the asks nearest each centre, at most one per person.
  const samples = groups.map((g) => {
    const seen = new Set<string>();
    return g.members
      .map(({ r, i }) => ({ r, sim: dot(vectors[i], g.centroid) }))
      .sort((a, b) => b.sim - a.sim)
      .filter(({ r }) => (seen.has(r.userId) ? false : (seen.add(r.userId), true)))
      .slice(0, 10)
      .map(({ r }) => r.text);
  });
  labeler ??= new NetworkThemeLabeler();
  const labels = await labeler.invoke({ groups: samples });
  if (!labels) throw new Error('Theme labeling failed');

  const positions = project(groups.map((g) => g.centroid));
  return groups.map((g, j) => ({
    label: labels[j] ?? '',
    ...positions[j],
    members: g.members.map(({ r }) => ({ id: r.id, userId: r.userId, createdAt: r.createdAt.getTime(), matched: r.matched })),
  })).filter((c) => c.label);
}

const DAY = 86_400_000;
const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

async function buildThemes(networkId: string, clusters: Cluster[], r: DashboardRange): Promise<NonNullable<NetworkDashboard['themes']>> {
  const at = new Date().toISOString();
  const span = r.to.getTime() - r.from.getTime();
  const slices = Array.from({ length: 8 }, (_, i) => new Date(r.from.getTime() + (span * i) / 8).toISOString());
  if (clusters.length === 0) return { at, items: [], slices, flows: [] };
  const market = await networkDashboardDatabaseAdapter.themeMarket(
    networkId,
    clusters.flatMap((c, th) => c.members.map((m) => ({ id: m.id, th }))),
    r,
  );
  const firsts = new Map(market.firsts.map((f) => [f.id, f.at ? new Date(f.at).getTime() : null]));
  const now = Date.now();
  const from = r.from.getTime(), to = r.to.getTime();
  const inRange = (t: number) => t >= from && t < to;

  const items = clusters.map((c, th) => {
    const m = market.themes.find((t) => t.th === th);
    const sliceIntents = new Array<number>(8).fill(0);
    for (const member of c.members) {
      if (inRange(member.createdAt)) sliceIntents[Math.min(7, Math.floor(((member.createdAt - from) / span) * 8))]++;
    }
    const sliceOpportunities = new Array<number>(8).fill(0);
    for (const x of market.slices) if (x.th === th && x.sl >= 0 && x.sl < 8) sliceOpportunities[x.sl] += x.n;
    const waitingAges = c.members.filter((x) => firsts.get(x.id) == null).map((x) => (now - x.createdAt) / DAY);
    const clearTimes = c.members
      .filter((x) => inRange(x.createdAt))
      .map((x) => { const first = firsts.get(x.id); return first != null && first >= x.createdAt ? (first - x.createdAt) / 1000 : null; })
      .filter((v): v is number => v != null);
    return {
      th,
      theme: {
        label: c.label,
        people: new Set(c.members.map((x) => x.userId)).size,
        intents: c.members.length,
        supply: m?.supply ?? 0,
        freshShare: c.members.filter((x) => now - x.createdAt < 14 * DAY).length / c.members.length,
        negotiations: m?.negotiations ?? 0,
        agreed: m?.agreed ?? 0,
        opportunities: m?.opportunities ?? 0,
        opportunitiesAll: m?.opportunitiesAll ?? 0,
        feesCents: m?.feesCents ?? 0,
        waiting: waitingAges.length,
        oldestWaitDays: waitingAges.length ? Math.round(Math.max(...waitingAges)) : null,
        medianWaitDays: waitingAges.length ? Math.round(median(waitingAges)!) : null,
        medianClearSeconds: median(clearTimes),
        sliceIntents,
        sliceOpportunities,
        x: c.x,
        y: c.y,
      } satisfies DashboardTheme,
    };
  }).sort((a, b) => b.theme.people - a.theme.people);

  const index = new Map(items.map((item, i) => [item.th, i]));
  const flows = new Map<string, { a: number; b: number; agreed: number; opportunities: number }>();
  for (const f of market.flows) {
    const ia = index.get(f.a), ib = index.get(f.b);
    if (ia == null || ib == null) continue;
    const [a, b] = ia <= ib ? [ia, ib] : [ib, ia];
    const key = `${a}:${b}`;
    const entry = flows.get(key) ?? { a, b, agreed: 0, opportunities: 0 };
    // Each negotiation shows up once from each side; count it once.
    entry.agreed += a === b ? f.agreed : f.agreed / 2;
    entry.opportunities += a === b ? f.opportunities : f.opportunities / 2;
    flows.set(key, entry);
  }
  return {
    at,
    items: items.map((item) => item.theme),
    slices,
    flows: [...flows.values()].map((f) => ({ ...f, agreed: Math.round(f.agreed), opportunities: Math.round(f.opportunities) })).filter((f) => f.agreed > 0),
  };
}

/** A zone both this server and Postgres know, or UTC. */
function safeZone(tz: string | undefined): string {
  if (!tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads `range`, `from`, `to` and `tz` from a request's query; the last 28 days by default. */
export function parseRangeQuery(params: URLSearchParams): DashboardRangeQuery | null {
  const preset = (params.get('range') ?? '28d') as DashboardPreset;
  if (!DASHBOARD_PRESETS.includes(preset)) return null;
  const tz = safeZone(params.get('tz') ?? undefined);
  if (preset !== 'custom') return { preset, tz };
  const from = params.get('from') ?? '', to = params.get('to') ?? '';
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to) return null;
  return { preset, tz, from, to };
}

// ─── Service ─────────────────────────────────────────────────────────────────

/**
 * A network's dashboard: live counts (15 s), activity over time (1 min) and
 * themes (15 min). Each part is cached per network and shared by all viewers;
 * a slow or failed part comes back null and the page shows the rest.
 */
export class NetworkDashboardService {
  /**
   * The dashboard when this viewer may see it: members always, anyone else
   * only when its owners share it publicly. Null otherwise (the caller 404s).
   * @throws Error "Bad range" when the period can't be read.
   */
  async forViewer(networkId: string, userId: string | null, query: DashboardRangeQuery = { preset: '28d', tz: 'UTC' }): Promise<NetworkDashboard | null> {
    const access = await networkDashboardDatabaseAdapter.access(networkId, userId);
    // Not shared publicly: owners only, not every member.
    if (!access.exists || (!access.shared && !access.owner)) return null;
    const range = await networkDashboardDatabaseAdapter.resolveRange(
      networkId, query.preset, query.tz, query.from && query.to ? { from: query.from, to: query.to } : undefined,
    );
    if (!range) throw new Error('Bad range');
    const key = `${networkId}|${query.preset}|${query.tz}|${query.from ?? ''}|${query.to ?? ''}`;
    return {
      ...(await this.get(networkId, key, range)),
      sharing: { public: access.shared, canChange: access.owner },
      range: {
        preset: query.preset, from: range.from.toISOString(), to: range.to.toISOString(),
        bucket: range.bucket, tz: range.tz, min: range.min.toISOString(),
      },
    };
  }

  /**
   * Share the dashboard with anyone, or with owners only. Owners only.
   * @throws Error "Access denied" when the caller isn't an owner.
   */
  async setPublic(networkId: string, userId: string, shared: boolean): Promise<{ public: boolean }> {
    const access = await networkDashboardDatabaseAdapter.access(networkId, userId);
    if (!access.exists || !access.owner) throw new Error('Access denied: Not an owner of this network');
    await networkDashboardDatabaseAdapter.setShared(networkId, shared);
    return { public: shared };
  }

  /**
   * The dashboard for one period, from the shared cache when it's there.
   * Filled on the first read and kept an hour; a result with a part that
   * timed out isn't kept, so the next read tries again.
   */
  private async get(networkId: string, key: string, range: DashboardRange): Promise<Pick<NetworkDashboard, 'live' | 'activity' | 'themes'>> {
    if (!isRedisConfigured()) return this.compute(networkId, key, range);
    const cacheKey = `network-dashboard:${key}`;
    const hit = await cacheAdapter.get<Pick<NetworkDashboard, 'live' | 'activity' | 'themes'>>(cacheKey);
    if (hit) return hit;
    const value = await this.compute(networkId, key, range);
    if (value.activity && value.themes) {
      await cacheAdapter.set(cacheKey, value, { ttl: DASHBOARD_TTL_SECONDS })
        .catch((error) => logger.error('Dashboard cache write failed', { error, networkId }));
    }
    return value;
  }

  private async compute(networkId: string, key: string, range: DashboardRange): Promise<Pick<NetworkDashboard, 'live' | 'activity' | 'themes'>> {
    // Short periods move by the minute; longer ones can wait a minute.
    const ttl = range.bucket === 'minute' || range.bucket === 'hour' ? LIVE_TTL_MS : ACTIVITY_TTL_MS;
    const live = cached(caches.live, networkId, LIVE_TTL_MS, async () => ({
      ...(await networkDashboardDatabaseAdapter.live(networkId)),
      at: new Date().toISOString(),
    }));
    const activity = cached(caches.activity, key, ttl, async () => ({
      ...(await networkDashboardDatabaseAdapter.activity(networkId, range)),
      at: new Date().toISOString(),
    }));
    const clusters = cached(caches.clusters, networkId, CLUSTERS_TTL_MS, () => buildClusters(networkId));
    const themes = cached(caches.themes, key, Math.max(ttl, THEMES_TTL_MS), async () => buildThemes(networkId, await clusters, range));

    const soft = <T>(p: Promise<T>, what: string, waitMs: number): Promise<T | null> =>
      Promise.race([
        p.catch((error) => { logger.error(`Dashboard ${what} failed`, { error, networkId }); return null; }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
      ]);

    const [liveValue, activityValue, themesValue] = await Promise.all([
      live,
      soft(activity, 'activity', 8_000),
      // Labeling waits on a model; the first view after a refresh may get none and the next one has them.
      soft(themes, 'themes', 6_000),
    ]);
    return { live: liveValue, activity: activityValue, themes: themesValue };
  }
}

export const networkDashboardService = new NetworkDashboardService();
