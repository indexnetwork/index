import type { AgentBudget } from "@indexnetwork/client";

/**
 * Budget pacing, the way ad platforms pace a campaign: spread what is left of
 * the month evenly over the days left, and spend on an accept only when it
 * clears today's bar. Nothing here calls a model.
 *
 * The bar is the value an accept must be judged to have, on the judge's 0–1
 * scale where {@link FLOOR} means "worth $0.50 at all". It rises as today's
 * share fills, rises for an intent that already took its share today, and
 * moves with the intent's record: accepts the humans went on to take lower
 * it, accepts they rejected raise it. That record is the only learning.
 */

/** Below this an accept is not worth paying for on any day. */
export const FLOOR = 0.45;
/** Going past today's even share takes an exceptional opportunity. */
export const STRETCH_BAR = 0.8;
/** No bar is ever set higher than this, so a strong enough opportunity always has a way in. */
export const CEILING = 0.95;
/** How far the bar climbs across today's even share. */
const FILL_SPAN = 0.25;
/** How far an intent's record moves its bar, at a record of all yes or all no. */
const RECORD_WEIGHT = 0.2;
/** Extra bar for an intent that already took its share of today. */
const SHARE_PENALTY = 0.1;
/** An owner with more than this many days of decisions waiting is shown nothing new until they catch up. */
export const INBOX_DAYS = 3;

const DAY_MS = 86_400_000;

export type Pace =
  /** Index charges nothing: accept as the negotiator decided. */
  | { kind: "free" }
  /** No money for this accept now. Leave the turn and try again later. */
  | { kind: "defer"; reason: string }
  /** Money is there: judge the opportunity, and spend if it clears `bar`. */
  | { kind: "judge"; bar: number; stretch: boolean; reason: string };

/** @returns `value` held between `low` and `high`. */
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * The owner's own inbox, never anyone else's: while they are more than
 * {@link INBOX_DAYS} days of reviews behind, nothing new should reach them.
 *
 * @param budget - The owner's budget as Index reports it.
 * @returns Why new introductions wait, or null when the owner is keeping up.
 */
export function inboxFull(budget: AgentBudget): string | null {
  if (!budget.enabled || budget.waiting === undefined) return null;
  if (budget.waiting <= INBOX_DAYS * Math.max(1, budget.reviewsPerDay ?? 1)) return null;
  return `${budget.waiting} introductions are already waiting on the owner; new ones wait until they catch up.`;
}

/**
 * Index lets only so many of an owner's proposals stand at once. A proposal
 * past that is refused, so a negotiator about to make one waits for a slot
 * rather than spending a model run on a turn that cannot land.
 *
 * @param budget - The owner's budget as Index reports it.
 * @returns Why the proposal waits, or null when a slot is free.
 */
export function proposalsFull(budget: AgentBudget): string | null {
  if (!budget.enabled || budget.openProposals === undefined || budget.openProposalLimit === undefined) return null;
  if (budget.openProposals < budget.openProposalLimit) return null;
  return `${budget.openProposals} proposals are already waiting on counterparts; this one goes out when one of them answers.`;
}

/**
 * @param budget - The owner's budget as Index reports it.
 * @param intentId - The intent this accept stands on.
 * @param now - The clock.
 * @returns Whether this accept can be paid for now, and the bar it must clear.
 */
export function pace(budget: AgentBudget, intentId: string, now: Date): Pace {
  if (!budget.enabled) return { kind: "free" };
  const full = inboxFull(budget);
  if (full) return { kind: "defer", reason: full };
  const cost = budget.acceptCents;
  const remaining = budget.monthlyCents - budget.spentCents;
  if (remaining < cost) return { kind: "defer", reason: `This month's budget is spent; it renews ${budget.periodEnd.slice(0, 10)}.` };

  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysLeft = Math.max(1, Math.ceil((Date.parse(budget.periodEnd) - dayStart) / DAY_MS));
  // What today was given when it began: unspent days roll forward, overspent ones are paid back.
  const allowance = (remaining + budget.spentTodayCents) / daysLeft;
  const share = allowance / cost;
  const taken = budget.acceptsToday;

  let bar: number;
  let stretch = false;
  if (taken + 1 <= share) {
    bar = FLOOR + FILL_SPAN * (taken / Math.max(1, share));
  } else if (taken < Math.min(Math.floor(share) + 1, budget.dailyAccepts + 1)) {
    bar = STRETCH_BAR;
    stretch = true;
  } else {
    return { kind: "defer", reason: `Today's share of the budget (${taken} of ${share.toFixed(1)} accepts) is spent.` };
  }

  const record = budget.intents.find((entry) => entry.intentId === intentId);
  if (record) {
    // Beta(1,1): no decided outcomes reads as even odds and moves nothing.
    const yes = (record.humanAccepted + 1) / (record.humanAccepted + record.humanRejected + 2);
    bar += RECORD_WEIGHT * (0.5 - yes);
    const intents = Math.max(1, budget.activeIntents);
    if (intents > 1 && record.acceptsToday >= Math.ceil(share / intents)) bar += SHARE_PENALTY;
  }

  bar = clamp(bar, FLOOR, CEILING);
  return {
    kind: "judge",
    bar,
    stretch,
    reason: stretch
      ? `Past today's even share (${taken} of ${share.toFixed(1)} accepts); only an exceptional opportunity is worth it.`
      : `${taken} of ${share.toFixed(1)} accepts taken today.`,
  };
}

/** What to do with an accept, once judged. */
export type Verdict =
  | { kind: "spend"; reason: string; value?: number; bar?: number }
  | { kind: "pass"; reason: string; value: number; bar: number }
  | { kind: "defer"; reason: string; value?: number; bar?: number };

/**
 * @param value - The judge's 0–1 value for this accept.
 * @param bar - Today's bar for it.
 * @returns Spend when it clears the bar; pass when it is not worth paying for on any day; otherwise defer to a lighter day.
 */
export function verdictFor(value: number, bar: number, reason: string): Verdict {
  if (value >= bar) return { kind: "spend", reason, value, bar };
  if (value < FLOOR) return { kind: "pass", reason, value, bar };
  return { kind: "defer", reason: `Worth it on a lighter day (${value.toFixed(2)} under today's bar of ${bar.toFixed(2)}). ${reason}`, value, bar };
}
