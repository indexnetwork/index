/**
 * Personal agent turns, as durable tasks in the API's pi schema.
 *
 * Any replica takes the owner's message: it stores it, drops a request in a
 * Redis inbox, and waits for the answer. The replica that owns the durable
 * store moves each request into a per-owner task, which runs the owner's
 * turns one at a time. Each finished step of a turn is saved, so a deploy
 * mid-turn resumes from the last step there instead of losing the turn or
 * running its tools again. An email turn's answer is emailed by the task.
 */
import { defineDoc, defineDocFamily, defineTask, type JsonObject, type TaskId, type Tx } from '@earendil-works/pi-durable';

import { createRedisClient, getRedisClient } from '../../adapters/cache.adapter';
import { AGENT_DM_ID, ConversationService } from '../../services/conversation.service';
import { ctx, type DurableStore } from '../agent/durable/store';
import { log } from '../log';

import { HISTORY_TURNS, messageText, runPersonalAgent, type PersonalAgentProgress } from './personal-agent';
import { PERSONAL_SCOPE } from './personal-agent.instructions';

const logger = log.lib.from('personal-agent/turn');

/** Longest owner message the personal agent takes in one turn. */
export const MAX_TURN_TEXT = 4000;

/** Where an owner's message came from. Email turns tell the model, and are tagged in the chat. */
export type TurnSource = 'home' | 'email';

/** The email an email turn answers, so the answer lands in the same thread. */
export interface TurnEmail {
  /** The owner's account email. */
  to: string;
  subject: string;
  messageId?: string;
  references?: string;
}

/** One owner message waiting for its turn. */
interface TurnRequest {
  userId: string;
  userName: string | null;
  conversationId: string;
  messageId: string;
  /** What the model reads: the owner's text, with a line saying it came by email. */
  said: string;
  source: TurnSource;
  email: TurnEmail | null;
}

/** What a turn came to, as the waiting request hears it. */
interface TurnDone {
  messageId: string;
  ok: boolean;
  text?: string;
  changed?: string[];
  reply?: unknown;
  error?: string;
}

export type TurnResult =
  | { ok: true; message: unknown; reply: unknown; text: string; changed: string[] }
  | { ok: false; message: unknown; error: string };

/** A local API shares the dev Redis; its own keys keep it from taking the deployment's turns, and the other way round. */
const PREFIX = `personal-turns:${process.env.RAILWAY_ENVIRONMENT_NAME || 'local'}`;
const INBOX = `${PREFIX}:inbox`;
/** Requests the store's owner has taken off the inbox and not yet stored in a task. */
const TAKING = `${PREFIX}:taking`;
const DONE = `${PREFIX}:done`;
const busyKey = (userId: string) => `${PREFIX}:busy:${userId}`;
/** Longer than any turn (10 steps of at most 90s), so a lost owner frees the chat by itself. */
const BUSY_SEC = 20 * 60;
/** How long a request waits for its answer; past this the answer still lands in the chat. */
const WAIT_MS = 5 * 60_000;
const INBOX_BLOCK_SEC = 5;

// ─── durable side: the owner replica runs the turns ──────────────────────────

interface LiveState extends JsonObject {
  /** The live task for each owner. */
  live: Record<string, number>;
}

const LiveDoc = defineDoc<LiveState>({
  kind: 'index.personal.live',
  version: 1,
  scope: 'session',
  initial: () => ({ live: {} }),
  checkpointWhen: () => true,
});

/** Stored as plain JSON; read back through {@link plain}. */
interface OwnerTurns extends JsonObject {
  /** {@link TurnRequest}s, oldest first. */
  queue: JsonObject[];
  /** The turn at the head of the queue, as far as it got: `{ messageId } & PersonalAgentProgress`. */
  progress: JsonObject | null;
}

type Progress = { messageId: string } & PersonalAgentProgress;

const TurnsDoc = defineDocFamily<OwnerTurns, null>({
  family: true,
  kind: 'index.personal.turns',
  version: 1,
  scope: 'session',
  initial: () => ({ queue: [], progress: null }),
  checkpointWhen: () => true,
});

const plain = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

type TurnsState = { phase: 'run'; round: number };
const top = { ownership: { kind: 'conversation' as const }, background: true };

/**
 * The personal turn task kind, and how the owner replica feeds it.
 *
 * @param conversations - Where chats are read and written.
 * @param sendEmail - Emails an email turn's answer back in its thread.
 */
export function personalTurnTasks(conversations: ConversationService, sendEmail: (userId: string, email: TurnEmail, text: string) => Promise<void>) {
  const Turns = defineTask<{ userId: string }, TurnsState, null>({
    name: 'index.personal.turns',
    version: 1,
    initial: () => ({ phase: 'run', round: 0 }),
    phases: {
      run: async (task, runtime) => {
        const { userId } = task.input;
        let head: TurnRequest | undefined;
        let progress: Progress | null = null;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(TurnsDoc, userId, null);
          head = doc.queue[0] ? plain<TurnRequest>(doc.queue[0]) : undefined;
          progress = doc.progress ? plain<Progress>(doc.progress) : null;
          return undefined;
        }, ctx);
        if (!head) {
          return runtime.commit(async (tx) => {
            delete (await tx.doc(LiveDoc)).live[userId];
            return { status: 'terminal' as const, outcome: { status: 'completed' as const, result: null } };
          }, ctx);
        }
        const request: TurnRequest = head;
        const saved = progress as Progress | null;
        const done = await take(request, saved?.messageId === request.messageId ? saved : null, runtime.signal, (step) => runtime.commit(async (tx) => {
          (await tx.doc(TurnsDoc, userId, null)).progress = plain<JsonObject>({ messageId: request.messageId, ...step });
          return undefined;
        }, ctx));
        // Off the queue first: a crash after this does not run the turn twice, and the answer is already stored.
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(TurnsDoc, userId, null);
          if (doc.queue[0]?.messageId === request.messageId) doc.queue.splice(0, 1);
          doc.progress = null;
          return undefined;
        }, ctx);
        await getRedisClient().publish(DONE, JSON.stringify(done)).catch(() => 0);
        let ended = false;
        const next = await runtime.commit(async (tx, current) => {
          if ((await tx.doc(TurnsDoc, userId, null)).queue.length) {
            return { status: 'running' as const, checkpoint: { phase: 'run' as const, round: current.state.checkpoint.round + 1 } };
          }
          delete (await tx.doc(LiveDoc)).live[userId];
          ended = true;
          return { status: 'terminal' as const, outcome: { status: 'completed' as const, result: null } };
        }, ctx);
        // Nothing left for this owner: the chat takes a new message.
        if (ended) await getRedisClient().del(busyKey(userId)).catch(() => 0);
        return next;
      },
    },
    abort: (task, runtime) => runtime.commit(async (tx) => {
      delete (await tx.doc(LiveDoc)).live[task.input.userId];
      return { status: 'terminal' as const, outcome: { status: 'aborted' as const } };
    }, ctx),
  });

  /** Run one turn to its stored answer. A close rethrows, so the phase runs again on the next owner. */
  async function take(request: TurnRequest, resume: PersonalAgentProgress | null, signal: AbortSignal, onStep: (step: PersonalAgentProgress) => Promise<void>): Promise<TurnDone> {
    const { userId, conversationId, messageId } = request;
    const answered = await answerTo(conversations, conversationId, userId, messageId);
    if (answered) return { messageId, ok: true, text: messageText(answered.parts), changed: changedOf(answered), reply: answered };

    let result: TurnDone;
    try {
      const history = await conversations.getMessages(conversationId, { userId, scope: PERSONAL_SCOPE, limit: HISTORY_TURNS, before: messageId });
      const reply = await runPersonalAgent({
        userId,
        userName: request.userName,
        turns: [
          ...history.map((entry) => ({ role: entry.role, text: messageText(entry.parts) })),
          { role: 'user' as const, text: request.said },
        ],
        signal,
        ...(resume ? { resume: { produced: resume.produced, changed: resume.changed } } : {}),
        onStep,
      });
      const answer = await conversations.sendAgentMessage(conversationId, [{ kind: 'text', text: reply.text }], {
        metadata: {
          scope: PERSONAL_SCOPE,
          answers: messageId,
          ...(reply.changed.length ? { changed: reply.changed } : {}),
          ...(request.source === 'email' ? { via: 'email' } : {}),
        },
      });
      result = { messageId, ok: true, text: reply.text, changed: reply.changed, reply: answer };
    } catch (error) {
      if (signal.aborted) throw error;
      result = { messageId, ok: false, error: error instanceof Error ? error.message : String(error) };
      logger.error('Personal agent turn failed', { userId, error: result.error });
    }
    if (request.email) {
      const text = result.ok ? result.text ?? '' : "I couldn't finish that just now. Try again in a moment, or open our chat on Index.";
      await sendEmail(userId, request.email, text).catch((error: unknown) => {
        logger.error('Emailing the agent answer failed', { userId, error: error instanceof Error ? error.message : String(error) });
      });
    }
    return result;
  }

  /** Put one request in its owner's queue and make sure a task works it. Every task read comes before the create. */
  const accept = async (tx: Tx, request: TurnRequest): Promise<void> => {
    const doc = await tx.doc(TurnsDoc, request.userId, null);
    if (doc.queue.some((item) => item.messageId === request.messageId)) return;
    doc.queue.push(plain<JsonObject>(request));
    const live = await tx.doc(LiveDoc);
    const id = live.live[request.userId];
    const current = id === undefined ? undefined : await tx.task(id as unknown as TaskId);
    if (current && current.state.status !== 'terminal' && current.state.status !== 'completing') return;
    live.live[request.userId] = await tx.createTask(Turns, { userId: request.userId }, top) as unknown as number;
  };

  return { tasks: [Turns], accept };
}

/**
 * While this replica owns the store: move requests from the Redis inbox into
 * tasks. A request is dropped from the taking list only once its task holds it,
 * so one cut off between the two is taken again by the next owner.
 *
 * @returns A stop handle.
 */
export function followTurnInbox(store: DurableStore, accept: (tx: Tx, request: TurnRequest) => Promise<void>): { stop: () => void } {
  const reader = createRedisClient();
  let running = true;
  const settle = async (raw: string) => {
    try {
      const request = JSON.parse(raw) as TurnRequest;
      await store.commit((tx) => accept(tx, request));
    } catch (error) {
      logger.error('Taking a personal turn failed', { error: error instanceof Error ? error.message : String(error) });
    }
    await reader.lrem(TAKING, 1, raw);
  };
  void (async () => {
    for (const raw of await reader.lrange(TAKING, 0, -1)) await settle(raw);
    while (running) {
      try {
        const raw = await reader.blmove(INBOX, TAKING, 'LEFT', 'RIGHT', INBOX_BLOCK_SEC);
        if (raw) await settle(raw);
      } catch (error) {
        if (!running) return;
        logger.error('Reading the personal turn inbox failed', { error: error instanceof Error ? error.message : String(error) });
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  })();
  return {
    stop() {
      running = false;
      reader.disconnect();
    },
  };
}

// ─── request side: any replica ───────────────────────────────────────────────

/** True while a personal agent turn is queued or running for this owner, on any replica. */
export async function isTurnRunning(userId: string): Promise<boolean> {
  return (await getRedisClient().exists(busyKey(userId))) === 1;
}

const waiters = new Map<string, (done: TurnDone) => void>();
let listening: Promise<void> | undefined;

/** One subscription per process; each waiting request is found by its message id. */
function listen(): Promise<void> {
  listening ??= (async () => {
    const subscriber = createRedisClient();
    subscriber.on('message', (_channel: string, payload: string) => {
      try {
        const done = JSON.parse(payload) as TurnDone;
        waiters.get(done.messageId)?.(done);
      } catch { /* not ours */ }
    });
    await subscriber.subscribe(DONE);
  })().catch((error: unknown) => {
    listening = undefined;
    throw error;
  });
  return listening;
}

/** Store the owner's message and hand its turn to the store's owner. */
async function request(
  conversations: ConversationService,
  input: { userId: string; userName?: string | null; text: string; source?: TurnSource; email?: TurnEmail },
): Promise<{ message: { id: string }; messageId: string; conversationId: string; send: () => Promise<void> }> {
  const source = input.source ?? 'home';
  const resolved = await conversations.resolveId(AGENT_DM_ID, input.userId);
  if ('error' in resolved) throw new Error(resolved.error);
  const message = await conversations.sendMessage(resolved.id, input.userId, 'user', [{ kind: 'text', text: input.text }], {
    metadata: { scope: PERSONAL_SCOPE, ...(source === 'email' ? { via: 'email' } : {}) },
  }) as { id: string };
  // The model is told an email turn came by email, so it answers for an inbox and not for Home.
  const said = source === 'email'
    ? `(I'm replying by email to your last email. Your answer goes back to me by email.)\n\n${input.text}`
    : input.text;
  const turn: TurnRequest = {
    userId: input.userId,
    userName: input.userName ?? null,
    conversationId: resolved.id,
    messageId: message.id,
    said,
    source,
    email: input.email ?? null,
  };
  return {
    message,
    messageId: message.id,
    conversationId: resolved.id,
    send: async () => {
      await getRedisClient().multi()
        .set(busyKey(input.userId), '1', 'EX', BUSY_SEC)
        .rpush(INBOX, JSON.stringify(turn))
        .exec();
    },
  };
}

/**
 * Store the owner's message in the personal agent chat, have its turn run,
 * and wait for the agent's answer. Turns run one at a time per owner.
 *
 * @param input - The owner, their name, what they said, and where they said it.
 * @returns The stored messages and the agent's text, or the stored owner message and an error when the model failed or the answer is still coming.
 * @throws When the chat can't be read or written.
 */
export async function takePersonalTurn(
  conversations: ConversationService,
  input: { userId: string; userName?: string | null; text: string; source?: TurnSource },
): Promise<TurnResult> {
  await listen();
  const { message, messageId, conversationId, send } = await request(conversations, input);
  const done = new Promise<TurnDone | null>((resolve) => {
    const timer = setTimeout(() => { waiters.delete(messageId); resolve(null); }, WAIT_MS);
    waiters.set(messageId, (result) => { clearTimeout(timer); waiters.delete(messageId); resolve(result); });
  });
  await send();
  const result = await done;
  if (result) {
    return result.ok
      ? { ok: true, message, reply: result.reply, text: result.text ?? '', changed: result.changed ?? [] }
      : { ok: false, message, error: result.error ?? 'The turn failed.' };
  }
  // No word in time (a missed message, a long turn): the chat may already hold it.
  const answered = await answerTo(conversations, conversationId, input.userId, messageId);
  if (answered) return { ok: true, message, reply: answered, text: messageText(answered.parts), changed: changedOf(answered) };
  return { ok: false, message, error: 'Your agent is still working on it; the answer will show up in the chat.' };
}

/**
 * Store an owner's emailed message and queue its turn; the task emails the
 * answer back in the same thread. Returns once the turn is queued.
 */
export async function queueEmailTurn(
  conversations: ConversationService,
  input: { userId: string; userName?: string | null; text: string; email: TurnEmail },
): Promise<void> {
  const { send } = await request(conversations, { ...input, source: 'email' });
  await send();
}

interface StoredMessage { id: string; parts: unknown; metadata?: unknown }

/** The agent's stored answer to one owner message, if there is one. */
async function answerTo(conversations: ConversationService, conversationId: string, userId: string, messageId: string): Promise<StoredMessage | null> {
  const after = await conversations.getMessages(conversationId, { userId, scope: PERSONAL_SCOPE, after: messageId, limit: 50 }) as StoredMessage[];
  return after.find((entry) => (entry.metadata as { answers?: unknown } | null | undefined)?.answers === messageId) ?? null;
}

function changedOf(message: StoredMessage): string[] {
  const changed = (message.metadata as { changed?: unknown } | null | undefined)?.changed;
  return Array.isArray(changed) ? changed.filter((item): item is string => typeof item === 'string') : [];
}
