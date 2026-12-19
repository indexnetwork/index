import { onStewardMessage } from './agent';
import { env } from './env';
import { setLastEventId, type Registration } from './registrations';
import { onJoinRequested } from './workflows/door';
import { onMemberLeft, onUserDeleted } from './workflows/forget';
import { onWaitlistChanged } from './workflows/recheck';

export type StewardEventType =
  | 'network.join_requested'
  | 'network.member_joined'
  | 'network.member_left'
  | 'network.intent_added'
  | 'network.steward_message'
  | 'user.deleted';

/** An event the steward hears about its network. */
export type StewardEvent = {
  type: StewardEventType;
  data: { networkId: string } & Record<string, unknown>;
  /** The API's stream id, when the frame carried one. */
  eventId?: string;
};

const STEWARD_EVENT_TYPES: ReadonlySet<string> = new Set<StewardEventType>([
  'network.join_requested',
  'network.member_joined',
  'network.member_left',
  'network.intent_added',
  'network.steward_message',
  'user.deleted',
]);

/**
 * Handles one event. `signal` aborts when the handler runs past
 * {@link HANDLER_TIMEOUT_MS} or its intake stops; pass it to fetch and model calls.
 */
export type StewardHandler = (reg: Registration, e: StewardEvent, signal: AbortSignal) => Promise<void>;

/**
 * What the steward does per event type. Tasks 7–10 fill this in; a type with no handler is ignored.
 * Handlers must be idempotent: replay after a restart or reconnect can deliver an event twice.
 */
export const handlers: Partial<Record<StewardEventType, StewardHandler>> = {
  'network.join_requested': onJoinRequested,
  'network.member_joined': onWaitlistChanged,
  'network.intent_added': onWaitlistChanged,
  'network.member_left': onMemberLeft,
  'network.steward_message': onStewardMessage,
  'user.deleted': onUserDeleted,
};

/**
 * Event types whose failed handler must run again: intake replays the event
 * instead of counting it as handled (bounded by {@link MAX_EVENT_ATTEMPTS}).
 * Only `user.deleted`: a deletion that never got queued would be lost.
 */
const REPLAY_ON_FAILURE: ReadonlySet<StewardEventType> = new Set<StewardEventType>(['user.deleted']);

/** Tries of one replayed event before it is given up and counted as handled. */
const MAX_EVENT_ATTEMPTS = 5;

/**
 * Run the handler for an event, if there is one. Never throws, except for a
 * {@link REPLAY_ON_FAILURE} type, whose failure is rethrown so intake replays it.
 */
export async function dispatch(reg: Registration, e: StewardEvent, signal: AbortSignal): Promise<void> {
  const handler = handlers[e.type];
  if (!handler) return;
  try {
    await handler(reg, e, signal);
  } catch (error: unknown) {
    console.error('[steward] handler failed', { networkId: reg.networkId, type: e.type, error: error instanceof Error ? error.message : String(error) });
    if (REPLAY_ON_FAILURE.has(e.type)) throw error;
  }
}

/** Backoff between reconnects: doubles from the first value up to the second. */
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** The API sends a keepalive every 15s; this long without a byte means the stream is dead. */
const IDLE_TIMEOUT_MS = 45_000;
/** Event ids remembered to drop a frame seen twice (replay and stream can overlap). */
const SEEN_LIMIT = 500;
/** Default bound on how long `stop` waits for handlers. */
const STOP_WAIT_MS = 10_000;
/** Longest one handler may run; then its signal aborts and the event counts as handled. */
export const HANDLER_TIMEOUT_MS = 120_000;

/** A frame from the stream or the log, as a StewardEvent; null for anything else. */
function toStewardEvent(frame: unknown, networkId: string): StewardEvent | null {
  if (!frame || typeof frame !== 'object') return null;
  const { type, data, eventId } = frame as { type?: unknown; data?: unknown; eventId?: unknown };
  if (typeof type !== 'string' || !STEWARD_EVENT_TYPES.has(type)) return null;
  if (!data || typeof data !== 'object' || (data as { networkId?: unknown }).networkId !== networkId) return null;
  return {
    type: type as StewardEventType,
    data: data as StewardEvent['data'],
    ...(typeof eventId === 'string' && { eventId }),
  };
}

/** Thrown to stop intake for good: the key no longer works. */
class Unauthorized extends Error {}

export interface StopOptions {
  /** Run the events already queued before stopping (shutdown). Default: drop them (re-register, delete). */
  drain?: boolean;
  /** Longest wait for handlers, in ms. Default 10s. */
  timeoutMs?: number;
}

/**
 * Stop an intake: no new events are read. Resolves once the handler that is
 * running (and, with `drain`, those queued) has finished, or the wait runs out;
 * then a handler still running has its signal aborted.
 */
export type StopIntake = (options?: StopOptions) => Promise<void>;

/**
 * Listen to one network's events: SSE `GET /events?consumer=<agentId>` with
 * the steward's key. Events go to `onEvent` one at a time, in order, so a
 * network's handlers never race.
 *
 * The API acknowledges a frame once it is written to the stream, not once it
 * is handled. So the last handled event id is stored on the registration after
 * each handler finishes (failed handlers are logged and count as handled), and
 * on boot and every connect `GET /events/log?after=<that id>` is replayed
 * before the stream is tailed. Frames are deduped by event id.
 *
 * Reconnects with backoff when the stream drops or goes quiet. A 401 means
 * the key was revoked (the steward was turned off); intake stops for good and
 * `onRevoked` is called.
 * @returns Stop function.
 */
export function startIntake(
  reg: Registration,
  onEvent: (e: StewardEvent, signal: AbortSignal) => Promise<void>,
  onRevoked?: () => void,
): StopIntake {
  /** No more reading. */
  let stopped = false;
  /** Queued handlers must not start. */
  let cancelled = false;
  let controller: AbortController | undefined;
  /** Newest id read, from the stream or the log; where the next replay starts. */
  let readCursor: string | undefined = reg.lastEventId ?? undefined;
  let tail: Promise<void> = Promise.resolve();
  /** The running handler's abort, if one is running. */
  let current: AbortController | undefined;
  const seen = new Set<string>();
  const headers = { 'x-api-key': reg.apiKey };
  const tag = { networkId: reg.networkId };
  /** Last event id whose job finished (persisted or not); where a rewind replays from. */
  let handledCursor: string | undefined = reg.lastEventId ?? undefined;
  /** Bumped by a rewind: jobs queued before it are dropped, the replay brings them back. */
  let generation = 0;
  /** After a rewind, frames are dropped until the next connection replays. */
  let holding = false;
  /** Failed tries per replayed event id. */
  const failures = new Map<string, number>();

  /** Queue work behind everything before it; skipped once the intake is cancelled or rewound. */
  const enqueue = (work: (queuedIn: number) => Promise<void>): void => {
    const queuedIn = generation;
    tail = tail.then(async () => {
      if (cancelled || queuedIn !== generation) return;
      await work(queuedIn);
    }).catch((error: unknown) => {
      console.error('[steward] intake job failed', { ...tag, error: error instanceof Error ? error.message : String(error) });
    });
  };

  /** Store the handled cursor; a failed write only means a longer replay next time. */
  const persist = async (eventId: string, queuedIn: number): Promise<void> => {
    // Queued before a rewind: saving it could move the cursor past the failed event.
    if (cancelled || queuedIn !== generation) return;
    handledCursor = eventId;
    await setLastEventId(reg.networkId, eventId).catch((error: unknown) => {
      console.warn('[steward] event cursor not saved', { ...tag, error: error instanceof Error ? error.message : String(error) });
    });
  };

  /**
   * Run one handler under a deadline. Never throws; a timeout counts as handled.
   * @returns True when the handler threw: only a {@link REPLAY_ON_FAILURE} type does.
   */
  const runHandler = async (e: StewardEvent): Promise<boolean> => {
    const abort = new AbortController();
    current = abort;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), HANDLER_TIMEOUT_MS); });
    try {
      const outcome = await Promise.race([onEvent(e, abort.signal).then(() => 'done' as const), deadline]);
      if (outcome === 'timeout') {
        abort.abort(new Error('handler timed out'));
        console.error('[steward] handler timed out; event counted as handled', { ...tag, type: e.type, eventId: e.eventId, timeoutMs: HANDLER_TIMEOUT_MS });
      }
      return false;
    } catch (error: unknown) {
      console.error('[steward] event failed', { ...tag, type: e.type, error: error instanceof Error ? error.message : String(error) });
      return true;
    } finally {
      clearTimeout(timer);
      if (current === abort) current = undefined;
    }
  };

  /**
   * Replay from the last handled event: drop what is queued after it, stop
   * reading, and reconnect (after the usual backoff), whose replay delivers the
   * failed event again. False once it has failed {@link MAX_EVENT_ATTEMPTS}
   * times, or when there is no cursor to replay from: then it counts as handled.
   */
  const rewind = (e: StewardEvent, eventId: string): boolean => {
    const attempts = (failures.get(eventId) ?? 0) + 1;
    if (attempts >= MAX_EVENT_ATTEMPTS || !handledCursor || stopped) {
      failures.delete(eventId);
      console.error('[steward] GAVE UP on a failed event; counted as handled', { ...tag, type: e.type, eventId, attempts, replayable: Boolean(handledCursor) });
      return false;
    }
    failures.set(eventId, attempts);
    if (failures.size > SEEN_LIMIT) failures.delete(failures.keys().next().value!);
    generation += 1;
    holding = true;
    readCursor = handledCursor;
    seen.clear();
    controller?.abort();
    console.warn('[steward] event failed; replaying it after reconnect', { ...tag, type: e.type, eventId, attempts });
    return true;
  };

  const accept = (frame: unknown): void => {
    if (stopped || holding) return;
    const rawId = (frame as { eventId?: unknown } | null)?.eventId;
    const eventId = typeof rawId === 'string' ? rawId : undefined;
    if (eventId) {
      if (seen.has(eventId)) return;
      seen.add(eventId);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value!);
      readCursor = eventId;
    }
    const e = toStewardEvent(frame, reg.networkId);
    if (!e && !eventId) return;
    enqueue(async (queuedIn) => {
      const failed = e ? await runHandler(e) : false;
      // A failed replay-on-failure event is run again via a rewind; anything else
      // (handled, failed or ignored) is not run again.
      if (failed && e && eventId && rewind(e, eventId)) return;
      if (eventId) {
        failures.delete(eventId);
        await persist(eventId, queuedIn);
      }
    });
  };

  /** Replay what the log holds after the read cursor, page by page. */
  const replay = async (signal: AbortSignal): Promise<void> => {
    const startedIn = generation;
    /** A rewind landed (or the connection ended): stop at once, so neither cursor moves past the failed event. */
    const interrupted = () => holding || signal.aborted || generation !== startedIn;
    let after = readCursor;
    while (after && !stopped) {
      const response = await fetch(`${env.INDEX_API_URL}/events/log?after=${encodeURIComponent(after)}&limit=100`, { headers, signal });
      if (interrupted()) return;
      if (response.status === 401) throw new Unauthorized();
      if (!response.ok) throw new Error(`events log answered ${response.status}`);
      const page = (await response.json()) as { events: unknown[]; next: string | null };
      if (interrupted()) return;
      for (const frame of page.events) accept(frame);
      if (!page.next) break;
      // `next` may pass frames this key may not see; move the cursors past them too.
      const next = page.next;
      readCursor = next;
      enqueue((queuedIn) => persist(next, queuedIn));
      after = next;
    }
  };

  /** One connection: replay, then read frames until the stream ends. */
  const connect = async (): Promise<void> => {
    holding = false;
    controller = new AbortController();
    const { signal } = controller;
    await replay(signal);
    if (holding || signal.aborted) return; // rewound during the replay: reconnect and replay again
    const url = `${env.INDEX_API_URL}/events?consumer=${encodeURIComponent(reg.agentId)}`;
    const response = await fetch(url, { headers: { ...headers, accept: 'text/event-stream' }, signal });
    if (response.status === 401) throw new Unauthorized();
    if (!response.ok || !response.body) throw new Error(`events answered ${response.status}`);
    console.info('[steward] intake connected', tag);

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => controller?.abort(), IDLE_TIMEOUT_MS);
    };
    armIdle();
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) return;
        armIdle();
        buffer += value.replace(/\r\n/g, '\n');
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) continue; // keepalive comment or id-only block
          try {
            accept(JSON.parse(data));
          } catch { /* not JSON; ignore */ }
        }
      }
    } finally {
      if (idle) clearTimeout(idle);
      reader.releaseLock();
    }
  };

  void (async () => {
    let backoff = BACKOFF_MIN_MS;
    while (!stopped) {
      const startedAt = Date.now();
      try {
        await connect();
        if (!stopped) console.warn('[steward] intake stream ended', tag);
      } catch (error: unknown) {
        if (stopped) break;
        if (error instanceof Unauthorized) {
          console.warn('[steward] intake stopped: the key was refused', tag);
          stopped = true;
          onRevoked?.();
          break;
        }
        console.warn('[steward] intake connection failed', { ...tag, error: error instanceof Error ? error.message : String(error) });
      }
      if (stopped) break;
      // A connection that held for a while starts the backoff over.
      if (Date.now() - startedAt > BACKOFF_MAX_MS) backoff = BACKOFF_MIN_MS;
      await Bun.sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  })();

  return async (options: StopOptions = {}) => {
    stopped = true;
    if (!options.drain) cancelled = true;
    controller?.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), options.timeoutMs ?? STOP_WAIT_MS); });
    const late = await Promise.race([tail.then(() => false), timedOut]);
    clearTimeout(timer);
    // Whatever is still queued after the wait never starts, and a handler still running is aborted.
    cancelled = true;
    if (late) {
      current?.abort(new Error('intake stopped'));
      console.warn('[steward] intake stop timed out; the running handler was aborted', tag);
    }
  };
}
