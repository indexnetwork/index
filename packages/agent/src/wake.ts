import type { Counterparty, CounterpartyPick, Index } from "@indexnetwork/client";

import { BRIEF_LIMIT, BRIEF_PROMPT, DECISIONS, principalFacts, principalOnly, recordBrief, screens, type Screen } from "./brief.ts";
import { run } from "./loop.ts";
import { tool, type Tool } from "./tool.ts";
import type { ConversationEntry, Decision, Intent, Opportunity, WakeAction, WakeInput, WakeResult } from "./types.ts";

/** How many turns a wake gets: room to decide a few things, speak, and search. */
const WAKE_STEPS = 8;

/** How many angles one search may cover. All of them run in that single call. */
const SEARCH_QUERIES = 5;

/** How many counterparties one call may open, matching what Index accepts. */
const OPEN_LIMIT = 30;

/**
 * The fewest negotiations an intent is given by its own discovery. The screen
 * may judge everyone a mismatch, but an intent that reaches no one learns
 * nothing: the strongest of those it skipped are reached anyway, so every
 * intent explores at least this many people when the community has them.
 */
export const MIN_NEGOTIATIONS = 5;

/** What a paused opportunity is, and the one reason to resume it. */
const PAUSED_PROMPT = "An opportunity marked paused is still in talks, but nobody has the turn: its last round ended on a decline or a full round. Resume it with resume_negotiation only when your principal's unanswered message bears on that pair: a new fact, a changed or widened requirement, an instruction about this person. Its brief carries what is new, and its negotiator takes the first turn of a new round. A message that changes nothing about the pair is not a reason to try again: leave it paused.";

const WAKE_PROMPT = [
  "You think for your principal about one intent, because something just happened on it. Your job is to work out what that event actually changes, and to act only there.",
  "A wake is situational. You are not reviewing the intent: you do not owe every opportunity a decision, every open question an answer, or the principal a status report. Touching nothing is a normal outcome, and staying silent is better than manufacturing work.",
  BRIEF_PROMPT,
  "An intent with nothing open yet is the one case where breadth is the whole job: discover people in several different directions at once, since the kinds of person who could serve it are rarely one kind. Everyone discovered is reached, so how wide you cast is decided entirely by the queries you write — being thorough once, at the start, is what spares your principal a trickle of one introduction at a time. That wake asks your principal nothing: its briefs are written from their statement and their profile, and everyone it reaches is briefed and proposed to before any answer could arrive. The first thing worth putting to them is whatever a negotiator stalls on.",
  "Do not re-decide an opportunity whose brief and decision still hold. A stall alone is not a reason to decide again — the stall is what the principal is asked about, and deciding on it would close the negotiation with the fact still missing.",
  "A stall with no questionId has never been put to your principal, and is settled on this wake: ask them for what it is missing, naming it in stalled, or resolve_stall when their own words already cover it. A question already waiting on your principal about some other fact is not a reason to hold it back, and neither is their silence: the negotiator that stalled is held until then, so leaving it is how a negotiation stops for good. A stall whose question is still waiting is left alone. A stall marked answered is decided on this wake with set_brief, in a brief that carries the answer: that decision is what resumes its negotiator. Stalls missing the same fact about your principal share one intent-scoped question that names all of them, even when each counterpart wanted it for a different reason: ask what their app does once, not whether it is in education for one and fintech for another.",
  PAUSED_PROMPT,
  "Do not re-ask what this conversation already answered. A question standing open is not a reason to expire it either: retire one only when the principal's own words have made its answer unable to change anything.",
  "When unansweredMessage is present, answer that direct message exactly once with reply_principal: briefly and in English, even when they wrote in another language, grounded only in the conversation, opportunities and principal facts. Never invent facts. A bare greeting or acknowledgement gets a short, natural answer. If the message also changes something — a fact, preference or instruction — act on it with the other tools as usual. When it accepts or rejects someone in the opportunity list, call accept_opportunity or reject_opportunity for that opportunity, then reply_principal with what the tool returned. Leave everyone else alone. This reply replaces the note for this wake; do not write both unless questions follow.",
  "Before you ask anything, write one note. The note is your voice to your principal, and it covers only what you did on this wake — the decisions you just made, and why the questions you are about to ask matter. A discovery is not a note: the sentence your principal reads is the plan you pass to reach_counterparties, and the queries are shown on their own. Do not recap who you discovered or reached out to. Say discovered and reaching out, never search or searching. Not a summary of the intent, and never a negotiator's own moves. If you replied to a direct message and must ask a question, the note is still required before ask_principal.",
  "An opportunity whose status is agreed, declined or closed has settled for good, unlike a paused one: neither set_brief nor resume_negotiation reopens it, and nothing can start a new one with the same person on this intent. When your principal asks to reopen one, tell them it has ended.",
  "Tell your principal only what a tool has already returned on this wake: act first, then reply. Never say something happened that no tool confirmed.",
  "Do not invent facts. Do not contradict what your principal's conversation already settled. You never take a negotiation turn yourself.",
].join("\n\n");

/** The line a morning wake adds. */
export const MORNING =
  "It is morning. Anyone new along this intent's earlier queries has already been reached. Call reach_counterparties only if your principal's message asks for new people; otherwise do not discover. Ask only when a missing fact would change who you reach out to. Your note is a report your principal's personal agent reads, not a greeting. Write it only when this morning decided something: the plan you pass to reach_counterparties, or a decision, or why a question matters. Do not recap who you discovered. Otherwise stop.";

/** The longest answer option a question may offer: a tap, not a sentence. */
const OPTION_MAX = 40;

/** How many focused passes a wake makes over the stalls it still owes. */
const STALL_PASSES = 3;

/** How many of a negotiation's latest turns a wake reads. */
const TURNS_READ = 2;

/** Statuses of a negotiation that will never take another turn. */
const SETTLED = new Set(["agreed", "declined", "closed"]);

/**
 * A settled negotiation never takes another turn, so recording a brief on it
 * would let the wake tell its principal it resumed when nothing will run it.
 *
 * @param opportunity - The opportunity a tool was called on.
 * @throws When it is agreed, declined or closed.
 */
function refuseSettled(opportunity: Opportunity): void {
  if (!SETTLED.has(opportunity.status)) return;
  throw new Error(`The negotiation with ${opportunity.counterpart || "this counterpart"} is ${opportunity.status} and cannot be reopened. Nothing was recorded.`);
}

/**
 * What a wake reads of its opportunities: only as much as it can act on, with
 * the ones that change least first so the prompt's prefix stays cacheable.
 * Settled ones stay listed so accept and reject still resolve them, and one
 * whose stall already waits on a question is left alone, so neither needs its
 * turns or brief.
 *
 * @param opportunities - The intent's opportunities as the host assembled them.
 * @returns Settled, then waiting on a question, then the rest.
 */
function view(opportunities: Opportunity[]): Partial<Opportunity>[] {
  const settled: Partial<Opportunity>[] = [];
  const waiting: Partial<Opportunity>[] = [];
  const rest: Partial<Opportunity>[] = [];
  for (const opportunity of opportunities) {
    const { id, counterpart, status, decision, stall, turns } = opportunity;
    if (SETTLED.has(status)) settled.push({ id, counterpart, status, ...(decision ? { decision } : {}) });
    else if (stall?.questionId && !stall.answered) waiting.push({ id, counterpart, status, stall });
    else rest.push(turns ? { ...opportunity, turns: turns.slice(-TURNS_READ) } : opportunity);
  }
  return [...settled, ...waiting, ...rest];
}

/**
 * The questions still waiting on the principal, mirroring how the host reads
 * the same transcript: an answer or an expiry retires one, a later question
 * does not.
 *
 * @param conversation - The intent's conversation, oldest first.
 * @returns Each open question's text by id.
 */
function openQuestions(conversation: ConversationEntry[]): Map<string, string> {
  const open = new Map<string, string>();
  for (const entry of conversation) {
    if (!entry.questionId) continue;
    if (entry.kind === "question") open.set(entry.questionId, entry.text);
    else if (entry.kind === "answer" || entry.kind === "expire") open.delete(entry.questionId);
  }
  return open;
}

/**
 * Find the latest direct message that has not received a direct reply.
 * An answer to a question is not a direct message; notes and bookkeeping do not reply.
 *
 * @param conversation - The intent's conversation, oldest first.
 * @returns The message to answer, or null when none is waiting.
 */
export function unansweredPrincipalMessage(conversation: ConversationEntry[]): { text: string } | null {
  let answered = false;
  for (let index = conversation.length - 1; index >= 0; index--) {
    const entry = conversation[index]!;
    if (entry.kind === "user" || entry.kind === "answer") {
      return entry.kind === "user" && !answered ? { text: entry.text } : null;
    }
    if (entry.kind === "reply") answered = true;
  }
  return null;
}

/**
 * Discover along each query and open each intent that does not already share
 * a negotiation with this one. A negotiation on some other pair does not
 * count. A person holding several matching intents keeps one seat, at their
 * strongest. Discovery that is not a since-catch-up tops an intent up to
 * {@link MIN_NEGOTIATIONS} with the strongest candidates the screen skipped,
 * never with one it found to be the owner's own duplicate account.
 *
 * @param client - Index for this owner.
 * @param intent - The intent to open from.
 * @param queries - Each direction to discover separately.
 * @param since - When set, only people whose intent arrived after this ISO time.
 * @param keep - When set, only the people it reaches are opened; a skip may be let back in, a duplicate never.
 * @returns How many distinct people were found, how many were picked, and the opportunities opened.
 */
export async function reach(
  client: Index,
  intent: Intent,
  queries: string[],
  since?: string,
  keep?: (candidate: Counterparty) => Promise<Screen>,
  expiresAt?: string,
): Promise<{ found: number; picked: number; opened: string[] }> {
  // Each angle asks for as many as one call may open, so a single query is
  // never the reason only a handful are reached.
  const results = await Promise.all(queries.map((query) => client.discover(intent.id, query, OPEN_LIMIT, since)));
  const found = new Map<string, Counterparty>();
  for (const counterparty of results.flat()) {
    const seen = found.get(counterparty.userId);
    if (!seen || counterparty.score > seen.score) found.set(counterparty.userId, counterparty);
  }
  if (!found.size) return { found: 0, picked: 0, opened: [] };

  const negotiations = await client.listIntentNegotiations(intent.id);
  const started = new Set(negotiations.map((negotiation) => negotiation.counterparty.intentId));
  const ranked = [...found.values()]
    .filter((counterparty) => !started.has(counterparty.intentId))
    .sort((left, right) => right.score - left.score)
    .slice(0, OPEN_LIMIT);
  const screened: Screen[] = keep ? await Promise.all(ranked.map(keep)) : ranked.map(() => "reach");
  // Ranked is strongest first, so the skipped ones let back in are the strongest skipped.
  let shortfall = since ? 0 : MIN_NEGOTIATIONS - negotiations.length - screened.filter((screen) => screen === "reach").length;
  for (let i = 0; i < ranked.length && shortfall > 0; i++) {
    if (screened[i] !== "skip") continue;
    screened[i] = "reach";
    shortfall--;
  }
  const picks: CounterpartyPick[] = ranked
    .filter((_, i) => screened[i] === "reach")
    .map((counterparty) => ({ intentId: counterparty.intentId, networkId: counterparty.networkId, ...(expiresAt ? { expiresAt } : {}) }));
  if (!picks.length) return { found: found.size, picked: 0, opened: [] };

  const created = await client.createOpportunities(intent.id, picks);
  return { found: found.size, picked: picks.length, opened: created.map((opportunity) => opportunity.opportunityId) };
}

/**
 * One wake over one intent: a single reasoning pass that decides what this
 * event requires, in whatever mix of deciding, speaking and searching that
 * takes — or nothing.
 *
 * Every decision is reported through `onBrief` the moment it lands, so its
 * negotiator can start while the wake is still thinking.
 *
 * @param input - The intent, its conversation, its opportunities, the model, and Index.
 * @returns The actions for the host to persist and run. Empty means stay silent.
 */
export async function wake(input: WakeInput): Promise<WakeResult> {
  const { user, intent, opportunities, client } = input;
  const actions: WakeAction[] = [];
  const conversation = principalOnly(input.principalConversation);
  let unansweredMessage = unansweredPrincipalMessage(input.principalConversation);
  /** Whether the message above has had its reply on this wake. */
  let replied = false;
  const open = openQuestions(input.principalConversation);
  const byId = new Map(opportunities.map((opportunity) => [opportunity.id, opportunity]));
  /** Opportunities whose stall a question on this wake asks about. */
  const asking = new Set<string>();
  /** Opportunities whose per-person question was sent back once to be asked as a shared fact. */
  const pushedBack = new Set<string>();
  let noted = false;
  /** The host's first failure to persist a decision, raised once the loop is done. */
  let unpersisted: unknown;
  /** Whether this wake has run discovery. */
  let discovered = false;
  const screen = { user, intent, principalConversation: input.principalConversation, model: input.model, ...(input.decide ? { decide: input.decide } : {}), ...(input.now ? { now: input.now } : {}), ...(input.signal ? { signal: input.signal } : {}) };

  /**
   * @param opportunityId - An opportunity in this wake's list.
   * @param status - The principal's verdict.
   * @returns What the reply must report.
   * @throws When no direct message is waiting, or the id is not in this list.
   */
  async function verdict(opportunityId: string, status: "accepted" | "rejected"): Promise<string> {
    if (!unansweredMessage) throw new Error("No unanswered direct message from your principal.");
    if (!byId.has(opportunityId)) {
      throw new Error(`No opportunity ${opportunityId}. Use one of: ${[...byId.keys()].join(", ") || "none"}.`);
    }
    const result = status === "accepted"
      ? await client.acceptOpportunity(opportunityId)
      : await client.rejectOpportunity(opportunityId);
    return `Opportunity ${result.status}: ${result.opportunityId}.`;
  }

  /**
   * Whether the host could persist a decision is not the model's business. A
   * failure told back as a tool result would have it reason about the host's
   * problem and write briefs about it, so it is kept for the caller and raised
   * once the loop ends.
   *
   * @param decided - One opportunity's actions, for the host to publish and run.
   */
  async function persist(decided: WakeAction[]): Promise<void> {
    try {
      await input.onBrief?.(decided);
    } catch (cause) {
      unpersisted ??= cause;
    }
  }

  /** @returns Opportunities whose stall this wake has neither asked about, resolved, nor decided after its answer. */
  function owed(): string[] {
    return opportunities
      .filter(({ id, stall }) => stall && (stall.answered || (!stall.questionId && !asking.has(id))))
      .map(({ id }) => id);
  }

  const tools: Tool<never>[] = [
    tool({
      name: "set_brief",
      description:
        "Decide one opportunity that is still negotiating and brief its negotiator. Its negotiator starts as soon as you call this. An agreed, declined or closed one cannot be briefed or reopened. The brief text is required when that opportunity has none yet, and otherwise replaces the standing one.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          opportunityId: { type: "string" },
          decision: { type: "string", enum: DECISIONS },
          brief: { type: "string", minLength: 1, maxLength: BRIEF_LIMIT },
        },
        required: ["opportunityId", "decision"],
      },
      run: async ({ opportunityId, decision, brief }: { opportunityId: string; decision: Decision; brief?: string }) => {
        const opportunity = byId.get(opportunityId);
        if (!opportunity) {
          throw new Error(`No opportunity ${opportunityId}. Use one of: ${[...byId.keys()].join(", ") || "none"}.`);
        }
        refuseSettled(opportunity);
        if (opportunity.paused) {
          throw new Error("This negotiation is paused, so a decision alone moves nothing. Use resume_negotiation if your principal's new context bears on this pair; otherwise leave it.");
        }
        const decided = recordBrief(opportunity, decision, brief);
        actions.push(...decided);
        // The standing brief moves with the decision, so a second call in this
        // same wake is judged against what was just written.
        if (brief) opportunity.brief = brief;
        opportunity.decision = decision;
        const held = opportunity.stall && !opportunity.stall.answered && (decision === "continue" || decision === "accept");
        if (!held) delete opportunity.stall;
        await persist(decided);
        return held
          ? "Brief recorded. Its negotiator stays held: the stall still needs its question asked, answered, or resolve_stall."
          : "Brief recorded, and its negotiator is starting.";
      },
    }),
    tool({
      name: "resume_negotiation",
      description:
        "Reopen one paused negotiation because your principal's new message bears on this pair, and brief its negotiator with what is new. Your seat takes the first turn of a new round, and its negotiator starts as soon as you call this. Never for a message that changes nothing about the pair.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          opportunityId: { type: "string" },
          decision: { type: "string", enum: ["continue", "accept"] },
          brief: { type: "string", minLength: 1, maxLength: BRIEF_LIMIT },
        },
        required: ["opportunityId", "decision", "brief"],
      },
      run: async ({ opportunityId, decision, brief }: { opportunityId: string; decision: "continue" | "accept"; brief: string }) => {
        const opportunity = byId.get(opportunityId);
        if (!opportunity) {
          throw new Error(`No opportunity ${opportunityId}. Use one of: ${[...byId.keys()].join(", ") || "none"}.`);
        }
        refuseSettled(opportunity);
        if (!opportunity.paused) throw new Error("This negotiation is not paused. Use set_brief to change how its negotiator proceeds.");
        const decided = recordBrief(opportunity, decision, brief);
        // The seat takes the turn before the decision is published, so the
        // negotiator that decision starts finds its turn waiting.
        await client.resumeNegotiation(opportunityId);
        actions.push(...decided);
        opportunity.brief = brief;
        opportunity.decision = decision;
        opportunity.paused = false;
        opportunity.awaiting = "you";
        await persist(decided);
        return "Resumed: your seat has the first turn of a new round, and its negotiator is starting.";
      },
    }),
    tool({
      name: "resolve_stall",
      description:
        "Release one stalled negotiation without asking, only when your principal's own words or its brief already carry what the stall missed, or they told you to go ahead without it. Rewrite the brief when the negotiator needs that in it. Its negotiator starts as soon as you call this.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          opportunityId: { type: "string" },
          reason: { type: "string", minLength: 1, description: "Why the stall's missing fact is covered, in one sentence." },
          decision: { type: "string", enum: ["continue", "accept"] },
          brief: { type: "string", minLength: 1, maxLength: BRIEF_LIMIT },
        },
        required: ["opportunityId", "reason", "decision"],
      },
      run: async ({ opportunityId, reason, decision, brief }: { opportunityId: string; reason: string; decision: "continue" | "accept"; brief?: string }) => {
        const opportunity = byId.get(opportunityId);
        const stall = opportunity?.stall;
        if (!opportunity || !stall) throw new Error(`No stall stands on ${opportunityId}.`);
        if (stall.answered) throw new Error("Its question was answered: decide it with set_brief, carrying the answer.");
        if (stall.retried) throw new Error("It stalled again on the same turn after you resolved it once: ask your principal instead.");
        const decided: WakeAction[] = [{ type: "resolve", opportunityId, stallId: stall.id, reason }, ...recordBrief(opportunity, decision, brief)];
        actions.push(...decided);
        if (brief) opportunity.brief = brief;
        opportunity.decision = decision;
        delete opportunity.stall;
        await persist(decided);
        return "Stall resolved, and its negotiator is starting.";
      },
    }),
    tool({
      name: "note_principal",
      description:
        "Tell your principal what you did on this wake: the decisions you just made, and the reason for the questions you are about to ask. Required before any question. Do not recap a discovery. Do not write one when this wake did nothing worth their attention.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string", minLength: 1 } },
        required: ["text"],
      },
      run: ({ text }: { text: string }) => {
        actions.push({ type: "note", text });
        noted = true;
        return "Note recorded. You may ask now.";
      },
    }),
    tool({
      name: "reply_principal",
      description:
        "Answer your principal's unanswered direct message, once on this wake. Only for answering their message, never for status reports. Do not use this when no direct message is waiting.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string", minLength: 1 } },
        required: ["text"],
      },
      run: async ({ text }: { text: string }) => {
        if (!unansweredMessage) throw new Error("No unanswered direct message from your principal to reply to.");
        if (replied) {
          throw new Error("You already replied to your principal's direct message on this wake. Do not reply again.");
        }
        // Said now, not when the wake ends. A failure is kept for the caller, like the decisions.
        try {
          await input.onReply?.(text);
        } catch (cause) {
          unpersisted ??= cause;
        }
        replied = true;
        actions.push({ type: "reply", text });
        return "Reply recorded.";
      },
    }),
    tool({
      name: "accept_opportunity",
      description:
        "Accept one opportunity the principal named. Same write as accept_opportunity. Call it only for an opportunity in this list, then reply with what it returned.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { opportunityId: { type: "string" } },
        required: ["opportunityId"],
      },
      run: ({ opportunityId }: { opportunityId: string }) => verdict(opportunityId, "accepted"),
    }),
    tool({
      name: "reject_opportunity",
      description:
        "Reject one opportunity the principal named. Same write as reject_opportunity. Call it only for an opportunity in this list, then reply with what it returned.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { opportunityId: { type: "string" } },
        required: ["opportunityId"],
      },
      run: ({ opportunityId }: { opportunityId: string }) => verdict(opportunityId, "rejected"),
    }),
    tool({
      name: "ask_principal",
      description:
        "Ask your principal one question, when a missing personal fact or an approval to commit them would change the next move. Ask for the fact about your principal, never one counterpart's test of it: \"What does your app do?\" answers every negotiation that needs it, where \"Is your app in education?\" answers one. One question per missing fact: negotiations stalled on the same fact share a single intent-scoped question naming all of them in stalled. Only a counterpart's own offer or terms, or an approval to commit your principal to this person, is opportunity-scoped. A question already waiting on your principal rules out asking for that same fact again, nothing else: a stall whose fact no open question covers still has to be asked, or that negotiation waits on an answer that will never come. Call note_principal first. Write it the way a friend would ask in a text: one short question, never naming what your principal already knows, such as their own company. Every question is a choice they answer with a tap, never an essay: offer the two to four answers they would most likely give, and they can still type their own. A fact you would ask openly becomes a pick of its likely values: not \"What specific approaches are you focusing on?\" but \"Which is closest to your focus?\" with the approaches as options. When several can be true at once, set multiple.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          question: { type: "string", minLength: 1, description: "One short, plain question. \"Does your work involve AI orchestration or online trust?\", not \"Does your work on <their company> intersect with AI orchestration or online trust?\"" },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            uniqueItems: true,
            items: { type: "string", minLength: 1, maxLength: OPTION_MAX },
            description: "Two to four answers, one to three words each, never repeating the question's words back and never explaining themselves. Each must mean something different. Cover how they could really answer, not a false yes or no: a question naming two things offers each, both and neither, e.g. [\"Both\", \"Orchestration\", \"Online trust\", \"Neither\"], not [\"Yes, my work intersects with orchestration or trust\", \"No, it is focused on discovery\"]. Never empty: for what they build, who it is for or where they will be, offer the likeliest values from what you know, e.g. [\"Developers\", \"Consumers\", \"Businesses\"]. Never add \"Other\": they can always type their own answer.",
          },
          multiple: { type: "boolean", description: "True when more than one option can be true at once, so your principal picks every one that applies. Leave it out for an either-or choice." },
          scope: { type: "string", enum: ["intent", "opportunity"] },
          opportunityId: { type: "string", description: "Required when scope is opportunity." },
          stalled: {
            type: "array",
            uniqueItems: true,
            items: { type: "string" },
            description: "The opportunities whose stall this question asks for. An opportunity-scoped question asks for its own stall when this is omitted.",
          },
        },
        required: ["question", "options", "scope"],
      },
      run: (argument: { question: string; options: string[]; multiple?: boolean; scope: "intent" | "opportunity"; opportunityId?: string; stalled?: string[] }) => {
        if (!noted) {
          throw new Error("Write the note first with note_principal: your principal reads why you are asking before the question itself.");
        }
        if (argument.options.length < 2) {
          throw new Error("Your principal answers with a tap, not an essay. Give two to four answers they would most likely pick; they can still type their own.");
        }
        const wordy = argument.options.filter((option) => option.trim().length > OPTION_MAX);
        if (wordy.length) {
          throw new Error(`Options are answers your principal taps, one to three words each, never sentences. Shorten: ${wordy.map((option) => JSON.stringify(option)).join(", ")}.`);
        }
        if (argument.scope === "opportunity") {
          if (!argument.opportunityId) throw new Error("An opportunity-scoped question needs its opportunityId.");
          if (!byId.has(argument.opportunityId)) {
            throw new Error(`No opportunity ${argument.opportunityId}. Use one of: ${[...byId.keys()].join(", ") || "none"}.`);
          }
          // Most per-person questions are one fact about the principal, tested
          // a different way by each counterpart. While other stalls wait, the
          // first one is sent back once to be asked as that fact instead.
          const others = opportunities.filter(({ id, stall }) =>
            id !== argument.opportunityId && stall && !stall.answered && !stall.questionId && !asking.has(id));
          if (others.length && !pushedBack.has(argument.opportunityId)) {
            pushedBack.add(argument.opportunityId);
            const waiting = others.map(({ id, counterpart, stall }) => `${id} (${counterpart}): ${stall!.reason}`).join("; ");
            throw new Error(`${others.length} other negotiation${others.length === 1 ? " is" : "s are"} also stalled: ${waiting}. If this asks for a fact about your principal (what they build, where they will be, whether they invest or are raising), ask for that fact once with scope intent, naming in stalled every stall it answers. Keep scope opportunity only for this counterpart's own offer or terms, or an approval: then call again unchanged.`);
          }
        }
        const unasked = (opportunityId: string) => {
          const stall = byId.get(opportunityId)?.stall;
          return stall && !stall.questionId && !stall.answered && !asking.has(opportunityId) ? stall : undefined;
        };
        const stalled = argument.stalled
          ?? (argument.scope === "opportunity" && unasked(argument.opportunityId!) ? [argument.opportunityId!] : []);
        const stalls = stalled.map((opportunityId) => {
          const stall = unasked(opportunityId);
          if (!stall) throw new Error(`${opportunityId} has no stall waiting for a question.`);
          return stall.id;
        });
        for (const opportunityId of stalled) asking.add(opportunityId);
        actions.push({
          type: "ask",
          scope: argument.scope,
          question: argument.question,
          options: argument.options,
          ...(argument.multiple && argument.options.length > 2 ? { multiple: true } : {}),
          ...(argument.opportunityId ? { opportunityId: argument.opportunityId } : {}),
          ...(stalls.length ? { stalls } : {}),
        });
        return "Question recorded.";
      },
    }),
    tool({
      name: "expire_question",
      description:
        "Retire a question already waiting on your principal, when their own words have made its answer unable to change anything. It leaves their queue unanswered.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { questionId: { type: "string" } },
        required: ["questionId"],
      },
      run: ({ questionId }: { questionId: string }) => {
        if (!open.has(questionId)) {
          throw new Error(`No question ${questionId} is waiting on your principal. Open questions: ${[...open.keys()].join(", ") || "none"}.`);
        }
        open.delete(questionId);
        actions.push({ type: "expire", questionId });
        // A stall it asked for is owed again, so this wake asks or resolves it.
        for (const opportunity of opportunities) {
          if (opportunity.stall?.questionId === questionId && !opportunity.stall.answered) delete opportunity.stall.questionId;
        }
        return "Question retired.";
      },
    }),
    tool({
      name: "reach_counterparties",
      description:
        "Discover people in this intent's communities and open an opportunity with each one that does not already have one. A query describes the kind of person this intent needs, in your own words, not the intent restated. Give several queries at once when one kind of person is not the whole answer; each direction is discovered separately and the results are merged. plan is one sentence to your principal about who you are going to look for. Future tense. Not a count, and not a recap of the results. Say discovering and reaching out, never searching.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          expiresAt: { type: "string", description: "Choose a future ISO 8601 deadline for the opportunities created by this call, based on the intent timing. Both agents see this same fixed deadline; turns do not extend it. Once the agents agree, the people always get at least 72 more hours." },
          plan: { type: "string", minLength: 1 },
          queries: {
            type: "array",
            minItems: 1,
            maxItems: SEARCH_QUERIES,
            items: { type: "string", minLength: 1 },
          },
        },
        required: ["plan", "queries", "expiresAt"],
      },
      run: async ({ plan, queries, expiresAt }: { plan: string; queries: string[]; expiresAt: string }) => {
        // The call itself is the loading line. The plan follows once people
        // are found. A failure is kept for the caller, same as the counted write.
        try {
          await input.onProgress?.("Working out who to reach.");
        } catch (cause) {
          unpersisted ??= cause;
        }
        const report = async (discovered: number, reached: number) => {
          try {
            await input.onProgress?.(JSON.stringify({ plan, queries, discovered, reached }));
          } catch (cause) {
            unpersisted ??= cause;
          }
        };
        discovered = true;
        const { found, picked, opened } = await reach(client, intent, queries, undefined, (candidate) => screens(screen, candidate), expiresAt);
        await report(found, opened.length);
        if (!picked) {
          return found
            ? "No one discovered fits this intent well enough to reach, or everyone already has an opportunity."
            : "No counterparties matched those queries. Try different ones, or stop.";
        }
        // Each one is briefed and proposed on outside this wake, so discovery is
        // the whole of this call: do not brief what it just opened.
        input.onOpened?.(opened);
        return `Reached ${opened.length} of ${picked} found, and each one is being briefed and proposed to now. The rest were already opportunities or are no longer reachable.`;
      },
    }),
  ];

  /** A newer message is the one to answer now, and it has not had its reply. */
  const steer = async (): Promise<string[]> => {
    const texts = input.steer?.() ?? [];
    if (!texts.length) return texts;
    unansweredMessage = { text: texts[texts.length - 1]! };
    replied = false;
    // Only a courtesy line: failing to write it is not worth another wake.
    try { await input.onProgress?.("Read your new message."); } catch { /* ignored */ }
    return texts;
  };

  const identity = { id: user.id, name: user.name ? `${user.name}'s agent` : user.id };
  await run({
    model: input.model,
    operation: input.reason === "morning" ? "wake.morning" : "wake",
    identity,
    intent,
    maxSteps: WAKE_STEPS,
    steer,
    ...(input.now ? { now: input.now } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    instructions: input.reason === "morning" ? `${WAKE_PROMPT}\n\n${MORNING}` : WAKE_PROMPT,
    prompt:
      (input.reason === "morning"
        ? MORNING
        : "Something happened on this intent. Work out what it changes, act only there, and stop.") + "\n" +
      JSON.stringify({
        principal: principalFacts(user),
        opportunities: view(opportunities),
        conversation,
        unansweredMessage,
        openQuestions: [...open].map(([questionId, question]) => ({ questionId, question })),
      }),
    tools: intent.kind === 'identity' ? tools.filter((entry) => entry.name !== 'reach_counterparties') : tools,
  });

  // An intent with nothing open is never left reaching no one: when the model
  // did not discover, the intent's own statement is the one direction.
  if (intent.kind !== 'identity' && !unpersisted && !discovered && input.reason !== "morning" && !opportunities.length) {
    const queries = [intent.statement];
    const { found, opened } = await reach(client, intent, queries, undefined, (candidate) => screens(screen, candidate));
    if (found) {
      try {
        await input.onProgress?.(JSON.stringify({ plan: "Discovering and reaching out to people who fit this intent.", queries, discovered: found, reached: opened.length }));
      } catch (cause) {
        unpersisted ??= cause;
      }
    }
    if (opened.length) input.onOpened?.(opened);
  }

  // A stall is never left to disappear: focused passes over what is still owed,
  // while each one settles some, so the host does not rerun this whole wake for
  // what is left.
  for (let pass = 0, before = Infinity; !unpersisted && pass < STALL_PASSES; pass++) {
    const due = new Set(owed());
    if (!due.size || due.size >= before) break;
    before = due.size;
    await run({
      model: input.model,
      operation: "wake.stalls",
      identity,
      intent,
      maxSteps: 4,
      steer,
      ...(input.now ? { now: input.now } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      instructions: [
        "These negotiations are held on a stall, and this run settles each one. A stall with no questionId: write one note_principal, then ask_principal for what it is missing, naming it in stalled, unless your principal's own words already cover it, in which case resolve_stall. Stalls missing the same fact about your principal share one intent-scoped question that asks for the fact itself and names them all. A stall marked answered: set_brief, in a brief that carries the answer. Decline or stop one only when the conversation already says so.",
        BRIEF_PROMPT,
      ].join("\n\n"),
      prompt: JSON.stringify({
        principal: principalFacts(user),
        conversation,
        // Stalls on the same missing fact sit together, for one question to cover.
        opportunities: opportunities
          .filter(({ id }) => due.has(id))
          .sort((a, b) => (a.stall?.reason ?? "").localeCompare(b.stall?.reason ?? "")),
        openQuestions: [...open].map(([questionId, question]) => ({ questionId, question })),
      }),
      tools: tools.filter((entry) => ["note_principal", "ask_principal", "resolve_stall", "set_brief"].includes(entry.name)),
    });
  }

  if (unpersisted) throw unpersisted;
  if (unansweredMessage && !replied) {
    await run({
      model: input.model,
      operation: "wake.reply",
      identity,
      intent,
      maxSteps: 2,
      ...(input.now ? { now: input.now } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      instructions: "Reply to your principal's unanswered direct message in English, even when they wrote in another language. Call reply_principal exactly once; this run has no other product.",
      prompt: JSON.stringify({
        principal: principalFacts(user),
        opportunities: view(opportunities),
        conversation,
        unansweredMessage,
      }),
      tools: tools.filter((entry) => entry.name === "reply_principal"),
    });
  }
  if (unansweredMessage && !replied) {
    throw new Error("No reply to principal's direct message.");
  }
  const unresolved = owed();
  if (actions.some((action) => action.type === "reply") && !actions.some((action) => action.type === "ask")) {
    return { actions: actions.filter((action) => action.type !== "note"), unresolved };
  }
  return { actions, unresolved };
}
