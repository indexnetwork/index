import type { NegotiationSummary } from '@/services/negotiations';

export function activityTime(n: NegotiationSummary): number {
  return Math.max(Date.parse(n.updatedAt) || 0, Date.parse(n.lastTurn?.createdAt ?? '') || 0);
}

/** A person has one entry, even when their agents have met across many intents. */
export function groupPeers(negotiations: NegotiationSummary[]) {
  const byPerson = new Map<string, NegotiationSummary[]>();
  for (const n of negotiations) {
    const history = byPerson.get(n.counterparty.userId) ?? [];
    history.push(n);
    byPerson.set(n.counterparty.userId, history);
  }
  return [...byPerson.entries()].map(([id, history]) => {
    history.sort((a, b) => activityTime(b) - activityTime(a));
    return { id, person: history[0].counterparty, latest: history[0], history,
      active: history.filter((n) => !n.outcome && n.awaitingUserId !== null).length };
  }).sort((a, b) => activityTime(b.latest) - activityTime(a.latest) || a.id.localeCompare(b.id));
}

export function activityLabel(n: NegotiationSummary, viewerId?: string): string {
  if (n.outcome === 'agreed') return 'Your agents reached an agreement';
  if (n.outcome === 'declined') return 'The negotiation was declined';
  if (n.outcome === 'closed') return 'The negotiation closed';
  if (!n.awaitingUserId) return 'Your agents paused this negotiation';
  if (!n.lastTurn) return 'Your agents started a negotiation';
  const who = n.lastTurn.seatUserId === viewerId ? 'Your agent' : 'Their agent';
  if (n.lastTurn.action === 'counter') return `${who} suggested an alternative`;
  if (n.lastTurn.action === 'accept') return `${who} accepted the proposal`;
  if (n.lastTurn.action === 'decline') return `${who} passed on this proposal`;
  return `${who} made a proposal`;
}

export function relativeActivity(timestamp: number, now = Date.now()): string {
  if (!timestamp) return 'Time unavailable';
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}
