import { useAuthenticatedAPI } from '../lib/api';

export type FunnelSource = 'all' | 'web' | 'mcp';

/** What the funnel is narrowed to; they combine. `from`/`to` are join dates, YYYY-MM-DD. */
export interface FunnelFilters {
  network: string | null;
  from: string | null;
  to: string | null;
  source: FunnelSource;
  /** One person's matches instead of everyone; the other filters don't apply. */
  person: string | null;
}

export interface FunnelStep {
  k: string;
  label: string;
  def: string;
  n: number | null;
  rate: number | null;
  ref?: { n: number; rate: number | null };
  recorded: boolean;
}

export interface FunnelBar { label: string; n: number; note?: string }

export interface FunnelDay {
  /** The UTC day, YYYY-MM-DD. */
  day: string;
  n: number;
  next: number;
  /** Share of the 7 days up to this day who reached the next step by now. */
  rate: number | null;
  settling: boolean;
  partial: boolean;
}

export interface FunnelTimeline {
  nextLabel: string | null;
  settleDays: number | null;
  rateWindow: number;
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
  networks: { id: string; title: string; reached: number; next: number; rate: number }[] | null;
  people: { id: string; name: string; username: string | null; detail: string; days: number | null }[];
  ideas: string[];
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
  items: { opportunityId: string; other: string; otherUsername: string | null; network: string | null; detail: string; days: number }[];
  moreItems: number;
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
    sources: { web: number; mcp: number };
  };
  generatedAt: string;
}

export interface FunnelStuckPerson { name: string; email: string; username: string | null; source: 'web' | 'mcp'; joinedAt: string; reachedAt: string | null; daysStuck: number | null }
export interface FunnelUserHit { id: string; name: string; username: string | null; email: string }

const query = (params: Record<string, string | null | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  return q.toString();
};

const filterQuery = (f: FunnelFilters, step: string | null) =>
  query({ network: f.network, from: f.from, to: f.to, source: f.source === 'all' ? null : f.source, person: f.person, step });

export const createFunnelService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  // Staff-only: step counts under the filters, plus the closer view of one step.
  overview: (filters: FunnelFilters, step: string | null) =>
    api.get<FunnelOverview>(`/staff/funnel?${filterQuery(filters, step)}`),

  // Staff-only: everyone stuck at one step under the filters, with email, for a download.
  stuck: async (filters: FunnelFilters, step: string): Promise<FunnelStuckPerson[]> => {
    const res = await api.get<{ people: FunnelStuckPerson[] }>(`/staff/funnel/stuck?${filterQuery(filters, step)}`);
    return res.people || [];
  },

  // Staff-only: find a person for the person filter.
  searchPeople: async (q: string): Promise<FunnelUserHit[]> => {
    const res = await api.get<{ people: FunnelUserHit[] }>(`/staff/funnel/people?${query({ q })}`);
    return res.people || [];
  },
});
