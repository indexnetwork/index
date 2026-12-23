/**
 * Event-driven background steps as pi-durable tasks.
 *
 * A step is work an event announces: something happened (an intent was
 * written, an opportunity moved) and the step does what follows from it.
 * Each step is one task that sleeps until it is kicked, runs, and sleeps
 * again, in whichever process owns the durable store. There is no clock: a
 * step only sets a timer when its own run says work is left that time will
 * free (a backoff, a daily cap), and a kick still wakes it before then.
 *
 * A kick that comes while the step runs makes it run once more right after,
 * since the run may have read the data before the event wrote it. Many kicks
 * while it sleeps or runs come to one more run.
 *
 * How a kick finds the task: the task's checkpoint holds a round, and it
 * sleeps on the signal key of that round. A run at round N sleeps on key N
 * when it ends; a kick during the run is delivered to key N, so that sleep
 * wakes at once. Waking moves to round N + 1 before the next run reads
 * anything, so a kick after that is held for the following sleep.
 */
import { defineDoc, defineDocFamily, defineSignal, defineTask, type JsonObject, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { bool } from '@earendil-works/pi-schema';

import { describeFailure } from '../failure-line';

import { ctx } from './store';
import type { SweepRun } from './sweeps';

/** What a step's run asks for next. */
export interface StepNext {
  /** More is due now (a full batch): run again at once. */
  again?: boolean;
  /** Work is left that only time frees: run again then, unless a kick comes first. */
  retryInMs?: number;
}

/** One event-driven step. */
export interface Step {
  /**
   * One pass over what is due. Throwing is logged and retried after ten minutes.
   *
   * @param run - Aborted when the owning process closes (the pass runs again on the next one); the step's saved state.
   */
  run(run: SweepRun): Promise<StepNext | void>;
}

/** After a failed pass. */
const FAILURE_RETRY_MS = 10 * 60_000;
/**
 * Each round leaves a small signal record on its task. After this many the
 * task hands over to a fresh one, so no task grows without end.
 */
const ROUNDS_PER_TASK = 500;

interface StepsState extends JsonObject {
  /** The live task for each step name. */
  live: Record<string, number>;
}

const StepsDoc = defineDoc<StepsState>({
  kind: 'index.steps',
  version: 1,
  scope: 'session',
  initial: () => ({ live: {} }),
  checkpointWhen: () => true,
});

/** Each step's saved state, by name. */
const StepStateDoc = defineDocFamily<{ state: JsonObject }, null>({
  family: true,
  kind: 'index.step.state',
  version: 1,
  scope: 'session',
  initial: () => ({ state: {} }),
  checkpointWhen: () => true,
});

const Kick = defineSignal({ name: 'index.step.kick', version: 1, schema: bool() });

type StepState =
  | { phase: 'take'; round: number }
  | { phase: 'run'; round: number };

const top = { ownership: { kind: 'conversation' as const }, background: true };
const keyOf = (round: number) => `round-${round}`;

/**
 * The step task kind, bound to this process's steps.
 *
 * @param steps - Every step this process runs, by name. A task whose name is gone ends.
 * @param onError - Where a failed pass is reported.
 * @returns The task kind to install, `ensureAll` to give each step a task, and `kick` to wake one.
 */
export function stepTasks(steps: Record<string, Step>, onError: (line: string) => void) {
  const Step = defineTask<{ name: string }, StepState, null>({
    name: 'index.step',
    version: 1,
    // A new task runs once at the start: whatever came due while nobody watched.
    initial: () => ({ phase: 'run', round: 0 }),
    phases: {
      take: async (task, runtime) => {
        const { round } = task.state.checkpoint;
        await runtime.commit(() => ({ status: 'running' as const, checkpoint: { phase: 'run' as const, round: round + 1 } }), ctx);
      },
      run: async (task, runtime) => {
        const { name } = task.input;
        const { round } = task.state.checkpoint;
        const step = steps[name];
        if (!step) {
          return runtime.commit(async (tx) => {
            const doc = await tx.doc(StepsDoc);
            if (doc.live[name] === (task.id as unknown as number)) delete doc.live[name];
            return { status: 'terminal' as const, outcome: { status: 'completed' as const, result: null } };
          }, ctx);
        }
        let state: JsonObject = {};
        await runtime.commit(async (tx) => {
          // A plain copy: the document is a live view that ends with the commit.
          state = JSON.parse(JSON.stringify((await tx.doc(StepStateDoc, name, null)).state)) as JsonObject;
          return undefined;
        }, ctx);
        let saved: JsonObject | undefined;
        const save = async (tx: Tx) => { if (saved) (await tx.doc(StepStateDoc, name, null)).state = saved; };
        let next: StepNext;
        try {
          next = (await step.run({ signal: runtime.signal, state, save: (value) => { saved = value; } })) ?? {};
        } catch (error) {
          // A close is not a failure: pi runs this phase again on the next process.
          if (runtime.signal.aborted) throw error;
          onError(describeFailure(`Step ${name} failed`, error));
          next = { retryInMs: FAILURE_RETRY_MS };
        }
        if (round >= ROUNDS_PER_TASK) {
          // Hand over to a fresh task, which starts with a run of its own.
          return runtime.commit(async (tx) => {
            await save(tx);
            const doc = await tx.doc(StepsDoc);
            doc.live[name] = await tx.createTask(Step, { name }, top) as unknown as number;
            return { status: 'terminal' as const, outcome: { status: 'completed' as const, result: null } };
          }, ctx);
        }
        if (next.again) {
          return runtime.commit(async (tx) => {
            await save(tx);
            return { status: 'running' as const, checkpoint: { phase: 'run' as const, round: round + 1 } };
          }, ctx);
        }
        const until = next.retryInMs === undefined ? undefined : runtime.now() + next.retryInMs;
        return runtime.commit(async (tx) => {
          await save(tx);
          return {
            status: 'sleeping' as const,
            checkpoint: { phase: 'take' as const, round },
            signals: [Kick.key(keyOf(round))],
            ...(until === undefined ? {} : { until }),
          };
        }, ctx);
      },
    },
    abort: (task, runtime) => runtime.commit(async (tx) => {
      const doc = await tx.doc(StepsDoc);
      if (doc.live[task.input.name] === (task.id as unknown as number)) delete doc.live[task.input.name];
      return { status: 'terminal' as const, outcome: { status: 'aborted' as const } };
    }, ctx),
  });

  const live = async (tx: Tx, name: string) => {
    const doc = await tx.doc(StepsDoc);
    const id = doc.live[name];
    const task = id === undefined ? undefined : await tx.task(id as unknown as TaskId);
    const ended = !task || task.state.status === 'terminal' || task.state.status === 'completing';
    return { doc, id, task: ended ? undefined : task };
  };

  /**
   * Give each step a live task, replacing one that ended. Every task read
   * comes before the first create, as pi requires.
   *
   * @returns The names that got a new task (each runs once now).
   */
  const ensureAll = async (tx: Tx): Promise<string[]> => {
    const doc = await tx.doc(StepsDoc);
    const missing: string[] = [];
    for (const name of Object.keys(steps)) {
      if (!(await live(tx, name)).task) missing.push(name);
    }
    for (const name of missing) {
      doc.live[name] = await tx.createTask(Step, { name }, top) as unknown as number;
    }
    return missing;
  };

  /**
   * Wake one step: it runs now, or once more after the run in progress. One
   * kick per commit, since a delivery reads its task and pi allows no read
   * after a write.
   */
  const kick = async (tx: Tx, name: string): Promise<void> => {
    if (!steps[name]) return;
    const { doc, id, task } = await live(tx, name);
    if (!task) {
      doc.live[name] = await tx.createTask(Step, { name }, top) as unknown as number;
      return;
    }
    const checkpoint = (task.state as { checkpoint?: StepState }).checkpoint;
    if (!checkpoint) return;
    // Taken a wake already, or delivered before: either way the next run reads what the kick is about.
    await tx.signal(id as unknown as TaskId, Kick, keyOf(checkpoint.round), true);
  };

  return { tasks: [Step], ensureAll, kick };
}
