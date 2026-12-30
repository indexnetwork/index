import type { Redis } from 'ioredis';

import { getRedisClient } from '../adapters/cache.adapter';
import { kickIntroducer } from './introducer-kicks';
import { log } from './log';

/**
 * One stream per user carries every realtime frame, and nothing on the wire
 * separates the audiences: an agent-bound key resolves to its owner, so the
 * agent reads the same stream the owner's app is already reading and
 * each side ignores the types it does not recognise. `opportunity.new`,
 * `opportunity.status`, `question.pending` and `message` are the human's; the
 * rest are the agent's.
 *
 * The agent types come in two scopes. `negotiation.turn` and
 * `negotiation.settled` point at one negotiation and carry a pointer rather
 * than the turn — the agent reads `GET /opportunities/:id/negotiation` to act.
 * `intent.created` and `intent.lifecycle` are scoped to an intent instead: that
 * an intent now exists, and whether the agent should be working it at all.
 * Creation has its own frame because an agent that only follows lifecycle
 * changes would never learn about an intent made after it started.
 * `negotiation.changed` refreshes both seats after a negotiation is opened,
 * after a turn, or after a related intent's lifecycle change. It does not imply
 * that either seat owes the next turn; `negotiation.turn` remains addressed to
 * the seat that does.
 *
 * `question.pending` is scoped to an intent too, but the other way round: the
 * personal agent stopped and cannot continue until its owner answers, so the
 * frame names the intent whose H2A conversation holds the question.
 * `principal.input` is the owner's answer or message on that same conversation
 * when an external executor is selected.
 *
 * `introduction.status` and `introduction.report` are the introducer's: an
 * introduction they opened, in which they hold no seat, moved or heard back.
 * They carry the phase (and the note) only, never the turns or which side.
 *
 * `owner.returned` is the agent's: its owner was quiet (see dormancy) or had
 * no intro (see profile-hold) and just acted or wrote one, so their intents
 * are worth a pass now. It carries nothing.
 *
 * `message` is the exception to the pointer shape: it is human-addressed and
 * carries its text inline, so a desktop toast needs no follow-up read.
 */
export type UserEventType =
  | 'opportunity.new'
  | 'opportunity.status'
  /** Simulation only (PACING_SIMULATION): a new simulated day, so the personal agent looks again. */
  | 'pace.wake'
  | 'introduction.status'
  | 'introduction.report'
  | 'question.pending'
  | 'principal.input'
  | 'negotiation.turn'
  | 'negotiation.settled'
  | 'negotiation.changed'
  | 'intent.lifecycle'
  | 'intent.created'
  | 'intent.updated'
  | 'agent.configuration'
  | 'agent.status'
  | 'network.join_requested'
  | 'network.member_joined'
  | 'network.member_left'
  | 'network.intent_added'
  | 'network.steward_message'
  | 'user.deleted'
  | 'owner.returned'
  | 'message';

/**
 * The effective state of an intent as agents see it.
 *
 * `archived` is a wire value, not a column: removal sets `archived_at` rather
 * than a status, and an agent only needs to know the intent is gone.
 */
export type IntentLifecycleWireStatus = 'active' | 'paused' | 'archived';

/**
 * Every frame except `message`: a pointer at the record that moved, plus copy
 * composed on the server for a desktop toast. Messages are published by
 * {@link publishConversationMessageEvent} and carry their text inline instead.
 */
export interface UserEvent {
  type: Exclude<UserEventType, 'message'>;
  id: string;
  title: string;
  body: string;
  /**
   * Absolute deep link to the surface that resolves the event, when the frame
   * has one.
   */
  link?: string;
  /**
   * Machine payload. `title`/`body` are for the person; this is what an agent
   * reads to know which record moved.
   */
  data?: Record<string, unknown>;
}

/** Injectable delivery boundary shared by realtime publication and isolated tests. */
export type UserEventPublisher = (
  userId: string,
  event: UserEvent,
) => Promise<void>;

interface ConversationEventParticipant {
  participantId: string;
}

interface ConversationEventMessage {
  conversationId: string;
  id: string;
  senderId: string;
  /** Display name for OS/inbox previews; omitted when unresolved. */
  senderName?: string;
  /**
   * Sender avatar for OS notification attachments: either a full URL (legacy
   * OAuth photos) or an S3 object key served at `{base}/storage/<key>`.
   * Omitted when the sender has none.
   */
  senderAvatar?: string;
  role: 'user' | 'agent';
  parts: unknown;
  /**
   * The persisted row's metadata, carried verbatim. Owner surfaces filter the
   * agent DM by `metadata.intentId` to tell one intent's H2A from another's, so
   * this frame is the live path for that inbox, not just a notification.
   */
  metadata: unknown;
  createdAt: Date;
}

const STREAM_PREFIX = 'events:user:';
const STREAM_FIELD = 'data';
/** Frames older than this are trimmed. An older cursor resumes at what remains. */
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const READ_COUNT = 100;

export function userEventStream(userId: string): string {
  return `${STREAM_PREFIX}${userId}`;
}

/** One entry read from a user's event stream. */
export interface UserEventRecord {
  /** Owner whose stream carried the entry. */
  userId: string;
  /** Redis entry id, which is also the consumer's offset once it is handled. */
  id: string;
  /** The frame JSON exactly as it was published. */
  data: string;
}

/**
 * Reads the frame JSON out of an XREAD/XREADGROUP reply, dropping entries that
 * do not carry one.
 */
function toRecords(reply: unknown): UserEventRecord[] {
  if (!Array.isArray(reply)) return [];

  const records: UserEventRecord[] = [];
  for (const stream of reply) {
    if (!Array.isArray(stream)) continue;
    const [key, entries] = stream as [unknown, unknown];
    if (typeof key !== 'string' || !Array.isArray(entries)) continue;

    for (const entry of entries) {
      if (!Array.isArray(entry)) continue;
      const [id, fields] = entry as [unknown, unknown];
      if (typeof id !== 'string' || !Array.isArray(fields)) continue;
      const at = fields.indexOf(STREAM_FIELD);
      const data = at === -1 ? undefined : fields[at + 1];
      if (typeof data === 'string') {
        records.push({ userId: key.slice(STREAM_PREFIX.length), id, data });
      }
    }
  }
  return records;
}

/**
 * Puts the stream id on a stored frame so SSE and the paged read match.
 * `at` is filled from the id only when an older entry was stored without one.
 *
 * @param id - Redis stream id.
 * @param data - Stored frame JSON.
 * @returns The same JSON with `eventId`, or the original text when it is not an object.
 */
export function presentUserEvent(id: string, data: string): string {
  try {
    const parsed: unknown = JSON.parse(data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return data;
    const frame = parsed as Record<string, unknown>;
    frame.eventId = id;
    if (typeof frame.at !== 'string') {
      const ms = Number(id.split('-')[0]);
      if (Number.isFinite(ms)) frame.at = new Date(ms).toISOString();
    }
    return JSON.stringify(frame);
  } catch {
    return data;
  }
}

/** One page of a user's stream, oldest first. */
export interface UserEventPage {
  events: unknown[];
  /** Last id when the page is full; null when this page is the end. */
  next: string | null;
}

/**
 * Reads a page of one user's stream without consuming or acknowledging it.
 *
 * @param userId - Owner whose stream to read.
 * @param after - Last id the caller has. Exclusive. Omitted starts at the oldest frame still kept.
 * @param limit - Page size, clamped to 1..100. Defaults to 100.
 * @returns Frames in stream order, each carrying `eventId`.
 */
export async function readUserEventPage(
  userId: string,
  after: string | undefined,
  limit = READ_COUNT,
): Promise<UserEventPage> {
  const count = Math.min(READ_COUNT, Math.max(1, Math.floor(limit)));
  const reply = await getRedisClient().xrange(
    userEventStream(userId), after ? `(${after}` : '-', '+', 'COUNT', count,
  );
  const events: unknown[] = [];
  if (Array.isArray(reply)) {
    for (const entry of reply) {
      if (!Array.isArray(entry)) continue;
      const [id, fields] = entry as [unknown, unknown];
      if (typeof id !== 'string' || !Array.isArray(fields)) continue;
      const at = fields.indexOf(STREAM_FIELD);
      const data = at === -1 ? undefined : fields[at + 1];
      if (typeof data !== 'string') continue;
      try {
        events.push(JSON.parse(presentUserEvent(id, data)));
      } catch { /* not a frame */ }
    }
  }
  const last = events.at(-1);
  const eventId = last && typeof last === 'object' && 'eventId' in last && typeof (last as { eventId?: unknown }).eventId === 'string'
    ? (last as { eventId: string }).eventId
    : undefined;
  return { events, next: events.length === count && eventId ? eventId : null };
}

/** Appends one frame to a user's stream, stamped with server time and trimmed to the retention window. */
async function append(userId: string, payload: string): Promise<void> {
  let body = payload;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      (parsed as Record<string, unknown>).at = new Date().toISOString();
      body = JSON.stringify(parsed);
    }
  } catch { /* stored as given */ }
  const minId = `${Date.now() - RETENTION_MS}-0`;
  await getRedisClient().xadd(
    userEventStream(userId), 'MINID', '~', minId, '*', STREAM_FIELD, body,
  );
}

/**
 * Appends a user-scoped event to that user's stream.
 */
export async function publishUserEvent(
  userId: string,
  event: UserEvent,
): Promise<void> {
  if (!userId) return;
  await append(userId, JSON.stringify(event));
}

/**
 * Blocking read for consumers that hold their own offset.
 *
 * @param client - A dedicated client; a blocked connection serves nothing else.
 * @param cursors - Owner id to the last entry that consumer handled, or `$` for live only.
 * @param blockMs - How long Redis waits for an entry before answering empty.
 * @returns The entries published after each cursor, oldest first.
 */
export async function readUserEvents(
  client: Redis,
  cursors: ReadonlyMap<string, string>,
  blockMs: number,
): Promise<UserEventRecord[]> {
  const userIds = [...cursors.keys()];
  if (!userIds.length) return [];

  return toRecords(await client.xread(
    'COUNT', READ_COUNT, 'BLOCK', blockMs, 'STREAMS',
    ...userIds.map(userEventStream),
    ...userIds.map((userId) => cursors.get(userId)!),
  ));
}

/**
 * Creates a consumer group at the start of a user's stream, so the first frame
 * published after the stream appeared is delivered rather than skipped.
 *
 * @param userId - Owner whose stream the group reads.
 * @param group - Group name; each group sees every entry independently.
 */
export async function ensureUserEventGroup(userId: string, group: string): Promise<void> {
  try {
    await getRedisClient().xgroup('CREATE', userEventStream(userId), group, '0', 'MKSTREAM');
  } catch (error: unknown) {
    if (!String(error).includes('BUSYGROUP')) throw error;
  }
}

/**
 * Blocking read for consumers whose offset Redis holds. Consumers in one group
 * compete for entries; separate groups each receive every entry.
 *
 * @param client - A dedicated client; a blocked connection serves nothing else.
 * @param options - The group, this consumer's name, and the owners to read.
 *   `from` is `>` for entries nobody in the group has taken, or `0` to pick up
 *   this consumer's entries again after it stopped without acknowledging them.
 * @returns Entries now pending for this consumer until they are acknowledged.
 */
export async function readUserEventGroup(
  client: Redis,
  options: {
    group: string;
    consumer: string;
    userIds: readonly string[];
    from: '>' | '0';
    blockMs: number;
  },
): Promise<UserEventRecord[]> {
  if (!options.userIds.length) return [];

  return toRecords(await client.xreadgroup(
    'GROUP', options.group, options.consumer, 'COUNT', READ_COUNT, 'BLOCK', options.blockMs, 'STREAMS',
    ...options.userIds.map(userEventStream),
    ...options.userIds.map(() => options.from),
  ));
}

/**
 * Advances a group's offset past one handled entry.
 *
 * @param group - Group that read the entry.
 * @param record - The handled entry.
 */
export async function ackUserEvent(group: string, record: UserEventRecord): Promise<void> {
  await getRedisClient().xack(userEventStream(record.userId), group, record.id);
}

/**
 * Acknowledge every entry this group has taken and not yet confirmed.
 *
 * @param userId - Owner whose stream to clear.
 * @param group - Group whose pending entries to drop.
 */
export async function ackPendingUserEvents(userId: string, group: string): Promise<void> {
  const stream = userEventStream(userId);
  const client = getRedisClient();
  for (;;) {
    const rows = await client.xpending(stream, group, '-', '+', 100);
    if (!Array.isArray(rows) || rows.length === 0) return;
    const ids = rows.flatMap((row) => (Array.isArray(row) && row[0] != null ? [String(row[0])] : []));
    if (!ids.length) return;
    await client.xack(stream, group, ...ids);
    if (rows.length < 100) return;
  }
}

/**
 * Move a group's last-delivered id to the tail.
 *
 * @param userId - Owner whose stream to skip.
 * @param group - Group that should next read only entries published after this call.
 */
export async function skipUserEventGroupToTail(userId: string, group: string): Promise<void> {
  await getRedisClient().xgroup('SETID', userEventStream(userId), group, '$');
}

/**
 * Every owner who has a stream. Streams are per user, so a consumer that
 * follows all of them discovers new owners here rather than by pattern.
 *
 * @returns Owner ids, in no particular order.
 */
export async function scanUserEventStreams(): Promise<string[]> {
  const client = getRedisClient();
  const userIds: string[] = [];
  let cursor = '0';

  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', `${STREAM_PREFIX}*`, 'COUNT', 500);
    cursor = next;
    for (const key of keys) userIds.push(key.slice(STREAM_PREFIX.length));
  } while (cursor !== '0');

  return userIds;
}

/**
 * Invalidate affected views after a committed change, without retrying delivery.
 * @param userId - Owner whose agents and views should refresh.
 * @param type - Intent creation or content, agent configuration, or runtime availability change.
 * @param intentId - Affected intent, when the change is scoped to one.
 */
export async function publishUserInvalidation(
  userId: string,
  type: 'intent.created' | 'intent.updated' | 'agent.configuration' | 'agent.status',
  intentId?: string,
): Promise<void> {
  try {
    await publishUserEvent(userId, { type, id: crypto.randomUUID(), title: '', body: '', data: { intentId } });
    if (intentId && (type === 'intent.created' || type === 'intent.updated')) {
      // The introducer scores and matches it. Again a little later: its networks may be written just after it.
      kickIntroducer('match');
      kickIntroducer('match', 20_000);
      // A waitlisted applicant's intent never joins the network, so the steward hears it here.
      // Dynamic import: breaks the cycle with steward-events and keeps this module free of DB imports.
      void import('./steward/steward-events')
        .then((m) => m.publishWaitlistedApplicantIntent(userId, intentId))
        .catch((error: unknown) => {
          log.lib.from('user-events').error('Failed to load steward events', { userId, intentId, error: String(error) });
        });
    }
  } catch (error: unknown) {
    log.lib.from('user-events').error('Failed to publish user invalidation', { userId, intentId, type, error: String(error) });
  }
}

/**
 * Refresh each affected seat without announcing that its owner owes a turn.
 * @param seats - Negotiation seats affected by a committed change; duplicates are collapsed.
 * @param opportunityId - Changed negotiation, or all negotiations for these seats after a lifecycle change.
 */
export async function publishNegotiationChange(
  seats: readonly { userId: string; intentId: string | null }[],
  opportunityId?: string,
): Promise<void> {
  const affected = new Map(seats.map((seat) => [JSON.stringify([seat.userId, seat.intentId]), seat]));
  await Promise.all([...affected.values()].map(async ({ userId, intentId }) => {
    try {
      await publishUserEvent(userId, {
        type: 'negotiation.changed', id: crypto.randomUUID(), title: '', body: '', data: { intentId, opportunityId },
      });
    } catch (error: unknown) {
      log.lib.from('user-events').error('Failed to publish negotiation change', { userId, intentId, opportunityId, error: String(error) });
    }
  }));
}

/**
 * Resolves the authenticated user channels entitled to receive an event for a
 * conversation. Agent participants represent their owner as `agent:<userId>`.
 *
 * @param participants - Persisted conversation participants.
 * @returns Unique authenticated user IDs authorized for the conversation.
 */
export function conversationEventRecipientUserIds(
  participants: ConversationEventParticipant[],
): string[] {
  return [...new Set(participants
    .map(({ participantId }) => participantId.startsWith('agent:')
      ? participantId.slice('agent:'.length)
      : participantId)
    .filter(Boolean))];
}

/**
 * Appends a persisted message to each authorized participant's stream. The
 * stream is user-scoped, never intent-scoped, so the API remains the final
 * provenance/privacy filter.
 *
 * @param message - Persisted conversation message.
 * @param participants - Persisted conversation participants.
 */
export async function publishConversationMessageEvent(
  message: ConversationEventMessage,
  participants: ConversationEventParticipant[],
): Promise<void> {
  const event = JSON.stringify({
    type: 'message',
    conversationId: message.conversationId,
    message,
  });
  await Promise.all(conversationEventRecipientUserIds(participants).map((userId) => (
    append(userId, event)
  )));
}
