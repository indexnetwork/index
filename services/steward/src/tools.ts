import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { sql } from './db';
import { IndexApiError, type ChatMessage, type IndexClient, type JoinRequest } from './index-client';
import { recall, remember } from './memory';
import type { Registration } from './registrations';

/**
 * One owner chat turn: who the steward is, its client, the handler's abort
 * signal, and the owner message that triggered the turn. Every tool that acts
 * checks that message itself; the model choosing to call a tool is never enough.
 */
export interface TurnContext {
  reg: Registration;
  client: IndexClient;
  signal: AbortSignal;
  /** The owner's (or admin's) message this turn answers; its sender is a current owner or admin. */
  trigger: ChatMessage;
  /** The recent chat, oldest first, ending with {@link trigger}. */
  chat: ChatMessage[];
  /** The network's title. */
  networkTitle: string;
  /** Members and requesters by user id, loaded once per turn. */
  people: Map<string, Person>;
  /** Set once a tool posted into the chat itself (the removal question); the turn's reply is then not posted. */
  posted: boolean;
}

/** What a removal question asks for. */
export type RemoveAction = 'remove' | 'remove_and_block';

/** The owner chat's open removal question (`steward.pending_questions`, one per network). */
export interface PendingQuestion {
  memberId: string;
  action: RemoveAction;
  askedMessageId: string;
}

/** An unanswered question lapses after this long. */
const QUESTION_TTL_MS = 24 * 60 * 60_000;

/** Stop before any write once the handler's signal has aborted. */
function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

/** The plain text of a chat message. */
export function textOf(message: ChatMessage): string {
  return message.parts
    .filter((part) => part.kind === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n')
    .trim();
}

/** True for a message the steward posted itself. */
export function fromSteward(message: ChatMessage, reg: Registration): boolean {
  return message.role === 'agent' || message.senderId === reg.agentId;
}

/** True when the person is a current owner or admin (per the steward members route). */
export function isOwnerOrAdmin(people: Map<string, Person>, userId: string): boolean {
  const role = people.get(userId)?.role;
  return role === 'owner' || role === 'admin';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when `text` holds `word` as a whole word, case-insensitive. */
function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(word)}($|[^\\p{L}\\p{N}])`, 'iu').test(text);
}

/** Lower case, whitespace collapsed. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function firstName(person: Person): string {
  return normalize(person.name).split(' ')[0] ?? '';
}

/** Who a message names, among members and requesters. */
export interface Named {
  /** Everyone the message names: by full name, or by a first name only one person here has. */
  matches: Person[];
  /** A first name the message uses that several people here share, as written in their name; null when none. */
  ambiguous: string | null;
}

/**
 * Who an owner's message names. A full name counts (case-insensitive,
 * whitespace collapsed, as whole words). A first name alone counts only when
 * exactly one member or requester has it; a first name several share, with
 * none of them named in full, is reported as ambiguous.
 */
export function resolveNamed(text: string, people: Map<string, Person>): Named {
  const said = normalize(text);
  const everyone = [...people.values()].filter((person) => normalize(person.name));
  const matches = new Map<string, Person>();
  for (const person of everyone) if (hasWord(said, normalize(person.name))) matches.set(person.userId, person);

  const byFirst = new Map<string, Person[]>();
  for (const person of everyone) {
    const first = firstName(person);
    if (first.length >= 2) byFirst.set(first, [...(byFirst.get(first) ?? []), person]);
  }
  let ambiguous: string | null = null;
  for (const [first, holders] of byFirst) {
    if (!hasWord(said, first)) continue;
    if (holders.length === 1) matches.set(holders[0]!.userId, holders[0]!);
    else if (!holders.some((holder) => matches.has(holder.userId))) ambiguous ??= holders[0]!.name.trim().split(/\s+/)[0] ?? first;
  }
  return { matches: [...matches.values()], ambiguous };
}

/** True when two people carry the same full name. */
function sameName(a: Person, b: Person): boolean {
  return normalize(a.name) === normalize(b.name);
}

/** People here, other than `person`, with the same full name. */
function namesakes(person: Person, people: Map<string, Person>): Person[] {
  return [...people.values()].filter((other) => other.userId !== person.userId && sameName(other, person));
}

/**
 * Whether an owner's message names exactly this person.
 * - `named`: it names them, and nobody else (namesakes with the same full name aside: the words can't tell them apart).
 * - `ambiguous`: it names them or a shared first name along with someone else; act on nobody.
 * - `other`: it names someone, but not them.
 * - `none`: it names nobody.
 */
function naming(said: string, person: Person, people: Map<string, Person>): { kind: 'named' | 'ambiguous' | 'other' | 'none'; name: string } {
  const { matches, ambiguous } = resolveNamed(said, people);
  if (ambiguous) return { kind: 'ambiguous', name: ambiguous };
  if (matches.length === 0) return { kind: 'none', name: person.name };
  if (!matches.some((match) => match.userId === person.userId)) return { kind: 'other', name: matches[0]!.name };
  if (matches.some((match) => match.userId !== person.userId && !sameName(match, person))) return { kind: 'ambiguous', name: person.name };
  return { kind: 'named', name: person.name };
}

const whichOne = (name: string) => `Which one? There's more than one ${name} here.`;

/** An owner asking to remove someone. */
const REMOVE_ASK = /\b(remove|kick|block)|\btake\b.{0,40}\bout\b/i;
/** An owner asking to keep someone out for good. */
const BLOCK_ASK = /\bblock/i;
/** An owner asking to undo a decision. */
const UNDO_ASK = /\bundo\b|\breverse\b|\b(take|put)\b.{0,40}\bback\b/i;

/** The person the steward's newest decision line (door or recheck) before the trigger is about. */
function lastDecisionTarget(ctx: TurnContext): string | null {
  for (let i = ctx.chat.length - 1; i >= 0; i -= 1) {
    const message = ctx.chat[i]!;
    if (fromSteward(message, ctx.reg) && message.metadata?.kind === 'decision' && typeof message.metadata.userId === 'string') {
      return message.metadata.userId;
    }
  }
  return null;
}

/** Explicit yeses to a removal question. Anything else is not a yes. */
const YES = new Set(['yes', 'yep', 'yeah', 'do it', 'remove them', 'confirm']);
/** Explicit noes; a message starting with one of these words also counts. */
const NO = new Set(['no', 'nope', 'nah', 'cancel', 'keep them', 'leave them', 'never mind', 'dont', 'do not']);

/**
 * Read an owner's answer to a removal question, without a model: `yes` only
 * for a short explicit yes, `no` for an explicit no, otherwise null.
 */
export function classifyAnswer(text: string): 'yes' | 'no' | null {
  const flat = text.toLowerCase().replace(/[’']/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (YES.has(flat)) return 'yes';
  if (NO.has(flat)) return 'no';
  const first = flat.split(' ')[0] ?? '';
  if (first === 'no' || first === 'nope' || first === 'nah' || flat.startsWith('dont ') || flat.startsWith('do not ')) return 'no';
  return null;
}

/** The network's open removal question, or null; a lapsed one is dropped. */
export async function getPendingQuestion(networkId: string): Promise<PendingQuestion | null> {
  const [row] = await sql<{ member_id: string; action: string; asked_message_id: string; created_at: Date | string }[]>`
    SELECT member_id, action, asked_message_id, created_at FROM steward.pending_questions WHERE network_id = ${networkId}
  `;
  if (!row) return null;
  if (Date.now() - new Date(row.created_at).getTime() > QUESTION_TTL_MS) {
    await sql`DELETE FROM steward.pending_questions WHERE network_id = ${networkId} AND asked_message_id = ${row.asked_message_id}`;
    return null;
  }
  return { memberId: row.member_id, action: row.action === 'remove_and_block' ? 'remove_and_block' : 'remove', askedMessageId: row.asked_message_id };
}

async function setPendingQuestion(networkId: string, question: PendingQuestion): Promise<void> {
  await sql`
    INSERT INTO steward.pending_questions (network_id, member_id, action, asked_message_id)
    VALUES (${networkId}, ${question.memberId}, ${question.action}, ${question.askedMessageId})
    ON CONFLICT (network_id) DO UPDATE SET member_id = EXCLUDED.member_id, action = EXCLUDED.action,
      asked_message_id = EXCLUDED.asked_message_id, created_at = now()
  `;
}

/** Clear the question asked in this message (a newer one is left alone). */
export async function clearPendingQuestion(networkId: string, askedMessageId: string): Promise<void> {
  await sql`DELETE FROM steward.pending_questions WHERE network_id = ${networkId} AND asked_message_id = ${askedMessageId}`;
}

/** Where someone stands in the network, in owner words: never "blocked". */
type Standing = 'member' | 'waiting' | 'waitlisted' | 'kept out';

function standingOf(status: JoinRequest['status']): Standing {
  if (status === 'blocked') return 'kept out';
  if (status === 'waitlisted') return 'waitlisted';
  if (status === 'admitted') return 'member';
  return 'waiting';
}

export interface Person {
  userId: string;
  name: string;
  standing: Standing;
  /** Set for members. */
  role?: 'owner' | 'admin' | 'member';
  /** Day a member joined, `YYYY-MM-DD`. */
  joinedOn?: string;
}

/** Members and everyone with an open or refused join request, by id; and the network's title. */
export async function loadPeople(client: IndexClient, signal: AbortSignal): Promise<{ networkTitle: string; people: Map<string, Person> }> {
  const [{ networkTitle, members }, open, keptOut] = await Promise.all([
    client.members(signal),
    client.joinRequests(undefined, signal),
    client.joinRequests('blocked', signal),
  ]);
  const people = new Map<string, Person>();
  for (const request of [...keptOut, ...open]) people.set(request.userId, { userId: request.userId, name: request.name, standing: standingOf(request.status) });
  for (const member of members) people.set(member.userId, { userId: member.userId, name: member.name, standing: 'member', role: member.role, joinedOn: member.joinedAt.slice(0, 10) });
  return { networkTitle, people };
}

/** Notes say what the steward decided; owners never read the word "block". */
function ownerWords(note: string): string {
  return note.replace(/quietly blocked/gi, 'kept out').replace(/\bblock(ed)?\b/gi, 'kept out');
}

/** A join request as the owner chat shows it: no account flags. */
function requestView(request: JoinRequest) {
  return {
    userId: request.userId,
    name: request.name,
    standing: standingOf(request.status),
    reason: request.reason ? ownerWords(request.reason) : null,
    askedOn: request.createdAt.slice(0, 10),
    intents: request.intents,
  };
}

/** Copy when a removal is refused: the owner has to ask again. */
const ASK_AGAIN = 'I only remove someone on a plain yes right after my question. Ask me again if you still want this.';

/**
 * Remove the member an owner said yes about. Every check is on the chat, not
 * on the model's word. Removes only when all of these hold:
 * - the network's open question names this member;
 * - the turn's trigger is the FIRST owner or admin message after the question;
 * - between the question and the trigger the steward posted nothing but
 *   `kind: 'decision'` log lines;
 * - the trigger's sender is a current owner or admin;
 * - the trigger is an explicit yes ({@link classifyAnswer}).
 * Otherwise the question is cleared and the owner must ask again. Safe to
 * repeat: someone already gone counts as removed.
 */
export async function confirmRemoval(ctx: TurnContext, memberId: string): Promise<{ ok: boolean; message: string }> {
  const { reg, client, signal, trigger } = ctx;
  const pending = await getPendingQuestion(reg.networkId);
  if (!pending || pending.memberId !== memberId) {
    return { ok: false, message: 'There is no open question about removing them. Ask me again if you want them removed.' };
  }
  const refuse = async (message: string) => {
    stopIfAborted(signal);
    await clearPendingQuestion(reg.networkId, pending.askedMessageId);
    return { ok: false, message };
  };

  const after = await client.chatMessages(pending.askedMessageId, signal);
  // The API ignores an unknown cursor and returns the chat from the start: then the question is gone.
  if (after.some((message) => message.id === pending.askedMessageId)) return refuse(ASK_AGAIN);
  let answer: ChatMessage | undefined;
  for (const message of after) {
    if (fromSteward(message, reg)) {
      if (message.metadata?.kind === 'decision') continue;
      return refuse(ASK_AGAIN); // the steward said something else in between: no longer a direct answer
    }
    answer = message;
    break;
  }
  if (!answer || answer.id !== trigger.id) return refuse(ASK_AGAIN);
  if (!isOwnerOrAdmin(ctx.people, answer.senderId)) return refuse(ASK_AGAIN);
  const verdict = classifyAnswer(textOf(answer));
  if (verdict === 'no') return refuse('Okay, they stay.');
  if (verdict !== 'yes') return refuse(ASK_AGAIN);

  const block = pending.action === 'remove_and_block';
  // Roles can change while the turn runs: the yes still has to come from a current owner or admin.
  const { members } = await client.members(signal);
  const sender = members.find((member) => member.userId === answer.senderId);
  if (sender?.role !== 'owner' && sender?.role !== 'admin') return refuse(ASK_AGAIN);
  stopIfAborted(signal);
  try {
    await client.removeMember(memberId, { block, reason: 'Removed at the owner’s request' }, signal);
  } catch (error: unknown) {
    if (!(error instanceof IndexApiError)) throw error;
    if (error.status === 403) return refuse('Owners and admins can’t be removed from here.');
    if (error.status !== 404) throw error; // 404: already gone, which is what was asked
  }
  stopIfAborted(signal);
  await clearPendingQuestion(reg.networkId, pending.askedMessageId);
  await remember(reg.networkId, memberId, `Owner removed them${block ? ' and kept them out' : ''}.`, {
    facts: { ownerDecision: { decision: block ? 'block' : 'remove', why: 'owner asked', source: trigger.id } },
    signal,
  });
  return { ok: true, message: 'Removed.' };
}

/** The steward chat agent's tools for one turn; every call carries the turn's signal. */
export function stewardTools(ctx: TurnContext) {
  const { reg, client, signal, trigger, people } = ctx;
  const said = textOf(trigger);

  const findPeople = createTool({
    id: 'findPeople',
    description: 'Find people by name among members and people who asked to join. Use it to get the userId for a name the owner mentions.',
    inputSchema: z.object({ name: z.string().min(1).describe('The name, or part of it') }),
    execute: async ({ name }) => {
      const words = name.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = [...people.values()]
        .filter((person) => words.every((word) => person.name.toLowerCase().includes(word)))
        .slice(0, 10)
        .map(({ userId, name: personName, standing }) => ({ userId, name: personName, standing }));
      return { matches };
    },
  });

  const listJoinRequests = createTool({
    id: 'listJoinRequests',
    description: 'Join requests: waiting and waitlisted by default, or one standing.',
    inputSchema: z.object({ standing: z.enum(['waiting', 'waitlisted', 'kept out']).optional() }),
    execute: async ({ standing }) => {
      const status = standing === 'waiting' ? 'pending' : standing === 'kept out' ? 'blocked' : standing;
      return { requests: (await client.joinRequests(status, signal)).map(requestView) };
    },
  });

  const waitlist = createTool({
    id: 'waitlist',
    description: 'Everyone on the waitlist.',
    inputSchema: z.object({}),
    execute: async () => ({ requests: (await client.waitlist(signal)).map(requestView) }),
  });

  const undoDecision = createTool({
    id: 'undoDecision',
    description: 'Take back the steward\'s own admit, or a keep-out: the person goes back to the waitlist. "Nothing to undo." is a normal answer.',
    inputSchema: z.object({ userId: z.string().min(1) }),
    execute: async ({ userId }) => {
      // Only on the owner's own ask in this message, about this person or the newest decision line.
      // Named in this message, or (no name at all) the newest decision line's person.
      if (!UNDO_ASK.test(said)) return { ok: false, message: 'Tell me who to undo.' };
      const person = people.get(userId);
      const named = person ? naming(said, person, people) : { kind: resolveNamed(said, people).matches.length ? 'other' : 'none', name: '' };
      if (named.kind === 'ambiguous') return { ok: false, message: whichOne(named.name) };
      if (named.kind === 'other') return { ok: false, message: 'Tell me who to undo.' };
      if (named.kind === 'none' && userId !== lastDecisionTarget(ctx)) return { ok: false, message: 'Tell me who to undo.' };
      if (named.kind === 'named' && person && namesakes(person, people).length > 0 && userId !== lastDecisionTarget(ctx)) {
        return { ok: false, message: whichOne(person.name) };
      }
      stopIfAborted(signal);
      try {
        await client.undo(userId, signal);
      } catch (error: unknown) {
        if (error instanceof IndexApiError && error.status === 409) return { ok: false, message: 'Nothing to undo.' };
        throw error;
      }
      stopIfAborted(signal);
      await remember(reg.networkId, userId, 'Owner undid the steward\'s decision: back on the waitlist.', {
        facts: { ownerDecision: { decision: 'waitlist', why: 'undo', source: trigger.id } },
        signal,
      });
      return { ok: true, message: 'Back on the waitlist.' };
    },
  });

  const recallNotes = createTool({
    id: 'recallNotes',
    description: 'Search the steward\'s own notes: how and why someone got in or waits, and owner decisions. Pass userId to search one person.',
    inputSchema: z.object({ query: z.string().min(1), userId: z.string().optional() }),
    execute: async ({ query, userId }) => ({ notes: (await recall(reg.networkId, query, userId, signal)).map(ownerWords) }),
  });

  const askToRemove = createTool({
    id: 'askToRemove',
    description: 'Only when the owner\'s message asks to remove this member by name: posts the one confirmation question into the chat. Say nothing else afterwards.',
    inputSchema: z.object({ userId: z.string().min(1) }),
    execute: async ({ userId }) => {
      if (ctx.posted) return { ok: true, message: 'The question is already posted.' };
      const person = people.get(userId);
      if (!person || person.standing !== 'member') return { ok: false, message: 'They are not a member here.' };
      if (person.role === 'owner' || person.role === 'admin') return { ok: false, message: 'Owners and admins can’t be removed from here.' };
      // The owner's own words decide: a removal verb and this person's name, in this message.
      if (!REMOVE_ASK.test(said)) return { ok: false, message: 'I only ask about removing someone when you ask me to remove them by name.' };
      const named = naming(said, person, people);
      if (named.kind === 'ambiguous') return { ok: false, message: whichOne(named.name) };
      if (named.kind !== 'named') return { ok: false, message: 'I only ask about removing someone when you ask me to remove them by name.' };
      const pending = await getPendingQuestion(reg.networkId);
      if (pending && pending.memberId !== userId) {
        stopIfAborted(signal);
        await clearPendingQuestion(reg.networkId, pending.askedMessageId);
        return { ok: false, message: 'An earlier removal question about someone else was still open; I dropped it. Tell me again who to remove.' };
      }
      const action: RemoveAction = BLOCK_ASK.test(said) ? 'remove_and_block' : 'remove';
      // Two people with one name: the join day tells the owner which one is meant. Same name and same day: nothing can.
      const twins = namesakes(person, people);
      if (twins.some((twin) => twin.standing === 'member' && (!twin.joinedOn || twin.joinedOn === person.joinedOn))) {
        return { ok: false, message: whichOne(person.name) };
      }
      const who = twins.length > 0 && person.joinedOn ? `${person.name} (joined ${person.joinedOn})` : person.name;
      const text = action === 'remove_and_block'
        ? `Remove ${who} from ${ctx.networkTitle} and keep them out? They won't be told why.`
        : `Remove ${who} from ${ctx.networkTitle}? They won't be told why.`;
      stopIfAborted(signal);
      const { messageId } = await client.postChat(text, { kind: 'question', action, userId, replyTo: trigger.id }, signal);
      ctx.posted = true;
      stopIfAborted(signal);
      await setPendingQuestion(reg.networkId, { memberId: userId, action, askedMessageId: messageId });
      return { ok: true, message: 'Asked. Wait for the owner\'s answer.' };
    },
  });

  const removeMember = createTool({
    id: 'removeMember',
    description: 'Remove a member, only when the owner\'s message is a plain yes directly answering your removal question about them. Refused otherwise.',
    inputSchema: z.object({ userId: z.string().min(1) }),
    execute: async ({ userId }) => confirmRemoval(ctx, userId),
  });

  const recordOwnerDecision = createTool({
    id: 'recordOwnerDecision',
    description: 'Write down what an owner decided about a person, with a short why (for example keep: known founder).',
    inputSchema: z.object({
      userId: z.string().min(1),
      decision: z.enum(['keep', 'admit', 'waitlist', 'block', 'unblock']).describe('block: the owner wants them kept out'),
      why: z.string().max(200).optional(),
    }),
    execute: async ({ userId, decision, why }) => {
      // Only from the owner's own message, which names exactly this person.
      // Keeping someone out also needs the word "block" in it.
      const person = people.get(userId);
      if (!person) return { ok: false, message: 'Not recorded: tell me who, by name, in your message.' };
      const named = naming(said, person, people);
      if (named.kind === 'ambiguous' || (named.kind === 'named' && namesakes(person, people).length > 0)) {
        return { ok: false, message: whichOne(named.name) };
      }
      if (named.kind !== 'named' || (decision === 'block' && !BLOCK_ASK.test(said))) {
        return { ok: false, message: 'Not recorded: tell me who, by name, in your message.' };
      }
      stopIfAborted(signal);
      await remember(reg.networkId, userId, `Owner decision: ${decision}${why ? ` (${why})` : ''}.`, {
        facts: { ownerDecision: { decision, ...(why && { why }), source: trigger.id } },
        signal,
      });
      return { ok: true };
    },
  });

  return { findPeople, listJoinRequests, waitlist, undoDecision, recallNotes, askToRemove, removeMember, recordOwnerDecision };
}
