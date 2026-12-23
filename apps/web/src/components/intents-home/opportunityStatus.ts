/** How an opportunity row is labelled, shared by the person pane and the opportunity page. */
import { radarBucketForOpportunity } from "@/lib/radar-buckets";
import type { OpportunityLifecycleStatus, RadarCardItem } from "@/services/opportunities";

/** The row's status chip: what it says and its colour class. */
export function statusOf(item: RadarCardItem, hasChat: boolean): { label: string; cls: string } {
  const bucket = radarBucketForOpportunity(item.status, item.viewerCommitted, hasChat);
  if (bucket === "closed") return { label: item.status === "rejected" ? "not a fit" : "missed", cls: "paused" };
  if (bucket === "negotiating") return { label: "in progress", cls: "talks" };
  if (bucket === "awaiting you") return { label: "waiting on you", cls: "waiting" };
  return { label: "accepted", cls: "live" };
}

/** Every opportunity between you two, open or closed. */
export const LIVE_STATUSES: OpportunityLifecycleStatus[] = ["negotiating", "pending", "accepted"];
export const CLOSED_STATUSES: OpportunityLifecycleStatus[] = ["rejected", "expired"];
export const PAIR_STATUSES = [...LIVE_STATUSES, ...CLOSED_STATUSES];
