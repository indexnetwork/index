import type { FunnelSource } from "@/services/funnel";

/** Join-date presets. `custom` uses the from/to the staff member typed. */
export type FunnelRange = "all" | "7d" | "30d" | "90d" | "custom";

export interface FilterState {
  range: FunnelRange;
  /** Custom range ends, YYYY-MM-DD (UTC), only read when `range` is custom. */
  from: string | null;
  to: string | null;
  network: string | null;
  source: FunnelSource;
  person: string | null;
}

export const NO_FILTERS: FilterState = { range: "all", from: null, to: null, network: null, source: "all", person: null };

export const PRESETS: { r: FunnelRange; label: string; days?: number }[] = [
  { r: "all", label: "any time" },
  { r: "7d", label: "last 7 days", days: 7 },
  { r: "30d", label: "last 30 days", days: 30 },
  { r: "90d", label: "last 90 days", days: 90 },
];

/** The join dates a filter state asks for, as the API takes them. */
export function joinWindow(f: FilterState): { from: string | null; to: string | null } {
  if (f.range === "custom") return { from: f.from, to: f.to };
  const days = PRESETS.find((p) => p.r === f.range)?.days;
  if (!days) return { from: null, to: null };
  return { from: new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10), to: null };
}

