import type { AgentBudget, AgentPacing } from "@indexnetwork/client";

import type { NegotiateHook } from "../host.ts";
import { answerWith, type Model } from "../model.ts";
import type { NegotiateInput, NegotiationAction } from "../types.ts";

/**
 * The pacer: the personal agent's say over when an accept goes out.
 *
 * The negotiator decides whether a pair is a fit (accept, counter, decline).
 * The pacer decides only whether its owner should take this one on now or
 * later, from the situation: how they have been answering, what is already
 * in front of them, what else is waiting, their balance. It never declines;
 * "later" takes no action at all, and the accept waits at this seat's turn.
 *
 * Code holds only what is not a judgement: no balance or today's ceiling
 * reached means nothing runs. There is no daily share, no bar, no queue that
 * expires, and no morning: a waiting accept is looked at again when its owner
 * answers an introduction or one of theirs expires.
 */

/**
 * What a new owner's agent starts out knowing about pace, until the owner's
 * own answers say more. It is a memory, not a rule: the agent weighs it and
 * lets their real behaviour take over.
 */
export const STARTING_MEMORY = "New here. Start around 3 opportunities a day for the first week, then follow how they answer.";

const PACER_INSTRUCTIONS = [
  "You pace how many introductions reach your principal. Their negotiators have already decided each pair below is a fit and want to accept it. Accepting takes it on: it is shown to your principal (and the other person), who has 72 hours to answer, and it costs a $0.50 discovery fee from their balance. You decide only when: now, or later. Later takes no action — nothing is sent, nothing is declined — and you look again when your principal answers an introduction or one of theirs expires.",
  "Pace your principal by how they actually engage. Keep about as many introductions in front of them as they answer, plus a little headroom so their pace can grow: when they clear what they have, give them more. Never shrink just because fewer were shown. The suggested pace is Index's arithmetic on their answers, a starting point for your judgement, not a cap.",
  "An answer (yes or pass) is engagement and opens room. An introduction that expired unanswered also frees room, but it is a sign they were not around: after expiries with no answers, take on very little — about one strong introduction every few days, as a way back in. A new principal with no history is not a quiet one: follow what your memory says about new principals.",
  "Compare each one with everything else waiting, across all their intents: the best fit goes first, not the oldest. Spending their balance on what they will answer is fine; taking on what they will not answer wastes the other person's time.",
  "Give a short reason for each decision, in plain words a person could check.",
].join("\n\n");

/** One accept waiting for its owner's room. Plain JSON, so a host can keep it across restarts. */
export interface WaitingTurn {
  userId: string;
  intentId: string;
  opportunityId: string;
  turn: { action: NegotiationAction; message: string };
  /** What the pacer reads about this pair, captured when the negotiator decided. */
  summary: string;
  /** When it started waiting (ISO). */
  since: string;
}

/** Where waiting accepts are kept. In memory by default; the hosted agent keeps them durably. */
export interface WaitingStore {
  list(userId: string): Promise<WaitingTurn[]>;
  get(userId: string, opportunityId: string): Promise<WaitingTurn | undefined>;
  put(item: WaitingTurn): Promise<void>;
  remove(userId: string, opportunityId: string): Promise<void>;
}

/** @returns A waiting list that lives as long as this process. */
export function memoryWaiting(): WaitingStore {
  const lists = new Map<string, Map<string, WaitingTurn>>();
  return {
    list: async (userId) => [...lists.get(userId)?.values() ?? []],
    get: async (userId, opportunityId) => lists.get(userId)?.get(opportunityId),
    put: async (item) => {
      const list = lists.get(item.userId) ?? new Map<string, WaitingTurn>();
      list.set(item.opportunityId, item);
      lists.set(item.userId, list);
    },
    remove: async (userId, opportunityId) => {
      lists.get(userId)?.delete(opportunityId);
    },
  };
}

export interface PacerOptions {
  /** The pacing call's model, the same one the negotiator takes. */
  model: Model;
  /** The owner's budget, with `pacing` present when Index runs the pacing model. */
  readBudget: (userId: string) => Promise<AgentBudget | null | undefined>;
  waiting?: WaitingStore;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface Pacer {
  /** The hook for `Runtime.negotiate`. */
  hook: NegotiateHook;
  /** @returns Whether this opportunity's accept is already waiting, so the host need not run its negotiator again. */
  isWaiting: (userId: string, opportunityId: string) => Promise<boolean>;
  /** @returns How many accepts are waiting for this owner. */
  waitingCount: (userId: string) => Promise<number>;
  /**
   * Look again at everything waiting for this owner, because something
   * changed (they answered, or one of theirs expired), and send what now
   * deserves to go.
   *
   * @param submit - Submits one turn; false when Index refused it or the negotiation moved on.
   */
  relook: (userId: string, submit: (opportunityId: string, turn: { action: NegotiationAction; message: string }) => Promise<boolean>, signal?: AbortSignal) => Promise<{ accepted: number; waiting: number; dropped: number }>;
}

/** The pacer answers through this one tool, so the answer is structured on any chat model. */
const PACING = {
  name: "record_pacing",
  description: "Record which of the candidate introductions to take on now. Everything not listed waits, with no action.",
  parameters: {
    type: "object",
    properties: {
      now: {
        type: "array",
        description: "The candidates to accept now, best first. Empty when none should go now.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "The candidate's id." },
            reason: { type: "string", minLength: 1, description: "One sentence: why now." },
          },
          required: ["id", "reason"],
          additionalProperties: false,
        },
      },
      later: { type: "string", description: "One sentence: why the rest wait. Empty when nothing waits." },
    },
    required: ["now", "later"],
    additionalProperties: false,
  },
};

/** @returns What the pacer reads about one pair, from the negotiator's input and its accept. */
function summaryOf(input: NegotiateInput, message: string): string {
  const { intent, opportunity } = input;
  return JSON.stringify({
    goal: intent.statement || "(an introduction made to this principal; no intent of their own)",
    counterpart: { name: opportunity.counterpart, bio: opportunity.bio ?? null, location: opportunity.location ?? null },
    why: opportunity.why ?? null,
    introducer: opportunity.introducer?.name ?? null,
    acceptMessage: message,
  });
}

/** @returns The situation the pacer reads: the owner's own engagement and money, never anyone else's. */
function situationOf(budget: AgentBudget, pacing: AgentPacing, now: Date): Record<string, unknown> {
  return {
    utcTime: now.toISOString(),
    takenOnToday: pacing.agreementsToday,
    dailyCeiling: pacing.ceiling,
    shownNotYetAnswered: pacing.shownUnanswered,
    [`answeredLast${pacing.days}Days`]: pacing.answered,
    [`expiredUnansweredLast${pacing.days}Days`]: pacing.expired,
    daysOnIndex: pacing.daysOnIndex,
    suggestedPacePerDay: pacing.suggestedPace,
    balance: `$${(pacing.balanceCents / 100).toFixed(2)}`,
    feePerIntroduction: `$${(budget.acceptCents / 100).toFixed(2)}`,
  };
}

/** @returns Why code holds every turn now, or null when the pacer may decide. Only the balance and the ceiling. */
function hardStop(budget: AgentBudget, pacing: AgentPacing): string | null {
  if (pacing.balanceCents < budget.acceptCents) return "No balance left for discovery fees; nothing is sent until it is topped up.";
  if (pacing.agreementsToday >= pacing.ceiling) return `Today's safety ceiling of ${pacing.ceiling} introductions is reached.`;
  return null;
}

/**
 * Ask the pacer which candidates go now.
 *
 * @returns The ids to accept now, best first, each with its reason; and why the rest wait.
 */
async function choose(model: Model, budget: AgentBudget, pacing: AgentPacing, now: Date, candidates: { id: string; summary: string; waitingSince?: string; fresh?: boolean }[], signal?: AbortSignal): Promise<{ now: { id: string; reason: string }[]; later: string }> {
  const memory = pacing.suggestedPace === null ? [STARTING_MEMORY] : [];
  const answer = await answerWith<{ now?: unknown; later?: unknown }>(model, {
    instructions: PACER_INSTRUCTIONS,
    prompt: JSON.stringify({
      situation: situationOf(budget, pacing, now),
      memory,
      candidates: candidates.map((candidate) => ({
        id: candidate.id,
        ...(candidate.fresh ? { justDecided: true } : { waitingSince: candidate.waitingSince }),
        pair: JSON.parse(candidate.summary) as unknown,
      })),
    }),
    answer: PACING,
    tags: { op: "pace" },
    ...(signal ? { signal } : {}),
  });
  const ids = new Set(candidates.map((candidate) => candidate.id));
  const picked = Array.isArray(answer.now)
    ? answer.now.filter((item): item is { id: string; reason: string } =>
      !!item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" && ids.has((item as { id: string }).id))
    : [];
  return { now: picked, later: typeof answer.later === "string" ? answer.later : "" };
}

/**
 * Build the pacer.
 *
 * @param options - The model, where the budget comes from, and where waiting accepts are kept.
 * @param inner - A hook to run inside this one, if the host has one.
 */
export function createPacer(options: PacerOptions, inner?: NegotiateHook): Pacer {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const waiting = options.waiting ?? memoryWaiting();

  const hook: NegotiateHook = async (input, next) => {
    const owner = input.user.id;
    let budget: AgentBudget | null | undefined;
    try {
      budget = await options.readBudget(owner);
    } catch (error) {
      // An unread budget is not a free one: nothing runs until it can be read.
      return { held: `The budget could not be read (${error instanceof Error ? error.message : String(error)}).` };
    }
    // A seat Index does not charge (budgets off, or nobody has claimed it) runs as it always did.
    if (!budget?.enabled || !budget.pacing) return inner ? inner(input, next) : next();
    const stop = hardStop(budget, budget.pacing);
    if (stop) return { held: stop };

    const result = inner ? await inner(input, next) : await next();
    if (!("turn" in result) || result.turn.action !== "accept") return result;

    const summary = summaryOf(input, result.turn.message);
    const others = (await waiting.list(owner)).filter((item) => item.opportunityId !== input.opportunity.id);
    let decision: Awaited<ReturnType<typeof choose>>;
    try {
      decision = await choose(options.model, budget, budget.pacing, now(), [
        { id: input.opportunity.id, summary, fresh: true },
        ...others.map((item) => ({ id: item.opportunityId, summary: item.summary, waitingSince: item.since })),
      ], input.signal);
    } catch (error) {
      // A failed pacing call waits: an error is never a reason to spend.
      decision = { now: [], later: `The pacing call failed (${error instanceof Error ? error.message : String(error)}).` };
    }
    const mine = decision.now.find((item) => item.id === input.opportunity.id);
    if (mine) {
      await waiting.remove(owner, input.opportunity.id);
      log(`  pace now ${input.opportunity.id}: ${mine.reason}`);
      return result;
    }
    const earlier = await waiting.get(owner, input.opportunity.id);
    await waiting.put({
      userId: owner, intentId: input.intent.id, opportunityId: input.opportunity.id, turn: result.turn,
      summary, since: earlier?.since ?? now().toISOString(),
    });
    log(`  pace later ${input.opportunity.id}: ${decision.later}`);
    return { held: `Waiting for room: ${decision.later || "not now."}` };
  };

  const relook: Pacer["relook"] = async (userId, submit, signal) => {
    const items = await waiting.list(userId);
    if (!items.length) return { accepted: 0, waiting: 0, dropped: 0 };
    let accepted = 0, dropped = 0;
    const budget = await options.readBudget(userId);
    if (!budget?.enabled || !budget.pacing) {
      // Index stopped charging this seat: everything waiting was only waiting for money, so it goes.
      for (const item of items) {
        await waiting.remove(userId, item.opportunityId);
        if (await submit(item.opportunityId, item.turn)) accepted++; else dropped++;
      }
      return { accepted, waiting: 0, dropped };
    }
    if (hardStop(budget, budget.pacing)) return { accepted: 0, waiting: items.length, dropped: 0 };
    const decision = await choose(options.model, budget, budget.pacing, now(),
      items.map((item) => ({ id: item.opportunityId, summary: item.summary, waitingSince: item.since })), signal);
    const byId = new Map(items.map((item) => [item.opportunityId, item]));
    let room = Math.min(budget.pacing.ceiling - budget.pacing.agreementsToday, Math.floor(budget.pacing.balanceCents / budget.acceptCents));
    for (const pick of decision.now) {
      if (room <= 0) break;
      const item = byId.get(pick.id);
      if (!item) continue;
      // Out of the list before it is sent: one Index refused, or whose negotiation moved on, is not retried.
      await waiting.remove(userId, item.opportunityId);
      if (await submit(item.opportunityId, item.turn)) {
        accepted++;
        room--;
        log(`  pace now ${item.opportunityId} (relook): ${pick.reason}`);
      } else {
        dropped++;
      }
    }
    if (decision.later) log(`  pace later for ${userId}: ${decision.later}`);
    return { accepted, waiting: items.length - accepted - dropped, dropped };
  };

  return {
    hook,
    isWaiting: async (userId, opportunityId) => !!await waiting.get(userId, opportunityId),
    waitingCount: async (userId) => (await waiting.list(userId)).length,
    relook,
  };
}
