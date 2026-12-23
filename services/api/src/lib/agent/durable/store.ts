/**
 * The hosted negotiator's durable store: one pi-durable Harness on Index's
 * Postgres (schema `pi_durable`), reopened when its connection fails.
 *
 * Every scheduled piece of hosted work is a pi task in here, so a deploy or a
 * crash pauses it rather than losing it: the next process resumes each task
 * from its last committed phase.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { Harness, type Registry, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { openPiStorage, type PiStorage } from '@indexnetwork/pi-durable-postgres';

import { log } from '../../log';

const logger = log.agent.from('DurableStore');

/** Every pi call takes a context; this process has one, with no deadline. */
export const ctx = BACKGROUND_CONTEXT;

/** Backoff for reopening after a failed connection: doubles from here. */
const REOPEN_MIN_MS = 2_000;
const REOPEN_MAX_MS = 60_000;

type Root = Awaited<ReturnType<Harness['root']>>;

interface Open {
  harness: Harness;
  root: Root;
  pi: PiStorage;
}

export interface DurableStoreOptions {
  /** The app's Postgres URL; a Neon pooler host is swapped for its direct endpoint. */
  url: string;
  /** Which deployment owns the schema; another one's state is dropped on open. */
  environment: string;
  /** Default `pi_durable`, the hosted agents' schema. Another process keeps its own. */
  schema?: string;
  /** How long {@link DurableStore.start} waits for the schema's current owner. `Infinity` stands by until it lets go. */
  lockWaitMs?: number;
  registry: Registry;
  /** A task that faulted, or code of ours that threw inside pi. */
  onReport: (error: unknown, detail: Record<string, unknown>) => void;
  /** Runs after each (re)open, before work resumes: the place to repair state a faulted task left. */
  onOpen?: () => Promise<void>;
}

/** One Harness at a time, reopened after a storage failure until {@link close}. */
export class DurableStore {
  private current?: Promise<Open>;
  private closing = false;
  /** Whether this process has owned the schema yet; one standing by has nothing to release. */
  private owned = false;

  constructor(private readonly options: DurableStoreOptions) {}

  /** Open storage (waiting for the process a deploy replaces to let go) and resume every task. */
  async start(): Promise<void> {
    this.current = this.open();
    await this.current;
  }

  /**
   * One atomic change, on the root conversation every hosted task belongs to.
   *
   * @param change - Reads and writes; throwing stores nothing.
   */
  async commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T> {
    if (!this.current) throw new Error('Durable store not started');
    const { root } = await this.current;
    return root.commit(change, ctx);
  }

  /** @returns Once the task has ended, however it ended. */
  async wait(id: TaskId): Promise<void> {
    if (!this.current) throw new Error('Durable store not started');
    const { harness } = await this.current;
    await harness.waitForTask(id, ctx);
  }

  /** Stop scheduling, let running phases see their signal abort, and release the schema. */
  async close(): Promise<void> {
    this.closing = true;
    if (!this.owned) return;
    const open = await this.current?.catch(() => undefined);
    if (!open) return;
    await open.harness.close(ctx).catch((error: unknown) => { logger.warn('Harness close failed', { error: describe(error) }); });
    await open.pi.storage.close(ctx).catch((error: unknown) => { logger.warn('Storage close failed', { error: describe(error) }); });
  }

  private async open(): Promise<Open> {
    const pi = await openPiStorage({
      url: this.options.url,
      environment: this.options.environment,
      ...(this.options.schema ? { schema: this.options.schema } : {}),
      ...(this.options.lockWaitMs !== undefined ? { lockWaitMs: this.options.lockWaitMs } : {}),
      log: (line, meta) => { logger.info(line, meta); },
    });
    // Closed while standing by: let go of what was just claimed.
    if (this.closing) {
      await pi.storage.close(ctx).catch(() => {});
      throw new Error('Durable store closed');
    }
    this.owned = true;
    const harness = await Harness.open(pi.storage, {
      models: createModels(),
      registry: this.options.registry,
      onReport: (report) => {
        const { error, ...detail } = report as { error: unknown } & Record<string, unknown>;
        this.options.onReport(error, detail);
      },
    }, ctx);
    const root = await harness.root(ctx);
    const open = { harness, root, pi };
    void harness.closed.then((end) => {
      if (this.closing || end.kind === 'closed') return;
      logger.error('Durable store failed; reopening', { error: describe(end.error) });
      void pi.storage.close(ctx).catch(() => {});
      this.current = this.reopen();
    });
    if (this.options.onOpen) {
      this.current = Promise.resolve(open);
      await this.options.onOpen();
    }
    harness.resume();
    return open;
  }

  /** Retry {@link open} with backoff; callers of {@link commit} wait on it meanwhile. */
  private async reopen(): Promise<Open> {
    for (let delay = REOPEN_MIN_MS; ; delay = Math.min(delay * 2, REOPEN_MAX_MS)) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (this.closing) throw new Error('Durable store closed');
      try {
        return await this.open();
      } catch (error) {
        logger.error('Durable store reopen failed', { error: describe(error), retryMs: delay });
      }
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
