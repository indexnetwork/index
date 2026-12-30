/**
 * The hosted negotiator's work, as pi-durable tasks.
 *
 * Each piece of work an owner is owed (a wake, a negotiator's turn, a
 * summary check, an introducer report, a morning, a queued spend) is one task
 * with a stable key, so it exists at most once and survives a restart. A task
 * reads Index fresh every time it runs: a phase a deploy cut off runs again
 * from the top, and Index's own guards (`clientTurnId`, published decisions,
 * the report refusal) keep that from doing anything twice.
 *
 * What used to be in-memory sets of the old session lives in one document:
 * which key has a live task, which asked to run again while it ran, and which
 * stalls no wake has read yet.
 */
import { defineDoc, defineDocFamily, defineTask, type JsonObject, type TaskId, type TaskRuntime, type Tx } from '@earendil-works/pi-durable';

import type { Intent, NegotiateRun } from '@indexnetwork/agent';

import { describeFailure } from '../failure-line';

import { ctx } from './store';

/** How many times a failed wake is retried before it waits for the next event or restart. */
export const WAKE_RETRIES = 3;
/** The first retry's delay; each later one waits that much longer again. */
export const WAKE_RETRY_MS = 10_000;

/** Store a complete copy every so often, so reading a document never replays a long tail. */
const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) => info.deltasSinceBase >= 50;

interface HostedState extends JsonObject {
  /** The live task for each key. */
  live: Record<string, number>;
  /** Keys whose task was asked to run again while it ran. */
  again: Record<string, boolean>;
  /** Stalls no wake has read yet: `user:opportunity` → the intent they stand on. */
  unread: Record<string, string>;
  /** Owners with paid turns queued. */
  queued: Record<string, boolean>;
}

export const HostedDoc = defineDoc<HostedState>({
  kind: 'index.hosted',
  version: 1,
  scope: 'session',
  initial: () => ({ live: {}, again: {}, unread: {}, queued: {} }),
  checkpointWhen,
});

/** The last stream entry applied for an owner, so a redelivered one is skipped. */
export const CursorDoc = defineDocFamily<{ last: string }, null>({
  family: true,
  kind: 'index.hosted.cursor',
  version: 1,
  scope: 'session',
  initial: () => ({ last: '0-0' }),
  checkpointWhen: () => true,
});

/** An owner's paid turns waiting for their morning, and the last day they were spent. */
export const QueueDoc = defineDocFamily<{ turns: Record<string, JsonObject>; spentOn: string }, null>({
  family: true,
  kind: 'index.hosted.queue',
  version: 1,
  scope: 'session',
  initial: () => ({ turns: {}, spentOn: '' }),
  checkpointWhen,
});

/**
 * Under pacing: an owner's accepts their agent decided on but left for later.
 * No count of mornings and no expiry: each one waits until the agent takes it
 * on, or its negotiation moves on.
 */
export const WaitingDoc = defineDocFamily<{ turns: Record<string, JsonObject> }, null>({
  family: true,
  kind: 'index.hosted.waiting',
  version: 1,
  scope: 'session',
  initial: () => ({ turns: {} }),
  checkpointWhen,
});

/**
 * What a restart's catch-up last took up for an owner, by task key: the day
 * and the negotiation state the work stood on. A restart skips what has not
 * moved since, so a turn held by a full inbox or the budget is not run
 * through the model again on every deploy. A run that ends held writes the
 * mark too, so work its own event already ran is not run again either. A
 * run that never reached the model forgets its mark, so the next restart
 * tries it again.
 */
export const RecoveredDoc = defineDocFamily<{ marks: Record<string, string> }, null>({
  family: true,
  kind: 'index.hosted.recovered',
  version: 1,
  scope: 'session',
  initial: () => ({ marks: {} }),
  checkpointWhen,
});

/**
 * @param now - The clock, in ms.
 * @param state - The negotiation state the work stood on.
 * @returns The mark a restart compares: the UTC day, so everything is tried once a day, and the state.
 */
export function recoveryMark(now: number, state: string): string {
  return `${new Date(now).toISOString().slice(0, 10)} ${state}`;
}

/**
 * @param negotiations - One intent's negotiations.
 * @returns What a wake on that intent stands on: each negotiation's turn count.
 */
export function wakeState(negotiations: readonly { opportunityId: string; turnCount: number }[]): string {
  return negotiations.map((negotiation) => `${negotiation.opportunityId}:${negotiation.turnCount}`).sort().join(',');
}

/** Tell the next restart this key already ran on this state. */
async function rememberRecovered(tx: Tx, userId: string, key: string, mark: string): Promise<void> {
  const seen = await tx.doc(RecoveredDoc, userId, null);
  if (seen.marks[key] !== mark) seen.marks[key] = mark;
}

/** Let the next restart take this key up again. */
async function forgetRecovered(tx: Tx, userId: string, key: string): Promise<void> {
  const seen = await tx.doc(RecoveredDoc, userId, null);
  if (key in seen.marks) delete seen.marks[key];
}

/** The negotiation row a turn needs. Null when it cannot be read. */
export interface NegotiationSeat {
  settledAt: string | null;
  awaitingUserId: string | null;
  turnCount: number;
}

/** What the tasks ask the process for. Every call reads Index fresh. */
export interface HostedWork {
  holdsSeat(userId: string): Promise<boolean>;
  activeIntent(userId: string, intentId: string): Promise<Intent | null>;
  /** `steer` hands over what the principal wrote since its last call. */
  runWake(userId: string, intent: Intent, steer: () => string[], signal: AbortSignal): Promise<void>;
  notify(userId: string, intentId: string, text: string): Promise<void>;
  closeInitiation(userId: string, intent: Intent, signal: AbortSignal): Promise<'pending' | 'idle' | 'done'>;
  getNegotiation(userId: string, opportunityId: string): Promise<NegotiationSeat | null>;
  /** What a wake on this intent stands on now (see {@link wakeState}). */
  wakeState(userId: string, intentId: string): Promise<string>;
  /** `turnKey` makes a rerun of the same turn idempotent at Index. */
  runNegotiate(userId: string, intent: Intent, opportunityId: string, turnKey: string, signal: AbortSignal): Promise<NegotiateRun>;
  report(userId: string, intentId: string, opportunityId: string, signal: AbortSignal): Promise<void>;
  morning(userId: string, intent: Intent, since: string | null, signal: AbortSignal): Promise<void>;
  /** Spend the owner's queued paid turns, at most once a UTC day. */
  spend(userId: string): Promise<void>;
  /** When queued paid turns go out without a morning brief: the next one, or null when the morning brief does it. */
  nextSpendAt(now: number): number | null;
  onError(line: string): void;
  verbose(message: string, meta?: Record<string, unknown>): void;
}

/** `round` grows each time a task runs again, since pi refuses a commit that leaves the state as it was. */
type Run = { phase: 'run'; attempt: number; round: number };
type Ended = { status: 'terminal'; outcome: { status: 'completed'; result: null } };
const RUN: Run = { phase: 'run', attempt: 0, round: 0 };
const again = <S extends { round: number }>(state: S): S => ({ ...state, attempt: 0, round: state.round + 1 });
const ENDED: Ended = { status: 'terminal', outcome: { status: 'completed', result: null } };

export interface WakeInput { userId: string; intentId: string }
export interface NegotiateInput { userId: string; intentId: string; opportunityId: string }
export interface SettleInput { userId: string; intentId: string }
export interface ReportInput { userId: string; intentId: string; opportunityId: string }
export interface MorningInput { userId: string; intent: Intent; since: string | null }
export interface SpendInput { userId: string }

/** One task to make sure of. */
export interface Ensure {
  key: string;
  /** A live task under this key runs once more after it finishes. */
  again?: boolean;
  create(tx: Tx): Promise<TaskId>;
}

export const keys = {
  wake: (userId: string, intentId: string) => `wake:${userId}:${intentId}`,
  negotiate: (userId: string, opportunityId: string) => `negotiate:${userId}:${opportunityId}`,
  settle: (userId: string, intentId: string) => `settle:${userId}:${intentId}`,
  report: (userId: string, opportunityId: string) => `report:${userId}:${opportunityId}`,
  morning: (userId: string, intentId: string) => `morning:${userId}:${intentId}`,
  spend: (userId: string) => `spend:${userId}`,
  unread: (userId: string, opportunityId: string) => `${userId}:${opportunityId}`,
  steer: (userId: string, intentId: string) => `${userId}:${intentId}`,
};

/**
 * Make sure a task exists for each key: create the missing ones, and mark
 * live ones to run again when asked. Every task read comes before the first
 * create, as pi requires, so call this once per commit.
 *
 * @returns The task ids by key, and which keys got a new task.
 */
export async function ensure(tx: Tx, wanted: readonly Ensure[]): Promise<{ ids: Record<string, TaskId>; created: string[] }> {
  const state = await tx.doc(HostedDoc);
  const ids: Record<string, TaskId> = {};
  const missing: Ensure[] = [];
  for (const item of wanted) {
    const id = state.live[item.key];
    const task = id === undefined ? undefined : await tx.task(id as unknown as TaskId);
    if (task && task.state.status !== 'terminal' && task.state.status !== 'completing') {
      ids[item.key] = task.id;
      if (item.again) state.again[item.key] = true;
    } else {
      missing.push(item);
    }
  }
  for (const item of missing) {
    const id = await item.create(tx);
    state.live[item.key] = id as unknown as number;
    delete state.again[item.key];
    ids[item.key] = id;
  }
  return { ids, created: missing.map((item) => item.key) };
}

/**
 * Drop live entries whose task is gone or ended without saying so (a task pi
 * ended after too many crashes), so the next ensure creates a fresh one.
 */
export async function forgetDead(tx: Tx): Promise<number> {
  const state = await tx.doc(HostedDoc);
  let dropped = 0;
  for (const [key, id] of Object.entries(state.live)) {
    const task = await tx.task(id as unknown as TaskId);
    if (task && task.state.status !== 'terminal') continue;
    delete state.live[key];
    delete state.again[key];
    dropped++;
  }
  return dropped;
}

const top = { ownership: { kind: 'conversation' as const }, background: true };

/**
 * The hosted task kinds, bound to the process that works them.
 *
 * @param work - Index reads and agent runs.
 * @param steer - What owners wrote to a running wake, by {@link keys.steer}; in memory, since a restarted wake reads the conversation anyway.
 */
export function hostedTasks(work: HostedWork, steer: Map<string, string[]>) {
  /**
   * End a task, or run it again when it was asked to while it ran.
   *
   * @param also - More changes for the same commit; it may call {@link ensure} once.
   * @param more - Whether something in this process still owes a run.
   */
  const finish = <I, S extends { phase: string; round: number }>(
    runtime: TaskRuntime<I, S, null, object>,
    key: string,
    restart: (current: S) => S,
    also?: (tx: Tx) => Promise<void>,
    more?: () => boolean,
  ) => runtime.commit(async (tx, current) => {
    if (also) await also(tx);
    const state = await tx.doc(HostedDoc);
    if (state.again[key] || more?.()) {
      delete state.again[key];
      return { status: 'running' as const, checkpoint: restart(current.state.checkpoint) };
    }
    delete state.live[key];
    return ENDED;
  }, ctx);

  const aborted = <I, S extends { phase: string }>(runtime: TaskRuntime<I, S, null, object>, key: string) =>
    runtime.commit(async (tx) => {
      const state = await tx.doc(HostedDoc);
      delete state.live[key];
      delete state.again[key];
      return { status: 'terminal' as const, outcome: { status: 'aborted' as const } };
    }, ctx);

  /**
   * Run `body`, reporting a failure instead of faulting the task. A close is
   * not a failure: rethrown, so pi leaves the phase to run again on reopen.
   *
   * @returns Whether it threw.
   */
  const guarded = async (runtime: { signal: AbortSignal }, label: string, body: () => Promise<void>): Promise<boolean> => {
    try {
      await body();
      return false;
    } catch (error) {
      if (runtime.signal.aborted) throw error;
      work.onError(describeFailure(label, error));
      return true;
    }
  };

  const Wake = defineTask<WakeInput, Run, null>({
    name: 'index.hosted.wake',
    version: 1,
    initial: () => RUN,
    phases: {
      run: async (task, runtime) => {
        const { userId, intentId } = task.input;
        const key = keys.wake(userId, intentId);
        const inbox = keys.steer(userId, intentId);
        const attempt = task.state.checkpoint.attempt;
        // This wake reads every stall standing on the intent, so none of them is a reason to wake again.
        await runtime.commit(async (tx) => {
          const state = await tx.doc(HostedDoc);
          for (const [stall, intent] of Object.entries(state.unread)) {
            if (intent === intentId && stall.startsWith(`${userId}:`)) delete state.unread[stall];
          }
          return undefined;
        }, ctx);
        let reached = false;
        const failed = await guarded(runtime, 'Hosted wake failed', async () => {
          if (!await work.holdsSeat(userId)) return;
          const intent = await work.activeIntent(userId, intentId);
          if (!intent) return;
          reached = true;
          await work.runWake(userId, intent, () => steer.get(inbox)?.splice(0) ?? [], runtime.signal);
        });
        if (failed) {
          const next = attempt + 1;
          if (next > WAKE_RETRIES) {
            await guarded(runtime, 'Hosted notify failed', () => work.notify(userId, intentId, "Couldn't finish. I'll try again on your next message."));
            steer.delete(inbox);
            return finish(runtime, key, again, (tx) => forgetRecovered(tx, userId, key));
          }
          const delay = WAKE_RETRY_MS * next;
          work.verbose('Hosted wake retry scheduled', { intentId, attempt: next });
          await guarded(runtime, 'Hosted notify failed', () => work.notify(userId, intentId, `Something went wrong, retrying in ${delay / 1000}s.`));
          return runtime.sleepUntil(runtime.now() + delay, { ...task.state.checkpoint, attempt: next }, ctx);
        }
        // A message no step read, because the wake was done with its last one, gets a run of its own.
        // What this wake left standing is what a restart would wake on again.
        const stood = reached ? await work.wakeState(userId, intentId).catch(() => null) : null;
        const mark = stood === null ? null : recoveryMark(runtime.now(), stood);
        return finish(runtime, key, again, (tx) => mark === null ? forgetRecovered(tx, userId, key) : rememberRecovered(tx, userId, key, mark), () => {
          const unread = (steer.get(inbox)?.length ?? 0) > 0;
          if (!unread) steer.delete(inbox);
          return unread;
        });
      },
    },
    abort: (task, runtime) => {
      steer.delete(keys.steer(task.input.userId, task.input.intentId));
      return aborted(runtime, keys.wake(task.input.userId, task.input.intentId));
    },
  });

  const wake = (userId: string, intentId: string, again = true): Ensure => ({
    key: keys.wake(userId, intentId),
    again,
    create: (tx) => tx.createTask(Wake, { userId, intentId }, top),
  });

  const Settle = defineTask<SettleInput, Run, null>({
    name: 'index.hosted.settle',
    version: 1,
    initial: () => RUN,
    phases: {
      run: async (task, runtime) => {
        const { userId, intentId } = task.input;
        let status = null as 'pending' | 'idle' | 'done' | null;
        await guarded(runtime, 'Negotiation summary failed', async () => {
          if (!await work.holdsSeat(userId)) return;
          const intent = await work.activeIntent(userId, intentId);
          if (!intent) return;
          status = await work.closeInitiation(userId, intent, runtime.signal);
        });
        return finish(runtime, keys.settle(userId, intentId), again, async (tx) => {
          const state = await tx.doc(HostedDoc);
          const unread = Object.entries(state.unread).some(([stall, intent]) => intent === intentId && stall.startsWith(`${userId}:`));
          if (status === 'done' || (status === 'idle' && unread)) await ensure(tx, [wake(userId, intentId)]);
        });
      },
    },
    abort: (task, runtime) => aborted(runtime, keys.settle(task.input.userId, task.input.intentId)),
  });

  const settle = (userId: string, intentId: string): Ensure => ({
    key: keys.settle(userId, intentId),
    again: true,
    create: (tx) => tx.createTask(Settle, { userId, intentId }, top),
  });

  /**
   * Work one negotiation. A stall stands on the conversation and is recorded
   * as unread; waking on it is the summary check's call, not this run's.
   */
  const Negotiate = defineTask<NegotiateInput, Run, null>({
    name: 'index.hosted.negotiate',
    version: 1,
    initial: () => RUN,
    phases: {
      run: async (task, runtime) => {
        const { userId, intentId, opportunityId } = task.input;
        const stall = keys.unread(userId, opportunityId);
        let outcome = 'none' as 'none' | 'turn' | 'held' | 'stall' | 'failed';
        let turnCount = 0;
        await guarded(runtime, 'Hosted negotiation failed', async () => {
          if (!await work.holdsSeat(userId)) return;
          const intent = await work.activeIntent(userId, intentId);
          if (!intent) return;
          // A turn that hit the limit without settling still reaches here with nobody awaiting.
          const record = await work.getNegotiation(userId, opportunityId);
          if (!record || record.settledAt || record.awaitingUserId !== userId) return;
          turnCount = record.turnCount;
          outcome = 'failed';
          const result = await work.runNegotiate(userId, intent, opportunityId, `${runtime.taskId}`, runtime.signal);
          outcome = 'turn' in result ? 'turn' : 'held' in result ? 'held' : 'stall';
        });
        const ran = outcome;
        const key = keys.negotiate(userId, opportunityId);
        return finish(runtime, key, again, async (tx) => {
          if (ran === 'none' || ran === 'failed') await forgetRecovered(tx, userId, key);
          // Held or stalled at this turn: a restart that finds it still here has nothing new to run.
          if (ran === 'held' || ran === 'stall') await rememberRecovered(tx, userId, key, recoveryMark(runtime.now(), `${turnCount}`));
          const state = await tx.doc(HostedDoc);
          if (ran === 'turn') delete state.unread[stall];
          if (ran === 'stall') state.unread[stall] = intentId;
          // Not this seat's turn, or already settled: there is nothing to summarize.
          if (ran !== 'none') await ensure(tx, [settle(userId, intentId)]);
        });
      },
    },
    abort: (task, runtime) => aborted(runtime, keys.negotiate(task.input.userId, task.input.opportunityId)),
  });

  const negotiate = (userId: string, intentId: string, opportunityId: string): Ensure => ({
    key: keys.negotiate(userId, opportunityId),
    create: (tx) => tx.createTask(Negotiate, { userId, intentId, opportunityId }, top),
  });

  const Report = defineTask<ReportInput, Run, null>({
    name: 'index.hosted.report',
    version: 1,
    initial: () => RUN,
    phases: {
      run: async (task, runtime) => {
        const { userId, intentId, opportunityId } = task.input;
        await guarded(runtime, 'Introducer report failed', () => work.report(userId, intentId, opportunityId, runtime.signal));
        return finish(runtime, keys.report(userId, opportunityId), again);
      },
    },
    abort: (task, runtime) => aborted(runtime, keys.report(task.input.userId, task.input.opportunityId)),
  });

  const report = (userId: string, intentId: string, opportunityId: string): Ensure => ({
    key: keys.report(userId, opportunityId),
    create: (tx) => tx.createTask(Report, { userId, intentId, opportunityId }, top),
  });

  const Morning = defineTask<MorningInput, Run, null>({
    name: 'index.hosted.morning',
    version: 1,
    initial: () => RUN,
    phases: {
      run: async (task, runtime) => {
        const { userId, intent, since } = task.input;
        await guarded(runtime, 'Morning intent failed', () => work.morning(userId, intent, since, runtime.signal));
        return finish(runtime, keys.morning(userId, intent.id), again);
      },
    },
    abort: (task, runtime) => aborted(runtime, keys.morning(task.input.userId, task.input.intent.id)),
  });

  const morning = (userId: string, intent: Intent, since: string | null): Ensure => ({
    key: keys.morning(userId, intent.id),
    create: (tx) => tx.createTask(Morning, { userId, intent, since }, top),
  });

  type SpendState = { phase: 'wait'; round: number } | { phase: 'spend'; round: number };
  const waitAgain = (state: SpendState): SpendState => ({ phase: 'wait', round: state.round + 1 });
  /** Queued paid turns, spent each morning when no morning brief does it. */
  const Spend = defineTask<SpendInput, SpendState, null>({
    name: 'index.hosted.spend',
    version: 1,
    initial: () => ({ phase: 'wait', round: 0 }),
    phases: {
      wait: async (task, runtime) => {
        const at = work.nextSpendAt(runtime.now());
        if (at === null) return finish(runtime, keys.spend(task.input.userId), waitAgain);
        return runtime.sleepUntil(at, { phase: 'spend', round: task.state.checkpoint.round }, ctx);
      },
      spend: async (task, runtime) => {
        const { userId } = task.input;
        await guarded(runtime, 'Queued spend failed', () => work.spend(userId));
        let left = false;
        await runtime.commit(async (tx) => {
          left = Object.keys((await tx.doc(QueueDoc, userId, null)).turns).length > 0;
          return undefined;
        }, ctx);
        if (left) return runtime.commit((_tx, current) => ({ status: 'running' as const, checkpoint: waitAgain(current.state.checkpoint) }), ctx);
        return finish(runtime, keys.spend(userId), waitAgain);
      },
    },
    abort: (task, runtime) => aborted(runtime, keys.spend(task.input.userId)),
  });

  const spend = (userId: string): Ensure => ({
    key: keys.spend(userId),
    create: (tx) => tx.createTask(Spend, { userId }, top),
  });

  return {
    tasks: [Wake, Negotiate, Settle, Report, Morning, Spend],
    wake,
    negotiate,
    settle,
    report,
    morning,
    spend,
  };
}
