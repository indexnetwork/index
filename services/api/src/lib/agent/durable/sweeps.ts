/**
 * Timed background passes as pi-durable tasks.
 *
 * A sweep is work no event announces: something that becomes due with time
 * (an opportunity going stale, a question left unanswered) or a pass that
 * polls (the introducer). Each sweep is one task that sleeps until its next
 * run, runs, and sleeps again, in whichever process owns the durable store.
 * So it runs once however many replicas there are, a run a deploy cut off
 * runs again on the next process, and a run missed while nobody owned the
 * store runs as soon as somebody does. A sweep's own state (a cursor) lives
 * in a document and survives restarts.
 */
import { defineDoc, defineDocFamily, defineTask, type JsonObject, type TaskId, type Tx } from '@earendil-works/pi-durable';

import { describeFailure } from '../failure-line';

import { ctx } from './store';

/** One timed pass. */
export interface Sweep {
  /** How long from the start of one run to the start of the next. */
  everyMs: number;
  /**
   * One pass. Throwing is logged; the next run comes on time.
   *
   * @param run - The phase's abort signal, and this sweep's saved state.
   */
  run(run: SweepRun): Promise<void>;
}

export interface SweepRun {
  signal: AbortSignal;
  /** What the last run saved, or `{}`. */
  state: JsonObject;
  /** Save state for the next run. Stored once the pass ends, so a pass cut off resaves nothing. */
  save(state: JsonObject): void;
}

interface SweepsState extends JsonObject {
  /** The live task for each sweep name. */
  live: Record<string, number>;
}

const SweepsDoc = defineDoc<SweepsState>({
  kind: 'index.sweeps',
  version: 1,
  scope: 'session',
  initial: () => ({ live: {} }),
  checkpointWhen: () => true,
});

/** Each sweep's saved state, by name. */
const SweepStateDoc = defineDocFamily<{ state: JsonObject }, null>({
  family: true,
  kind: 'index.sweep.state',
  version: 1,
  scope: 'session',
  initial: () => ({ state: {} }),
  checkpointWhen: () => true,
});

type SweepState =
  | { phase: 'wait'; round: number; at: number }
  | { phase: 'run'; round: number; at: number };

const top = { ownership: { kind: 'conversation' as const }, background: true };

/**
 * The sweep task kind, bound to this process's sweeps.
 *
 * @param sweeps - Every sweep this process runs, by name. A task whose name is gone ends.
 * @param onError - Where a failed run is reported.
 * @returns The task kind to install, and `ensureAll` to make sure each sweep has its task.
 */
export function sweepTasks(sweeps: Record<string, Sweep>, onError: (line: string) => void) {
  const end = (tx: Tx, name: string) => tx.doc(SweepsDoc).then((doc) => { delete doc.live[name]; });

  const Sweep = defineTask<{ name: string }, SweepState, null>({
    name: 'index.sweep',
    version: 1,
    initial: () => ({ phase: 'run', round: 0, at: 0 }),
    phases: {
      wait: async (task, runtime) => {
        const { round, at } = task.state.checkpoint;
        return runtime.sleepUntil(at, { phase: 'run', round, at }, ctx);
      },
      run: async (task, runtime) => {
        const { name } = task.input;
        const sweep = sweeps[name];
        if (!sweep) {
          return runtime.commit(async (tx) => {
            await end(tx, name);
            return { status: 'terminal' as const, outcome: { status: 'completed' as const, result: null } };
          }, ctx);
        }
        const started = runtime.now();
        let state: JsonObject = {};
        await runtime.commit(async (tx) => {
          // A plain copy: the document is a live view that ends with the commit.
          state = JSON.parse(JSON.stringify((await tx.doc(SweepStateDoc, name, null)).state)) as JsonObject;
          return undefined;
        }, ctx);
        let saved: JsonObject | undefined;
        try {
          await sweep.run({ signal: runtime.signal, state, save: (next) => { saved = next; } });
        } catch (error) {
          // A close is not a failure: pi runs this phase again on the next process.
          if (runtime.signal.aborted) throw error;
          onError(describeFailure(`Sweep ${name} failed`, error));
        }
        // A run that took longer than the interval starts the next one right away.
        const next = Math.max(started + sweep.everyMs, runtime.now());
        return runtime.commit(async (tx, current) => {
          if (saved) (await tx.doc(SweepStateDoc, name, null)).state = saved;
          return { status: 'running' as const, checkpoint: { phase: 'wait' as const, round: current.state.checkpoint.round + 1, at: next } };
        }, ctx);
      },
    },
    abort: (task, runtime) => runtime.commit(async (tx) => {
      await end(tx, task.input.name);
      return { status: 'terminal' as const, outcome: { status: 'aborted' as const } };
    }, ctx),
  });

  /**
   * Give each sweep a live task, replacing one that ended. Every task read
   * comes before the first create, as pi requires.
   *
   * @returns The names that got a new task.
   */
  const ensureAll = async (tx: Tx): Promise<string[]> => {
    const doc = await tx.doc(SweepsDoc);
    const missing: string[] = [];
    for (const name of Object.keys(sweeps)) {
      const id = doc.live[name];
      const task = id === undefined ? undefined : await tx.task(id as unknown as TaskId);
      if (!task || task.state.status === 'terminal' || task.state.status === 'completing') missing.push(name);
    }
    for (const name of missing) {
      doc.live[name] = await tx.createTask(Sweep, { name }, top) as unknown as number;
    }
    return missing;
  };

  return { tasks: [Sweep], ensureAll };
}
