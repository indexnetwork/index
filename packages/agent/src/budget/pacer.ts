import type { AgentBudget, AgentPacing } from "@indexnetwork/client";

import type { NegotiateHook } from "../host.ts";
import { answerWith, type Model } from "../model.ts";
import type { NegotiateInput, NegotiationAction } from "../types.ts";

/**
 * Pacing: the personal agent's say over when an accept goes out.
 *
 * An intent's negotiator decides whether a pair is a fit (accept, counter,
 * decline). It never sends an accept itself when Index charges the seat: the
 * accept is handed to the owner's personal agent ({@link createAcceptHandoff}),
 * which decides, across everything waiting on all the owner's intents, what to
 * take on now and what waits ({@link decidePace}). Waiting takes no action at
 * all: nothing is sent and nothing is declined.
 *
 * Code holds only what is not a judgement ({@link pacingStop}): no balance, or
 * today's safety ceiling reached.
 */

/**
 * What a new owner's personal agent starts out knowing about pace, seeded
 * into their memory as an Index default. It is a memory, not a rule: the agent
 * weighs it and lets the owner's real behaviour take over.
 */
export const STARTING_MEMORY = "New here. Start around 3 opportunities a day for the first week, then follow how they answer.";

const PACE_INSTRUCTIONS = [
  "You are your principal's personal agent. You pace how many introductions reach them. Their intent agents have already decided each pair below is a fit and want to accept it. Accepting takes it on: it is shown to your principal (and the other person), who has 72 hours to answer, and it costs a $0.50 discovery fee from their balance. For each one you decide only when: now, or wait. Waiting takes no action — nothing is sent, nothing is declined — and you look again when your principal answers an introduction, one of theirs expires, or a new day begins.",
  "Pace your principal by how they actually engage. Keep about as many introductions in front of them as they answer, plus a little headroom so their pace can grow: when they clear what they have, give them more. Never shrink just because fewer were shown. The suggested pace is Index's arithmetic on their answers, a starting point for your judgement, not a cap.",
  "An answer (yes or pass) is engagement and opens room. An introduction that expired unanswered also frees room, but it is a sign they were not around: after expiries with no answers, take on very little — about one strong introduction every few days, as a way back in. A new principal with no history is not a quiet one: follow your memory.",
  "Your memory holds facts about your principal, each with where it came from. Weigh them. When a fact no longer applies (for example a starting default, once their own answers say more), list its id as done.",
  "Your recent decisions show what you chose before and what came of it: whether the introductions you took on were answered, passed, or expired. Learn from them.",
  "Compare each candidate with everything else waiting, across all their intents: the best fit goes first, not the oldest. Spending their balance on what they will answer is fine; taking on what they will not answer wastes the other person's time.",
  "Decide every candidate, each with a short reason in plain words a person could check.",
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

/** Where waiting accepts are kept; the hosted agent keeps them durably. */
export interface WaitingStore {
  list(userId: string): Promise<WaitingTurn[]>;
  get(userId: string, opportunityId: string): Promise<WaitingTurn | undefined>;
  put(item: WaitingTurn): Promise<void>;
  remove(userId: string, opportunityId: string): Promise<void>;
}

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
export function pacingStop(budget: AgentBudget, pacing: AgentPacing): string | null {
  if (pacing.balanceCents < budget.acceptCents) return "No balance left for discovery fees; nothing is sent until it is topped up.";
  if (pacing.agreementsToday >= pacing.ceiling) return `Today's safety ceiling of ${pacing.ceiling} introductions is reached.`;
  return null;
}

/** A fact the personal agent knows about its owner. */
export interface MemoryFact {
  id: string;
  fact: string;
  /** Where it came from, e.g. `index_default`. */
  source: string;
}

/** One of the personal agent's earlier pacing decisions, and what came of it. */
export interface PastDecision {
  opportunityId: string;
  choice: "now" | "wait";
  reason: string;
  at: string;
  /** The opportunity's status now: pending, accepted, rejected, expired, negotiating. */
  outcome: string | null;
}

/** One decision the personal agent made on a wake. */
export interface PaceDecision {
  opportunityId: string;
  choice: "now" | "wait";
  reason: string;
}

/** The personal agent answers through this one tool, so the answer is structured on any chat model. */
const PACE = {
  name: "record_pace",
  description: "Record your decision on every candidate introduction, and any memory facts that no longer apply.",
  parameters: {
    type: "object",
    properties: {
      decisions: {
        type: "array",
        description: "One entry per candidate, best first.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "The candidate's id." },
            choice: { type: "string", enum: ["now", "wait"] },
            reason: { type: "string", minLength: 1, description: "One sentence: why." },
          },
          required: ["id", "choice", "reason"],
          additionalProperties: false,
        },
      },
      doneMemory: { type: "array", items: { type: "string" }, description: "Ids of memory facts that no longer apply. Usually empty." },
    },
    required: ["decisions", "doneMemory"],
    additionalProperties: false,
  },
};

/**
 * One wake's pacing call: what to take on now, and why the rest wait.
 *
 * @returns A decision for every candidate (one the model left out waits), in the model's order; and memory ids it marked done.
 */
export async function decidePace(model: Model, input: {
  userId: string;
  budget: AgentBudget;
  now: Date;
  memory: MemoryFact[];
  history: PastDecision[];
  candidates: WaitingTurn[];
  signal?: AbortSignal;
}): Promise<{ decisions: PaceDecision[]; doneMemory: string[]; seen: Record<string, unknown> }> {
  const seen = situationOf(input.budget, input.budget.pacing, input.now);
  const answer = await answerWith<{ decisions?: unknown; doneMemory?: unknown }>(model, {
    instructions: PACE_INSTRUCTIONS,
    prompt: JSON.stringify({
      situation: seen,
      memory: input.memory.map((fact) => ({ id: fact.id, fact: fact.fact, source: fact.source })),
      recentDecisions: input.history,
      candidates: input.candidates.map((candidate) => ({
        id: candidate.opportunityId,
        waitingSince: candidate.since,
        pair: JSON.parse(candidate.summary) as unknown,
      })),
    }),
    answer: PACE,
    // One reason per candidate: an owner with many waiting needs room for all of them.
    maxTokens: 8192,
    retries: 2,
    tags: { op: "pace", user: input.userId },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const ids = new Set(input.candidates.map((candidate) => candidate.opportunityId));
  const decided = new Map<string, PaceDecision>();
  for (const item of Array.isArray(answer.decisions) ? answer.decisions : []) {
    const { id, choice, reason } = (item ?? {}) as { id?: unknown; choice?: unknown; reason?: unknown };
    if (typeof id !== "string" || !ids.has(id) || decided.has(id)) continue;
    decided.set(id, { opportunityId: id, choice: choice === "now" ? "now" : "wait", reason: typeof reason === "string" && reason ? reason : "No reason given." });
  }
  for (const id of ids) if (!decided.has(id)) decided.set(id, { opportunityId: id, choice: "wait", reason: "Left undecided by the pacing call." });
  const known = new Set(input.memory.map((fact) => fact.id));
  const doneMemory = Array.isArray(answer.doneMemory) ? answer.doneMemory.filter((id): id is string => typeof id === "string" && known.has(id)) : [];
  return { decisions: [...decided.values()], doneMemory, seen };
}

export interface AcceptHandoffOptions {
  /** The owner's budget. */
  readBudget: (userId: string) => Promise<AgentBudget | null | undefined>;
  /** Hand one accept to the owner's personal agent, which decides when it goes out. */
  hand: (item: WaitingTurn) => Promise<void>;
  /** The negotiator moved on from an accept it handed over earlier (it now counters or declines): forget it. */
  drop: (userId: string, opportunityId: string) => Promise<void>;
  now?: () => Date;
}

/**
 * The negotiator's hook when Index charges the seat: an accept is never sent
 * here, it goes to the personal agent. Nothing runs at all while the balance
 * is empty or today's ceiling is reached.
 *
 * @param inner - A hook to run inside this one, if the host has one.
 */
export function createAcceptHandoff(options: AcceptHandoffOptions, inner?: NegotiateHook): NegotiateHook {
  const now = options.now ?? (() => new Date());
  return async (input, next) => {
    const owner = input.user.id;
    let budget: AgentBudget | null | undefined;
    try {
      budget = await options.readBudget(owner);
    } catch (error) {
      // An unread budget is not a free one: nothing runs until it can be read.
      return { held: `The budget could not be read (${error instanceof Error ? error.message : String(error)}).` };
    }
    // A seat Index does not charge (budgets off, or nobody has claimed it) runs as it always did.
    if (!budget?.enabled) return inner ? inner(input, next) : next();
    const stop = pacingStop(budget, budget.pacing);
    if (stop) return { held: stop };

    const result = inner ? await inner(input, next) : await next();
    if (!("turn" in result)) return result;
    if (result.turn.action !== "accept") {
      await options.drop(owner, input.opportunity.id);
      return result;
    }
    await options.hand({
      userId: owner, intentId: input.intent.id, opportunityId: input.opportunity.id, turn: result.turn,
      summary: summaryOf(input, result.turn.message), since: now().toISOString(),
    });
    return { held: "Handed to the personal agent, which decides when it goes out." };
  };
}
