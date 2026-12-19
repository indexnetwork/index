import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { sql } from './db';
import { IndexApiError, type ChatMessage, type IndexClient, type JoinRequest } from './index-client';
import { recall, remember } from './memory';
import type { Registration } from './registrations';

/** One owner chat turn: who the steward is, its client, and the handler's abort signal. */
export interface TurnContext {
  reg: Registration;
  client: IndexClient;
  signal: AbortSignal;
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
  const [row] = await sql<{ member_id: string; action: string; asked_message_id: string; created_at: Date }[]>`
    SELECT member_id, action, asked_message_id, created_at FROM steward.pending_questions WHERE network_id = ${networkId}
  `;
  if (!row) return null;
  if (Date.now() - row.created_at.getTime() > QUESTION_TTL_MS) {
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
  for (const member of members) people.set(member.userId, { userId: member.userId, name: member.name, standing: 'member' });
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

/**
 * Remove the member an owner said yes about. Refuses unless the network's
 * open question names this member and the newest owner message after the
 * question is an explicit yes ({@link classifyAnswer}); the model's word is
 * never enough. A no clears the question. Safe to repeat: someone already
 * gone counts as removed.
 */
export async function confirmRemoval(ctx: TurnContext, memberId: string): Promise<{ ok: boolean; message: string }> {
  const { reg, client, signal } = ctx;
  const pending = await getPendingQuestion(reg.networkId);
  if (!pending || pending.memberId !== memberId) {
    return { ok: false, message: 'There is no open question about removing this person. Ask first with askToRemove.' };
  }
  const after = await client.chatMessages(pending.askedMessageId, signal);
  // The API ignores an unknown cursor and returns the chat from the start: then the question is gone.
  if (after.some((message) => message.id === pending.askedMessageId)) {
    stopIfAborted(signal);
    await clearPendingQuestion(reg.networkId, pending.askedMessageId);
    return { ok: false, message: 'That question is gone. Ask again if the owner still wants this.' };
  }
  const answer = [...after].reverse().find((message) => !fromSteward(message, reg));
  const verdict = answer ? classifyAnswer(textOf(answer)) : null;
  if (verdict === 'no') {
    stopIfAborted(signal);
    await clearPendingQuestion(reg.networkId, pending.askedMessageId);
    return { ok: false, message: 'The owner said no. They stay.' };
  }
  if (verdict !== 'yes') return { ok: false, message: 'The owner has not said yes to the question yet. Removing needs a plain yes.' };

  const block = pending.action === 'remove_and_block';
  stopIfAborted(signal);
  try {
    await client.removeMember(memberId, { block, reason: 'Removed at the owner’s request' }, signal);
  } catch (error: unknown) {
    if (!(error instanceof IndexApiError)) throw error;
    if (error.status === 403) {
      stopIfAborted(signal);
      await clearPendingQuestion(reg.networkId, pending.askedMessageId);
      return { ok: false, message: 'Owners and admins can’t be removed from here.' };
    }
    if (error.status !== 404) throw error; // 404: already gone, which is what was asked
  }
  stopIfAborted(signal);
  await clearPendingQuestion(reg.networkId, pending.askedMessageId);
  await remember(reg.networkId, memberId, `Owner removed them${block ? ' and kept them out' : ''}.`, {
    facts: { ownerDecision: { decision: block ? 'block' : 'remove', why: 'owner asked' } },
    signal,
  });
  return { ok: true, message: 'Removed.' };
}

/** The steward chat agent's tools for one turn; every call carries the turn's signal. */
export function stewardTools(ctx: TurnContext) {
  const { reg, client, signal } = ctx;
  let directory: Promise<Awaited<ReturnType<typeof loadPeople>>> | undefined;
  const people = () => (directory ??= loadPeople(client, signal));

  const findPeople = createTool({
    id: 'findPeople',
    description: 'Find people by name among members and people who asked to join. Use it to get the userId for a name the owner mentions.',
    inputSchema: z.object({ name: z.string().min(1).describe('The name, or part of it') }),
    execute: async ({ name }) => {
      const words = name.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = [...(await people()).people.values()]
        .filter((person) => words.every((word) => person.name.toLowerCase().includes(word)))
        .slice(0, 10);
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
      stopIfAborted(signal);
      try {
        await client.undo(userId, signal);
      } catch (error: unknown) {
        if (error instanceof IndexApiError && error.status === 409) return { ok: false, message: 'Nothing to undo.' };
        throw error;
      }
      stopIfAborted(signal);
      await remember(reg.networkId, userId, 'Owner undid the steward\'s decision: back on the waitlist.', {
        facts: { ownerDecision: { decision: 'waitlist', why: 'undo' } },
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
    description: 'Only when an owner asked to remove a member: posts the one confirmation question into the chat. Say nothing else afterwards.',
    inputSchema: z.object({
      userId: z.string().min(1),
      keepOut: z.boolean().default(false).describe('True only when the owner also asked to keep them from coming back'),
    }),
    execute: async ({ userId, keepOut }) => {
      if (ctx.posted) return { ok: true, message: 'The question is already posted.' };
      const { networkTitle, people: everyone } = await people();
      const person = everyone.get(userId);
      if (!person || person.standing !== 'member') return { ok: false, message: 'They are not a member here.' };
      const action: RemoveAction = keepOut ? 'remove_and_block' : 'remove';
      const text = keepOut
        ? `Remove ${person.name} from ${networkTitle} and keep them out? They won't be told why.`
        : `Remove ${person.name} from ${networkTitle}? They won't be told why.`;
      stopIfAborted(signal);
      const { messageId } = await client.postChat(text, { kind: 'question', action, userId }, signal);
      ctx.posted = true;
      stopIfAborted(signal);
      await setPendingQuestion(reg.networkId, { memberId: userId, action, askedMessageId: messageId });
      return { ok: true, message: 'Asked. Wait for the owner\'s answer.' };
    },
  });

  const removeMember = createTool({
    id: 'removeMember',
    description: 'Remove a member, only right after the owner said yes to your removal question about them. Refused otherwise.',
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
      stopIfAborted(signal);
      await remember(reg.networkId, userId, `Owner decision: ${decision}${why ? ` (${why})` : ''}.`, {
        facts: { ownerDecision: { decision, ...(why && { why }) } },
        signal,
      });
      return { ok: true };
    },
  });

  return { findPeople, listJoinRequests, waitlist, undoDecision, recallNotes, askToRemove, removeMember, recordOwnerDecision };
}
