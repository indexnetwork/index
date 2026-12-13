import { useAuthenticatedAPI } from '../lib/api';

export type FunnelLens = 'all' | 'network' | 'cohort' | 'person';
export type FunnelSource = 'all' | 'web' | 'mcp';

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
  lens: FunnelLens;
  id: string | null;
  scopeLabel: string;
  unit: 'people' | 'matches';
  steps: FunnelStep[];
  step: string;
  view: FunnelView | null;
  person: FunnelPersonView | null;
  options: {
    networks: { id: string; title: string; members: number }[];
    cohorts: { id: string; label: string; n: number }[];
    sources: { web: number; mcp: number };
  };
  source: FunnelSource;
  generatedAt: string;
}

export interface FunnelStuckPerson { name: string; email: string; username: string | null; source: 'web' | 'mcp'; reachedAt: string | null; daysStuck: number | null }
export interface FunnelUserHit { id: string; name: string; username: string | null; email: string }

const query = (params: Record<string, string | null | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  return q.toString();
};

export const createFunnelService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  // Staff-only: step counts for a lens, plus the closer view of one step.
  overview: (lens: FunnelLens, id: string | null, step: string | null, source: FunnelSource) =>
    api.get<FunnelOverview>(`/staff/funnel?${query({ lens, id, step, source: source === 'all' ? null : source })}`),

  // Staff-only: everyone stuck at one step, with email, for a download.
  stuck: async (lens: FunnelLens, id: string | null, step: string, source: FunnelSource): Promise<FunnelStuckPerson[]> => {
    const res = await api.get<{ people: FunnelStuckPerson[] }>(`/staff/funnel/stuck?${query({ lens, id, step, source: source === 'all' ? null : source })}`);
    return res.people || [];
  },

  // Staff-only: find a person for the person lens.
  searchPeople: async (q: string): Promise<FunnelUserHit[]> => {
    const res = await api.get<{ people: FunnelUserHit[] }>(`/staff/funnel/people?${query({ q })}`);
    return res.people || [];
  },
});
