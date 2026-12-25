import { negotiationScope } from '@indexnetwork/client';
import type { ConversationMessage, Index, MatchReference, Negotiation, NegotiationDetail, PrincipalMessage } from "@indexnetwork/client";

import { briefIfMissing, screens } from "./brief.ts";
import { uuidFromKey } from "./ids.ts";
import type { Decide } from "./decide.ts";
import type { Model } from "./model.ts";
import { negotiate } from "./negotiate.ts";
import { report } from "./report.ts";
import { summarize } from "./summary.ts";
import type { ConversationEntry, Decision, Intent, NegotiateInput, NegotiateResult, NegotiateRun, NegotiationAction, Opportunity, StandingStall, WakeAction, WakeResult } from "./types.ts";
import { reach, unansweredPrincipalMessage, wake } from "./wake.ts";

/**
 * Runs before the built-in negotiator on one turn. `next` is that negotiator.
 * Return its result, or a turn or stall of your own. The host submits the turn.
 * `held` takes no turn and writes nothing: the turn stays this seat's, for a
 * later run (the budget gate defers an accept it cannot pay for yet).
 */
export type NegotiateHook = (
  input: NegotiateInput,
  next: () => Promise<NegotiateResult>,
) => Promise<NegotiateResult | { held: string }>;

/** @returns Whether Index refused a turn because the owner's agent budget cannot pay for it. */
function budgetRefused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 402 || (error instanceof Error && error.message.includes("budget_exhausted"));
}

/** @returns Whether Index refused a turn because its owner is away: the seat waits for them. */
function ownerAway(error: unknown): boolean {
  return error instanceof Error && error.message.includes("owner_dormant");
}

/** What every run needs beyond Index: a model, a clock, a way to be cancelled, and somewhere to report. */
export interface Runtime {
  model: Model;
  /** When set, it decides who discovery reaches. Without it, everyone is reached. */
  decide?: Decide;
  now?: () => Date;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Open this negotiation now, as soon as its brief and decision are published. */
  onNegotiate?: (opportunityId: string) => void;
  /** Messages the principal wrote while a wake ran, read before its next step. */
  steer?: () => string[];
  /** When set, decides the turn instead of the built-in negotiator, unless it calls `next`. */
  negotiate?: NegotiateHook;
  /** Names this run for Index, so the same run repeated after a restart takes each turn at most once. */
  turnKey?: string;
}

const TO_ASK = "\n\nTo ask: ";
const WITHDRAWN = "Withdrawn: ";
/** An opening turn still running after this is no longer held. The rest of the initiation can finish. */
const OPENING_MS = 60_000;
const DECISIONS: readonly string[] = ["continue", "accept", "decline", "stop"];

/**
 * What each standing decision lets a negotiator do, intersected with whatever
 * the seat may do at all. A decision stands until a wake writes another, so
 * `continue` is left unnarrowed: it means keep working this opportunity, not
 * never settle it, and the protocol already limits accept to a standing
 * proposal. `accept` keeps propose, because settling needs one to accept:
 * when the counterpart's last turn was a counter, carrying out an accept
 * means putting that offer on the table first.
 */
const PERMITTED: Record<Exclude<Decision, "stop">, NegotiationAction[]> = {
  continue: ["propose", "counter", "accept", "decline"],
  accept: ["accept", "propose"],
  decline: ["decline"],
};

function textOf(message: ConversationMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .map((part) => (part as { kind?: string; text?: string }))
    .filter((part) => part.kind === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/**
 * Read the agent DM as a run's conversation.
 *
 * Briefs, decisions and stalls live here as agent messages marked by `record`
 * and tagged with their opportunity: that is the whole store, and the principal
 * can read it too.
 *
 * @param messages - The agent DM slice for one intent, oldest first.
 * @returns The conversation as a run takes it.
 */
export function readConversation(messages: ConversationMessage[]): ConversationEntry[] {
  return messages.filter((message) => !principalOf(message)?.summary).map((message): ConversationEntry => {
    const principal = (message as { metadata?: { principalMessage?: Partial<PrincipalMessage> } }).metadata?.principalMessage;
    const opportunity = principal?.matches?.[0]?.opportunityId;
    const counterpart = principal?.matches?.[0]?.counterparty.name ?? undefined;
    const text = textOf(message);
    const stalls = principal?.stalls?.length ? { stalls: principal.stalls } : {};

    if (principal?.reply) return { kind: "reply", text };
    const record = principal?.record;
    if (record) {
      const tags = { ...(opportunity ? { opportunity } : {}), ...(counterpart ? { counterpart } : {}) };
      if (record === "progress") return { kind: record, text };
      if (record === "stall") {
        return { kind: record, id: message.id, text, ...(principal?.stall ? { turnCount: principal.stall.turnCount } : {}), ...tags };
      }
      return { kind: record, text, ...(record === "resolution" ? stalls : {}), ...tags };
    }

    const kind = principal?.kind ?? (message.role === "user" ? "user" : "message");
    return {
      kind,
      text,
      ...(principal?.scope ? { scope: principal.scope === "match" ? "opportunity" as const : "intent" as const } : {}),
      ...(principal?.questionId ? { questionId: principal.questionId } : {}),
      ...(principal?.options ? { options: principal.options } : {}),
      ...(principal?.multiple ? { multiple: true } : {}),
      ...stalls,
      ...(opportunity ? { opportunity } : {}),
      ...(counterpart ? { counterpart } : {}),
    };
  });
}

/**
 * @param negotiation - One negotiation record as this seat sees it.
 * @param userId - The owner, to tell the two seats apart.
 * @returns The opportunity row a wake and a negotiator read.
 */
export function toOpportunity(negotiation: NegotiationDetail, userId: string): Opportunity {
  const { maxTurns, remainingTurns } = negotiation.protocol;
  const yours = negotiation.awaitingUserId === userId;
  return {
    id: negotiation.opportunityId,
    expiresAt: negotiation.expiresAt,
    counterpart: negotiation.counterparty.name ?? negotiation.counterparty.userId,
    status: negotiation.outcome ?? "negotiating",
    // Nobody moves between rounds: a decline or a full round ended the last one.
    awaiting: yours ? "you" : negotiation.awaitingUserId ? "them" : "nobody",
    ...(!negotiation.outcome && !negotiation.awaitingUserId ? { paused: true } : {}),
    turnCount: negotiation.turnCount,
    turns: negotiation.turns.map((turn) => ({
      turnIndex: turn.turnIndex,
      actor: turn.seatUserId === userId ? "you" : "counterpart",
      action: turn.action,
      message: turn.message,
      createdAt: turn.createdAt,
    })),
    maxTurns,
    remainingTurns,
    actions: negotiation.protocol.availableActions,
    ...(negotiation.counterparty.intentId ? { intent: { statement: negotiation.counterparty.statement } } : {}),
    bio: negotiation.counterparty.bio,
    location: negotiation.counterparty.location,
    ...(negotiation.introducer ? { introducer: { name: negotiation.introducer.name, context: negotiation.introducer.context } } : {}),
  };
}

/** What one opportunity carries into a run from the conversation. */
export interface Carried {
  brief?: string;
  decision?: Decision;
  stall?: StandingStall;
  answered?: boolean;
}

/**
 * What each opportunity carries into this run: its latest brief and decision,
 * the stall it still owes, and whether the principal answered a question
 * about it since that decision.
 *
 * A stall is an obligation, not a note: a decision does not erase it, and
 * neither does the principal saying something unrelated. Only these do:
 * the answer to the question linked to it, followed by the decision that
 * carries that answer; a resolution naming it; a decline or stop. A turn or
 * a settlement discharges it too, but that is the negotiation's record, not
 * the conversation's — see {@link standing}. A stall written without its turn
 * count predates obligations and is not one.
 *
 * @param conversation - The intent's conversation, oldest first.
 * @returns The standing brief, decision, stall and answer per opportunity.
 */
export function latestBriefs(conversation: ConversationEntry[]): Map<string, Carried> {
  const perOpportunity = new Map<string, Carried>();
  /** The stall ids each question asked about. */
  const asked = new Map<string, string[]>();
  /** The turn count of each opportunity's last stall a wake resolved without asking. */
  const resolvedAt = new Map<string, number>();
  const of = (opportunityId: string): Carried => {
    const current = perOpportunity.get(opportunityId) ?? {};
    perOpportunity.set(opportunityId, current);
    return current;
  };
  const linked = (stallIds: string[] | undefined) =>
    [...perOpportunity].filter(([, carried]) => carried.stall && stallIds?.includes(carried.stall.id));

  for (const entry of conversation) {
    switch (entry.kind) {
      case "brief":
        if (entry.opportunity) of(entry.opportunity).brief = entry.text;
        break;
      case "stall": {
        if (!entry.opportunity || !entry.id || entry.turnCount === undefined) break;
        const current = of(entry.opportunity);
        // Two runs stalling on the same turn are one obligation, already linked.
        if (current.stall && !current.stall.answered && current.stall.turnCount === entry.turnCount) break;
        const [reason = entry.text, suggestedAsk] = entry.text.split(TO_ASK);
        current.stall = {
          id: entry.id,
          reason,
          ...(suggestedAsk ? { suggestedAsk } : {}),
          turnCount: entry.turnCount,
          ...(resolvedAt.get(entry.opportunity) === entry.turnCount ? { retried: true } : {}),
        };
        break;
      }
      case "question":
        if (!entry.questionId || !entry.stalls) break;
        asked.set(entry.questionId, entry.stalls);
        for (const [, carried] of linked(entry.stalls)) carried.stall!.questionId ??= entry.questionId;
        break;
      // A withdrawn question leaves its stall owed and unasked.
      case "expire":
        for (const [, carried] of linked(asked.get(entry.questionId ?? ""))) {
          if (carried.stall!.questionId === entry.questionId && !carried.stall!.answered) delete carried.stall!.questionId;
        }
        break;
      // An answer speaks to the stalls its question asked about and to the
      // opportunity it names, nothing else. A direct message speaks to none.
      case "answer": {
        const stalled = linked(asked.get(entry.questionId ?? ""));
        for (const [, carried] of stalled) {
          carried.stall!.answered = true;
          carried.answered = true;
        }
        if (entry.opportunity && perOpportunity.has(entry.opportunity)) of(entry.opportunity).answered = true;
        break;
      }
      case "resolution":
        for (const [opportunityId, carried] of linked(entry.stalls)) {
          resolvedAt.set(opportunityId, carried.stall!.turnCount);
          delete carried.stall;
        }
        break;
      case "decision": {
        if (!entry.opportunity || !DECISIONS.includes(entry.text)) break;
        const current = of(entry.opportunity);
        current.decision = entry.text as Decision;
        // Continue and accept still need the fact; an answered stall, a
        // decline and a stop do not.
        if (current.stall && (current.stall.answered || current.decision === "decline" || current.decision === "stop")) {
          delete current.stall;
        }
        delete current.answered;
        break;
      }
      default:
        break;
    }
  }
  return perOpportunity;
}

/**
 * @param carried - What the conversation carries for one opportunity.
 * @param negotiation - Its record, which a turn or a settlement has moved past a stall.
 * @returns The same state without a stall the negotiation already discharged.
 */
export function standing(carried: Carried | undefined, negotiation: Negotiation): Carried {
  const { stall, ...rest } = carried ?? {};
  if (!stall || negotiation.settledAt || negotiation.turnCount > stall.turnCount) return rest;
  return { ...rest, stall };
}

/**
 * Every question this intent has ever asked, by id, so a retirement can name
 * the question it withdrew. Whether one is still open is the wake's judgement,
 * not the host's.
 *
 * @param conversation - The intent's conversation, oldest first.
 * @returns Each question's text by id.
 */
function questionsAsked(conversation: ConversationEntry[]): Map<string, string> {
  const asked = new Map<string, string>();
  for (const entry of conversation) {
    if (entry.kind === "question" && entry.questionId) asked.set(entry.questionId, entry.text);
  }
  return asked;
}

function entry(kind: PrincipalMessage["kind"], text: string, matches: MatchReference[] = []): PrincipalMessage {
  return { id: crypto.randomUUID(), createdAt: new Date().toISOString(), kind, matches, text };
}

/** @param action - One thing a run decided. @returns That decision as one readable line. */
function describe(action: WakeAction): string {
  switch (action.type) {
    case "brief": return `brief ${action.opportunityId}: ${action.brief}`;
    case "decision": return `decision ${action.opportunityId}: ${action.decision}`;
    case "ask": return `ask (${action.scope}${action.opportunityId ? ` ${action.opportunityId}` : ""}): ${action.question} [${action.options.join(" | ")}]${action.stalls ? ` for ${action.stalls.join(", ")}` : ""}`;
    case "resolve": return `resolve ${action.opportunityId} ${action.stallId}: ${action.reason}`;
    case "note": return `note: ${action.text}`;
    case "reply": return `reply: ${action.text}`;
    case "progress": return `progress: ${action.text}`;
    case "expire": return `expire ${action.questionId}`;
  }
}

/** Everything the host needs to turn actions into agent DM entries. */
interface PublishContext {
  /** The counterpart to tag each opportunity-scoped entry with. */
  counterparts: Map<string, MatchReference>;
  /** Questions by id, so a retirement reads as the question it withdrew. */
  questions?: Map<string, string>;
  log?: (line: string) => void;
}

/**
 * Turn a run's actions into agent DM entries.
 *
 * This is the only encoding of briefs, questions, notes and the rest. The
 * native host and any other surface that writes the owner's inbox both call
 * it, so a question stored from elsewhere is the question Index already shows.
 *
 * @param actions - What the run produced.
 * @param context - Counterpart tags and the questions a retirement can name.
 * @returns Entries ready for the agent DM, in the order given.
 */
export function encodeActions(actions: WakeAction[], context: Omit<PublishContext, "log">): PrincipalMessage[] {
  const { counterparts, questions } = context;
  const entries: PrincipalMessage[] = [];
  for (const action of actions) {
    const match = "opportunityId" in action && action.opportunityId ? counterparts.get(action.opportunityId) : undefined;
    switch (action.type) {
      case "brief":
        entries.push({ ...entry("message", action.brief, match ? [match] : []), record: "brief" });
        break;
      case "decision":
        entries.push({ ...entry("message", action.decision, match ? [match] : []), record: "decision" });
        break;
      case "note":
        entries.push(entry("message", action.text));
        break;
      case "reply":
        entries.push({ ...entry("message", action.text), reply: true });
        break;
      case "progress":
        entries.push({ ...entry("message", action.text), record: "progress" });
        break;
      case "resolve":
        entries.push({ ...entry("message", action.reason, match ? [match] : []), record: "resolution", stalls: [action.stallId] });
        break;
      case "ask": {
        const question = entry("question", action.question, match ? [match] : []);
        entries.push({
          ...question,
          questionId: question.id,
          scope: action.scope === "opportunity" ? "match" : "intent",
          options: action.options,
          ...(action.multiple ? { multiple: true } : {}),
          ...(action.stalls ? { stalls: action.stalls } : {}),
        });
        break;
      }
      // Not an answer: the owner never replied, so the entry says the agent
      // withdrew it. Index drops the question from their queue on this kind.
      case "expire":
        entries.push({
          ...entry("expire", `${WITHDRAWN}${questions?.get(action.questionId) ?? "a question that no longer matters."}`),
          questionId: action.questionId,
        });
        break;
    }
  }
  return entries;
}

/**
 * Write what a run decided onto the owner's agent DM.
 *
 * @param client - Index for this owner.
 * @param intentId - The intent these entries belong to.
 * @param actions - What the run produced.
 * @param context - Counterpart tags, open questions, and where to report.
 */
export async function publishActions(
  client: Index,
  intentId: string,
  actions: WakeAction[],
  context: PublishContext,
): Promise<void> {
  const { log = () => {} } = context;
  for (const action of actions) log(`  ${describe(action)}`);
  const entries = encodeActions(actions, context);
  if (entries.length) await client.sendPrincipal(intentId, entries);
}

/** @param details - Every negotiation on this intent. @returns The match tag per opportunity. */
function counterpartsOf(details: Negotiation[]): Map<string, MatchReference> {
  return new Map(details.map((detail) => [
    detail.opportunityId,
    { opportunityId: detail.opportunityId, counterparty: { id: detail.counterparty.userId, name: detail.counterparty.name } },
  ]));
}

/**
 * One wake over one intent: read Index, think, publish what the wake produced.
 *
 * @param client - Index for this owner.
 * @param intent - The intent to wake over.
 * @param runtime - Model, clock, cancellation, and where to open negotiations.
 * @returns The wake's actions.
 */
export async function runWake(client: Index, intent: Intent, runtime: Runtime & { reason?: "morning" }): Promise<WakeResult> {
  const { model, decide, now, signal, log = () => {}, onNegotiate, reason, steer } = runtime;
  const [user, negotiations, inbox] = await Promise.all([
    client.me(),
    client.listIntentNegotiations(intent.id),
    client.principalInbox(intent.id),
  ]);
  const principalConversation = readConversation(inbox.messages);
  // A morning has nothing to decide on a settled one, unless the principal's
  // message names it, so accept and reject still reach it then.
  const read = reason === "morning" && !unansweredPrincipalMessage(principalConversation)
    ? negotiations.filter((negotiation) => !negotiation.settledAt)
    : negotiations;
  const details = await Promise.all(
    read.map((negotiation) => client.getNegotiation(negotiation.opportunityId)),
  );

  const carried = latestBriefs(principalConversation);
  const opportunities = details.map((detail) => ({ ...toOpportunity(detail, user.id), ...standing(carried.get(detail.opportunityId), detail) }));
  const context: PublishContext = {
    counterparts: counterpartsOf(details),
    questions: questionsAsked(principalConversation),
    log,
  };

  log(`  read ${opportunities.length} opportunities, ${principalConversation.length} conversation entries`);
  for (const opportunity of opportunities) {
    log(`    ${opportunity.id} ${opportunity.counterpart}: ${opportunity.status}, awaiting ${opportunity.awaiting}, ${opportunity.turnCount} turns${opportunity.brief ? ", briefed" : ""}${opportunity.decision ? `, ${opportunity.decision}` : ""}`);
  }

  log("  thinking");
  // The first wake's opening line. A later wake that already wrote it does not
  // write the line again. Any other progress is not this line.
  if (!principalConversation.some((entry) => entry.kind === "progress" && (entry.text === "Warming up" || entry.text === "Warming up."))) {
    try {
      await publishActions(client, intent.id, [{ type: "progress", text: "Warming up." }], context);
    } catch (cause) {
      log(`  progress failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  const result = await wake({
    user,
    intent,
    principalConversation,
    opportunities,
    model,
    ...(decide ? { decide } : {}),
    client,
    now,
    signal,
    // One opportunity's brief and decision, published and opened on their own,
    // so its negotiator runs while the wake is still thinking.
    onBrief: async (decided) => {
      await publishActions(client, intent.id, decided, context);
      for (const action of decided) {
        if (action.type === "decision" && action.decision !== "stop") onNegotiate?.(action.opportunityId);
      }
    },
    // A newly opened opportunity is this seat's turn at turn zero with no
    // brief, so nothing else will ever move it. Each one starts here and is
    // briefed by its own run rather than by this wake, whose step budget a
    // batch of them would exhaust.
    onOpened: (opportunityIds) => {
      log(`  opened ${opportunityIds.length}`);
      for (const opportunityId of opportunityIds) onNegotiate?.(opportunityId);
    },
    onProgress: (text) => publishActions(client, intent.id, [{ type: "progress", text }], context),
    onReply: (text) => publishActions(client, intent.id, [{ type: "reply", text }], context),
    ...(steer ? { steer } : {}),
    ...(reason ? { reason } : {}),
  });

  if (!result.actions.length) log("  silent");
  await publishActions(
    client,
    intent.id,
    result.actions.filter((action) => action.type !== "brief" && action.type !== "decision" && action.type !== "resolve" && action.type !== "progress" && action.type !== "reply"),
    context,
  );
  // What the wake did is kept. What it still owes stands on the conversation for
  // the next event or restart: rerunning the whole wake for it costs more than
  // it settles, so only a failed run is retried.
  if (result.unresolved.length) log(`  stalls left owed on ${result.unresolved.join(", ")}`);

  return result;
}

/** @param conversation - The intent's conversation. @returns The queries of its newest discovery, or none. */
function savedQueries(conversation: ConversationEntry[]): string[] {
  for (const entry of [...conversation].reverse()) {
    if (entry.kind !== "progress") continue;
    try {
      const { queries } = JSON.parse(entry.text) as { queries?: unknown };
      if (Array.isArray(queries) && queries.length) return queries.filter((query): query is string => typeof query === "string");
    } catch {
      // A plain progress line, not a discovery.
    }
  }
  return [];
}

/**
 * One intent's morning. People who arrived since the last morning are reached
 * along the intent's saved queries without the model. The model wakes only
 * when the principal is owed something: a direct message waiting, or a stall
 * still owed. An intent with nothing open stays quiet.
 *
 * @param client - Index for this owner.
 * @param intent - The intent.
 * @param runtime - Model, clock, cancellation, where to open negotiations, and the last morning, if any.
 * @returns The wake's actions, or null when the model was not needed.
 */
export async function runMorning(client: Index, intent: Intent, runtime: Runtime & { since?: string }): Promise<WakeResult | null> {
  const { log = () => {}, onNegotiate, since, ...rest } = runtime;
  const [negotiations, inbox] = await Promise.all([
    client.listIntentNegotiations(intent.id),
    client.principalInbox(intent.id),
  ]);
  const conversation = readConversation(inbox.messages);

  const queries = since ? savedQueries(conversation) : [];
  const screen = queries.length
    ? { user: await client.me(), intent, principalConversation: conversation, model: rest.model, ...(rest.decide ? { decide: rest.decide } : {}), ...(rest.now ? { now: rest.now } : {}), ...(rest.signal ? { signal: rest.signal } : {}) }
    : null;
  const { found, opened } = screen
    ? await reach(client, intent, queries, since, (candidate) => screens(screen, candidate))
    : { found: 0, opened: [] };
  if (opened.length) {
    log(`  opened ${opened.length} who arrived since ${since}`);
    const plan = "Reaching out to people who joined since the last morning.";
    await publishActions(client, intent.id, [{ type: "progress", text: JSON.stringify({ plan, queries, discovered: found, reached: opened.length }) }], { counterparts: new Map(), log });
    for (const opportunityId of opened) onNegotiate?.(opportunityId);
  }

  const carried = latestBriefs(conversation);
  const owed = negotiations.some((negotiation) => {
    const { stall } = standing(carried.get(negotiation.opportunityId), negotiation);
    return stall && (!stall.questionId || stall.answered);
  });
  const because = unansweredPrincipalMessage(conversation) ? "message" : owed ? "stall" : "";
  if (!because) {
    log("  nothing to decide");
    return null;
  }
  log(`  waking: ${because}`);
  return runWake(client, intent, { ...rest, log, ...(onNegotiate ? { onNegotiate } : {}), reason: "morning" });
}

/**
 * @param message - One agent DM row.
 * @returns The principal entry stored on it, when this row is one.
 */
function principalOf(message: ConversationMessage): { summary?: boolean; kind?: string; questionId?: string; matches?: { opportunityId?: string }[] } | undefined {
  const metadata = message.metadata as { principalMessage?: { summary?: boolean; kind?: string; questionId?: string; matches?: { opportunityId?: string }[] } } | undefined;
  return metadata?.principalMessage;
}

/**
 * @param messages - The intent's agent DM, oldest first.
 * @returns When the last negotiation summary was written, or null when there has not been one.
 */
function lastSummaryAt(messages: ConversationMessage[]): Date | null {
  let latest: Date | null = null;
  for (const message of messages) {
    if (!principalOf(message)?.summary) continue;
    const at = new Date(message.createdAt);
    if (!latest || at > latest) latest = at;
  }
  return latest;
}

/**
 * @param messages - The intent's agent DM.
 * @returns Opportunities with a stall still in the transcript.
 */
function stalledOpportunities(messages: ConversationMessage[]): Set<string> {
  const stalled = new Set<string>();
  for (const entry of readConversation(messages)) {
    if (entry.kind === "stall" && entry.opportunity) stalled.add(entry.opportunity);
  }
  return stalled;
}

/**
 * @param negotiation - One negotiation on this intent.
 * @param userId - The seat owner.
 * @returns Whether this seat opened it: the first turn is theirs, or nobody has spoken and it is their turn.
 */
function initiatedBy(negotiation: NegotiationDetail, userId: string): boolean {
  const first = negotiation.turns[0];
  if (first) return first.seatUserId === userId;
  return negotiation.turnCount === 0 && negotiation.awaitingUserId === userId;
}

/**
 * @param negotiation - One negotiation this seat opened.
 * @param userId - The seat owner.
 * @param stalled - Opportunities already waiting on the principal.
 * @param now - Clock for the opening timeout.
 * @returns Whether its opening turn is still running, so this initiation is not finished.
 */
function stillOpening(negotiation: Negotiation, userId: string, stalled: Set<string>, now: Date): boolean {
  if (negotiation.settledAt || negotiation.turnCount > 0 || negotiation.awaitingUserId !== userId) return false;
  if (stalled.has(negotiation.opportunityId)) return false;
  return now.getTime() - new Date(negotiation.createdAt).getTime() < OPENING_MS;
}

/**
 * One initiation, read from the negotiations this seat opened since the last summary.
 *
 * While any of them is still on its opening turn, nothing is sent. When none are,
 * the summary of that set is written and the caller wakes once, so the decision
 * sees the whole initiation.
 *
 * @param client - Index for this owner.
 * @param intent - The intent.
 * @param runtime - Model, clock, and cancellation.
 * @returns `pending` while an opening turn is still running, `idle` when there is nothing to close, `done` when the summary note was sent.
 */
export async function closeInitiation(client: Index, intent: Intent, runtime: Runtime): Promise<"pending" | "idle" | "done"> {
  const { model, now: clock, signal, log = () => {} } = runtime;
  const now = clock?.() ?? new Date();
  const [user, inbox, rows] = await Promise.all([
    client.me(),
    client.principalInbox(intent.id),
    client.listIntentNegotiations(intent.id),
  ]);
  const since = lastSummaryAt(inbox.messages);
  const stalled = stalledOpportunities(inbox.messages);
  const batch = rows.filter((negotiation) =>
    negotiationScope(negotiation.intentId, negotiation.opportunityId) === intent.id && (!since || new Date(negotiation.createdAt) > since));
  if (batch.some((negotiation) => stillOpening(negotiation, user.id, stalled, now))) return "pending";

  const details = (await Promise.all(
    batch.map((negotiation) => client.getNegotiation(negotiation.opportunityId).catch(() => null)),
  )).filter((detail): detail is NegotiationDetail => detail !== null && initiatedBy(detail, user.id));
  if (!details.length) return "idle";

  const opportunities = details
    .map((detail) => toOpportunity(detail, user.id))
    .filter((opportunity) => (opportunity.turns?.length ?? 0) > 0);
  if (!opportunities.length) return "idle";

  log(`  summarizing ${opportunities.length} negotiations`);
  const text = await summarize({ user, intent, opportunities, model, now: clock, signal });
  if (!text) {
    log("  no summary");
    return "idle";
  }
  const note: PrincipalMessage = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    kind: "message",
    matches: [],
    text,
    summary: true,
  };
  await client.sendPrincipal(intent.id, [note]);
  log(`  note: ${text}`);
  return "done";
}

/**
 * One negotiator run over one opportunity, submitted when it produced a turn.
 *
 * An opportunity with no standing brief and decision gets them here first:
 * that is a one-opportunity run, not a wake, so a counterpart opening or
 * moving a negotiation never pulls the whole intent into a think pass.
 *
 * @param client - Index for this owner.
 * @param opportunityId - The negotiation to work.
 * @param intent - The intent it belongs to.
 * A stall still standing holds the negotiator here, whatever woke it: its
 * fact is still missing, so running it would only stall again.
 *
 * @param client - Index for this owner.
 * @param opportunityId - The negotiation to work.
 * @param intent - The intent it belongs to.
 * @param runtime - Model, clock, and cancellation.
 * @returns The submitted turn, the stall it wrote, or why this run took none.
 */
export async function runNegotiate(
  client: Index,
  opportunityId: string,
  intent: Intent,
  runtime: Runtime,
): Promise<NegotiateRun> {
  const { model, now, signal, log = () => {} } = runtime;
  const [user, detail, inbox, owned] = await Promise.all([
    client.me(),
    client.getNegotiation(opportunityId),
    client.principalInbox(intent.id),
    client.listIntents(),
  ]);
  if (negotiationScope(detail.intentId, detail.opportunityId) !== intent.id) return { stall: { reason: `Opportunity ${opportunityId} belongs to another intent.` } };
  if (detail.awaitingUserId !== user.id) return { stall: { reason: "It is not this seat's turn." } };

  const principalConversation = readConversation(inbox.messages);
  const carried = standing(latestBriefs(principalConversation).get(opportunityId), detail);
  if (carried.stall) {
    return { held: carried.stall.answered ? "Its stall was answered and waits for a new decision." : "Its stall is still waiting on the principal." };
  }
  const opportunity: Opportunity = { ...toOpportunity(detail, user.id), ...carried };
  const context: PublishContext = { counterparts: counterpartsOf([detail]), log };

  if (!opportunity.brief || !opportunity.decision) {
    log(`  briefing ${opportunityId} with ${opportunity.counterpart}`);
    // Always continue: the screen cannot tell an incoming opportunity worth
    // answering from one that is not, so the negotiator's own turn decides.
    const decided = await briefIfMissing({ user, intent, principalConversation, opportunity, model, now, signal }, "continue");
    if (!decided.length) return { stall: { reason: "This opportunity could not be briefed." } };
    await publishActions(client, intent.id, decided, context);
    for (const action of decided) {
      if (action.type === "brief") opportunity.brief = action.brief;
      if (action.type === "decision") opportunity.decision = action.decision;
    }
  }

  const { brief, decision } = opportunity;
  if (!brief) return { stall: { reason: "No brief for this opportunity yet." } };
  if (!decision || decision === "stop") return { stall: { reason: "This negotiation was stopped." } };

  opportunity.actions = (opportunity.actions ?? []).filter((action) => PERMITTED[decision].includes(action));
  if (!opportunity.actions.length) {
    return { stall: { reason: `Nothing this seat may do now carries out the standing decision to ${decision}.` } };
  }

  log(`  negotiating ${opportunityId} with ${opportunity.counterpart} at turn ${detail.turnCount}`);
  const privateContext = owned
    .filter((row) => row.isPrivate && row.id !== intent.id && row.status === "active")
    .map((row) => row.statement);
  const input: NegotiateInput = { user, intent, brief, opportunity, privateContext, model, now, signal };
  const result = runtime.negotiate ? await runtime.negotiate(input, () => negotiate(input)) : await negotiate(input);
  if ("held" in result) return result;
  if ("turn" in result) {
    try {
      // Keyed by the run and the turn it answers, so a run repeated after a restart takes this turn at most once.
      const clientTurnId = runtime.turnKey ? uuidFromKey(`${runtime.turnKey}:${detail.turnCount}`) : undefined;
      await client.submitTurn(opportunityId, { ...result.turn, ...(clientTurnId ? { clientTurnId } : {}) });
    } catch (error) {
      // The cap is Index's to enforce; an accept it refused waits for the budget like a deferred one.
      if (budgetRefused(error)) return { held: "Index refused the accept: the monthly budget cannot cover it." };
      if (ownerAway(error)) return { held: "Index is holding this seat until its owner is back." };
      throw error;
    }
    return result;
  }

  // The stall is this run's whole product, so it goes on the conversation: a
  // wake can then ask the principal for what the brief was missing.
  const text = result.stall.suggestedAsk
    ? `${result.stall.reason}${TO_ASK}${result.stall.suggestedAsk}`
    : result.stall.reason;
  await client.sendPrincipal(intent.id, [{
    ...entry("message", text, [context.counterparts.get(opportunityId)!]),
    record: "stall",
    stall: { turnCount: detail.turnCount },
  }]);
  return result;
}

/**
 * Tell whoever introduced this pair how it went, once its talks settled. Only
 * a seat with a person behind it reports: a contact who has not joined Index
 * has nobody to speak for, and the introducer is never their own reporter.
 *
 * @param client - Index for this owner.
 * @param opportunityId - The settled negotiation.
 * @param intent - The intent it belongs to.
 * @param runtime - Model, clock, and cancellation.
 * @returns The note sent, or why none was.
 * @throws When Index refuses the note.
 */
export async function runReport(
  client: Index,
  opportunityId: string,
  intent: Intent,
  runtime: Runtime,
): Promise<{ note: string } | { skipped: string }> {
  const { model, now, signal, log = () => {} } = runtime;
  const [user, detail] = await Promise.all([client.me(), client.getNegotiation(opportunityId)]);
  if (!detail.introducer) return { skipped: "Nobody introduced this pair." };
  if (!detail.outcome) return { skipped: "Its talks have not settled." };
  if (detail.introducer.userId === user.id) return { skipped: "The owner introduced it." };
  if (user.emailVerified === false) return { skipped: "The owner has not joined Index." };

  log(`  reporting ${opportunityId} with ${detail.counterparty.name ?? detail.counterparty.userId} to ${detail.introducer.name ?? detail.introducer.userId}`);
  const note = await report({ user, intent, opportunity: toOpportunity(detail, user.id), model, now, signal });
  if (!note) return { skipped: "The report run wrote no note." };
  await client.reportOpportunity(opportunityId, { note });
  return { note };
}

/**
 * What one intent still owes, read from Index alone, so a restarted host or a
 * failed wake loses nothing: a wake when a stall has no question yet or its
 * answer has not been decided on, and every negotiation whose turn is this
 * seat's with nothing holding it. A turn is fenced by its expected count, so
 * running one that another run already took cannot take it twice.
 *
 * @param client - Index for this owner.
 * @param intent - The intent.
 * @returns Whether to wake, and the negotiations to run.
 */
export async function owedWork(client: Index, intent: Intent): Promise<{ wake: boolean; negotiate: string[] }> {
  const [user, negotiations, inbox] = await Promise.all([
    client.me(),
    client.listIntentNegotiations(intent.id),
    client.principalInbox(intent.id),
  ]);
  const carried = latestBriefs(readConversation(inbox.messages));
  let wake = false;
  const negotiate: string[] = [];
  for (const negotiation of negotiations) {
    if (negotiation.settledAt) continue;
    const { stall, decision } = standing(carried.get(negotiation.opportunityId), negotiation);
    if (stall) {
      if (!stall.questionId || stall.answered) wake = true;
    } else if (negotiation.awaitingUserId === user.id && decision !== "stop") {
      negotiate.push(negotiation.opportunityId);
    }
  }
  return { wake, negotiate };
}

/**
 * Withdraw the questions the principal left unanswered too long, and
 * release the stalls they held. Too long is either an age, or the exact
 * questions the caller names: Index times a question from when the person
 * was shown it, which only the caller knows. Withdrawing alone would leave
 * each stall owed and asked again, so each one is resolved and its brief says
 * the fact is not coming: the negotiator decides on what it has.
 *
 * @param client - Index for this owner.
 * @param intent - The intent.
 * @param overdue - How long a question may wait on the principal, or the questions already overdue.
 * @param now - The clock.
 * @returns The opportunities released.
 */
export async function expireUnanswered(client: Index, intent: Intent, overdue: number | ReadonlySet<string>, now = new Date()): Promise<string[]> {
  const [negotiations, inbox] = await Promise.all([
    client.listIntentNegotiations(intent.id),
    client.principalInbox(intent.id),
  ]);
  const conversation = readConversation(inbox.messages);
  const closed = new Set(conversation.flatMap((entry) =>
    (entry.kind === "answer" || entry.kind === "expire") && entry.questionId ? [entry.questionId] : []));
  const due = new Set(inbox.messages.flatMap((message) => {
    const { kind, questionId } = principalOf(message) ?? {};
    const old = typeof overdue === "number"
      ? now.getTime() - new Date(message.createdAt).getTime() > overdue
      : !!questionId && overdue.has(questionId);
    return kind === "question" && questionId && !closed.has(questionId) && old ? [questionId] : [];
  }));
  if (!due.size) return [];

  const questions = questionsAsked(conversation);
  const carried = latestBriefs(conversation);
  const actions: WakeAction[] = [...due].map((questionId) => ({ type: "expire", questionId }));
  const released: string[] = [];
  for (const negotiation of negotiations) {
    const { stall, brief } = standing(carried.get(negotiation.opportunityId), negotiation);
    if (!stall?.questionId || stall.answered || !due.has(stall.questionId)) continue;
    const reason = `Your principal did not answer: ${questions.get(stall.questionId)} Do not wait on it; decide with what you know.`;
    actions.push(
      { type: "resolve", opportunityId: negotiation.opportunityId, stallId: stall.id, reason },
      { type: "brief", opportunityId: negotiation.opportunityId, brief: brief ? `${brief}\n\n${reason}` : reason },
    );
    released.push(negotiation.opportunityId);
  }
  await publishActions(client, intent.id, actions, { counterparts: counterpartsOf(negotiations), questions });
  return released;
}
