import { NetworkThemeLabeler } from '@indexnetwork/protocol';

import { networkDashboardDatabaseAdapter, type DashboardActivityRow, type DashboardLiveRow, type DashboardThemeIntent } from '../adapters/network-dashboard.database.adapter';
import { log } from '../lib/log';

const logger = log.service.from('NetworkDashboardService');

/** How long each part of the dashboard is reused before the database is asked again. */
const LIVE_TTL_MS = 15_000;
const ACTIVITY_TTL_MS = 60_000;
const THEMES_TTL_MS = 15 * 60_000;
/** A theme needs at least this many different people behind it, so it never points at anyone. */
const THEME_MIN_PEOPLE = 5;
const MAX_THEMES = 12;

export interface DashboardTheme {
  label: string;
  people: number;
  intents: number;
  last7: number;
  prev7: number;
  offering: number;
  looking: number;
  matched: number;
  /** Position on the theme map, -1..1: themes close in meaning sit close together. */
  x: number;
  y: number;
}

export interface NetworkDashboard {
  live: DashboardLiveRow & { at: string };
  activity: (DashboardActivityRow & { at: string }) | null;
  themes: { at: string; items: DashboardTheme[] } | null;
}

type Entry<T> = { at: number; value: Promise<T> };
const caches = {
  live: new Map<string, Entry<DashboardLiveRow & { at: string }>>(),
  activity: new Map<string, Entry<DashboardActivityRow & { at: string }>>(),
  themes: new Map<string, Entry<{ at: string; items: DashboardTheme[] }>>(),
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

async function buildThemes(networkId: string): Promise<{ at: string; items: DashboardTheme[] }> {
  const at = new Date().toISOString();
  const rows: DashboardThemeIntent[] = await networkDashboardDatabaseAdapter.themeIntents(networkId);
  const people = new Set(rows.map((r) => r.userId)).size;
  if (rows.length < THEME_MIN_PEOPLE * 2 || people < THEME_MIN_PEOPLE * 2) return { at, items: [] };

  const vectors = rows.map((r) => normalize(r.vector));
  const k = Math.max(3, Math.min(MAX_THEMES, Math.round(Math.sqrt(rows.length / 3))));
  const { assign, centroids } = kmeans(vectors, k);

  const now = Date.now();
  const week = 7 * 86_400_000;
  const groups = centroids.map((centroid, j) => {
    const members = rows.map((r, i) => ({ r, i })).filter(({ i }) => assign[i] === j);
    return { centroid, members, people: new Set(members.map(({ r }) => r.userId)).size };
  }).filter((g) => g.people >= THEME_MIN_PEOPLE);
  if (groups.length === 0) return { at, items: [] };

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
  const items = groups.map((g, j) => {
    const list = g.members.map(({ r }) => r);
    return {
      label: labels[j] ?? '',
      people: g.people,
      intents: list.length,
      last7: list.filter((r) => now - r.createdAt.getTime() < week).length,
      prev7: list.filter((r) => { const age = now - r.createdAt.getTime(); return age >= week && age < 2 * week; }).length,
      offering: list.filter((r) => r.offering).length,
      looking: list.filter((r) => !r.offering).length,
      matched: list.filter((r) => r.matched).length,
      ...positions[j],
    };
  }).filter((t) => t.label);
  return { at, items: items.sort((a, b) => b.people - a.people) };
}

// ─── Service ─────────────────────────────────────────────────────────────────

/**
 * A network's dashboard: live counts (15 s), activity over time (1 min) and
 * themes (15 min). Each part is cached per network and shared by all viewers;
 * a slow or failed part comes back null and the page shows the rest.
 */
export class NetworkDashboardService {
  /**
   * The dashboard when this viewer may see it: anyone for an open network,
   * members only for an invite-only one. Null otherwise (the caller 404s).
   */
  async forViewer(networkId: string, userId: string | null): Promise<NetworkDashboard | null> {
    const access = await networkDashboardDatabaseAdapter.access(networkId, userId);
    if (!access.exists || (!access.open && !access.member)) return null;
    return this.get(networkId);
  }

  private async get(networkId: string): Promise<NetworkDashboard> {
    const live = cached(caches.live, networkId, LIVE_TTL_MS, async () => ({
      ...(await networkDashboardDatabaseAdapter.live(networkId)),
      at: new Date().toISOString(),
    }));
    const activity = cached(caches.activity, networkId, ACTIVITY_TTL_MS, async () => ({
      ...(await networkDashboardDatabaseAdapter.activity(networkId)),
      at: new Date().toISOString(),
    }));
    const themes = cached(caches.themes, networkId, THEMES_TTL_MS, () => buildThemes(networkId));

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
