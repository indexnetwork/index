import { negotiationScope, opportunityFromScope } from '@indexnetwork/client';
/**
 * One intent's agent. It works the intent for an owner who bound no external
 * negotiator, and reports to their personal agent; it never talks to them.
 *
 * A wake happens because something changed, and once each local morning.
 * A negotiator runs because a decision authorised it. The reasoning is
 * `@indexnetwork/agent`, reached through
 * {@link HostedIndex}, so a hosted seat runs exactly the code an external
 * runner would without a request leaving this process.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { createRegistry, defineExtension, type JsonObject } from '@earendil-works/pi-durable';
import * as Sentry from '@sentry/bun';

import { closeInitiation, createBudgetPlanner, createPacer, encodeActions, expireUnanswered, inboxFull, owedWork, runMorning, runNegotiate, runReport, runWake, type Decide, type BudgetPlanner, type Intent, type Model, type Pacer, type QueuedTurn, type QueueStore, type WaitingStore, type WaitingTurn } from '@indexnetwork/agent';

import { AgentDatabaseAdapter } from '../../adapters/agent.database.adapter';
import { AgentSessionDatabaseAdapter } from '../../adapters/agent-session.database.adapter';
import { listOwnersWithHeldOpenings } from '../../adapters/negotiation.database.adapter';
import { isDormant } from '../../adapters/dormancy.database.adapter';
import { isProfileHeld } from '../../adapters/profile-hold.database.adapter';
import { QuestionGroupsDatabaseAdapter } from '../../adapters/question-groups.database.adapter';
import { createRedisClient } from '../../adapters/cache.adapter';
import { budgetEnabled, pacingEnabled } from '../../services/agent-budget.service';
import { intentService } from '../../services/intent.service';
import { introducerService } from '../../services/introducer.service';
import { log } from '../log';
import { ackPendingUserEvents, ackUserEvent, ensureUserEventGroup, readUserEventGroup, scanUserEventStreams, skipUserEventGroupToTail, type UserEventRecord } from '../user-events';

import { HostedIndex } from './hosted.index';
import { DurableStore } from './durable/store';
import { sweepTasks, type Sweep } from './durable/sweeps';
import { CursorDoc, ensure, forgetDead, HostedDoc, hostedTasks, keys, QueueDoc, RecoveredDoc, recoveryMark, WaitingDoc, wakeState, type Ensure, type HostedWork } from './durable/tasks';
import { networkedIntentIds } from './morning.store';

const logger = log.agent.from('IntentAgent');

/** Redis holds this group's offset, so every wake is handled by exactly one replica. */
const WAKE_GROUP = 'hosted-negotiator';
/** Short enough that an owner's first-ever stream is picked up by the next scan. */
const WAKE_BLOCK_MS = 2000;
/** How long a question waits on its owner, from when they were shown it, before the agent decides without it. */
const QUESTION_TTL_HOURS = 72;
/** How often unanswered questions are checked for their time running out. */
const QUESTION_SWEEP_MS = 15 * 60_000;
/** How often free proposal slots are handed to held openings. */
const REFILL_SWEEP_MS = 10 * 60_000;
/** Each released negotiation is a model run, so a backlog drains over several sweeps. */
const QUESTION_SWEEP_INTENTS = 20;
/** Queued paid turns go out at this UTC hour when no morning brief carries them. */
const SPEND_HOUR_UTC = 8;

/** @returns Whether Redis stream entry `a` comes after `b` (`ms-seq`, both parts numeric). */
function after(a: string, b: string): boolean {
  const [am = 0, as = 0] = a.split('-').map(Number);
  const [bm = 0, bs = 0] = b.split('-').map(Number);
  return am !== bm ? am > bm : as > bs;
}

/** @returns A plain copy of a value read inside a commit, safe to use after it. */
function plain<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface IntentAgentOptions {
  /** The app's Postgres URL; pi swaps a Neon pooler host for its direct endpoint. */
  databaseUrl: string;
  /** Which deployment owns the durable schema (`main`, `dev`, `local`). */
  environment: string;
  /** Whether a morning brief runs; without one, queued paid turns go out at 08:00 UTC. */
  morningBrief: boolean;
  /** More timed passes for this process's durable store to run, by name (the morning brief's tick). */
  sweeps?: Record<string, Sweep>;
}

/** One frame as this host reads it; every other field is somebody else's business. */
interface WakeFrame {
  type?: string;
  data?: { intentId?: string | null; scopeId?: string; opportunityId?: string; status?: string; questionId?: string | null; text?: string };
}

/**
 * Runs brief, wake and negotiate for owners who left the seat to Index. Every
 * piece of scheduled work is a durable task (see `durable/tasks.ts`), so a
 * deploy pauses it instead of dropping it.
 */
export class IntentAgent {
  private readonly registry = new AgentDatabaseAdapter();
  private readonly store: DurableStore;
  private readonly hosted: ReturnType<typeof hostedTasks>;
  /** What owners wrote to a running wake, until a step of it reads it. */
  private readonly steer = new Map<string, string[]>();
  private readonly joined = new Set<string>();
  /** Owners whose seat an external negotiator holds, so this host leaves their stream unread. */
  private readonly aside = new Set<string>();
  /** Owners whose owed work is being recovered, one at a time. */
  private recovery: Promise<void> = Promise.resolve();
  /** Owners whose held openings are being matched to free proposal slots, one pass at a time. */
  private readonly refilling = new Set<string>();
  private abort = new AbortController();
  private reader?: ReturnType<typeof createRedisClient>;
  private running = false;

  /** Collects each owner's paid turns and spends them best-first each morning, when Index charges for them. */
  private readonly planner?: BudgetPlanner;
  /** Under pacing, in place of the planner: the agent decides when each accept goes out, from its owner's engagement. */
  private readonly pacer?: Pacer;
  /** Owners whose waiting accepts are being looked at again, one pass at a time. */
  private readonly relooking = new Set<string>();

  constructor(private readonly model: Model, private readonly decide: Decide | undefined, private readonly options: IntentAgentOptions) {
    const work: HostedWork = {
      holdsSeat: (userId) => this.holdsSeat(userId),
      activeIntent: (userId, intentId) => this.activeIntent(userId, intentId),
      runWake: async (userId, intent, steer, signal) => {
        // Each opportunity opens the moment its own decision is published, so the first turns go out while the wake is still thinking.
        await runWake(new HostedIndex(userId), intent, {
          ...this.runtime(signal),
          steer,
          onNegotiate: (opportunityId) => this.enqueue([this.hosted.negotiate(userId, intent.id, opportunityId)]),
        });
      },
      notify: (userId, intentId, text) => new HostedIndex(userId).sendPrincipal(intentId, encodeActions([{ type: 'progress', text }], { counterparts: new Map() })),
      closeInitiation: (userId, intent, signal) => closeInitiation(new HostedIndex(userId), intent, this.runtime(signal)),
      getNegotiation: async (userId, opportunityId) => {
        const record = await new HostedIndex(userId).getNegotiation(opportunityId).catch(() => null);
        if (!record) return null;
        return { settledAt: record.settledAt, awaitingUserId: record.awaitingUserId, turnCount: record.turnCount };
      },
      wakeState: async (userId, intentId) => wakeState((await new HostedIndex(userId).listNegotiations())
        .filter((negotiation) => negotiationScope(negotiation.intentId, negotiation.opportunityId) === intentId)),
      runNegotiate: (userId, intent, opportunityId, turnKey, signal) =>
        runNegotiate(new HostedIndex(userId), opportunityId, intent, { ...this.runtime(signal), turnKey }),
      report: (userId, intentId, opportunityId, signal) => this.report(userId, intentId, opportunityId, signal),
      morning: (userId, intent, since, signal) => this.morning(userId, intent, since, signal),
      spend: (userId) => this.spendQueued(userId),
      nextSpendAt: (now) => {
        if (this.options.morningBrief || !this.planner) return null;
        const at = new Date(now);
        at.setUTCHours(SPEND_HOUR_UTC, 0, 0, 0);
        if (at.getTime() <= now) at.setUTCDate(at.getUTCDate() + 1);
        return at.getTime();
      },
      onError: (line) => {
        const detail = line.includes(': ') ? line.slice(line.indexOf(': ') + 2) : line;
        logger.error(line, { error: detail });
      },
      verbose: (message, meta) => { logger.verbose(message, meta); },
    };
    this.hosted = hostedTasks(work, this.steer);
    // Timed passes run as durable tasks too, so they run in this one process and pick up after a deploy.
    const sweeps = sweepTasks({
      questions: { everyMs: QUESTION_SWEEP_MS, run: () => this.expireQuestions() },
      refill: { everyMs: REFILL_SWEEP_MS, run: () => this.refillAll() },
      ...options.sweeps,
    }, (line) => { work.onError(line); });
    const registry = createRegistry();
    registry.install(defineExtension({ name: 'index-hosted', tasks: [...this.hosted.tasks, ...sweeps.tasks] }));
    this.store = new DurableStore({
      url: options.databaseUrl,
      environment: options.environment,
      registry,
      onReport: (error, detail) => {
        logger.error('Durable task report', { ...detail, error: error instanceof Error ? error.message : String(error) });
        Sentry.captureException(error, { extra: detail });
      },
      // A task pi ended after too many crashes never ran its own ending, so its key would stay taken.
      onOpen: async () => {
        const dropped = await this.store.commit((tx) => forgetDead(tx));
        if (dropped) logger.warn('Dropped dead hosted tasks', { dropped });
        const started = await this.store.commit((tx) => sweeps.ensureAll(tx));
        if (started.length) logger.info('Sweeps scheduled', { sweeps: started });
        if (this.pacer) await this.migrateQueue();
      },
    });
    if (pacingEnabled()) {
      this.pacer = createPacer({
        model,
        waiting: this.waitingStore(),
        readBudget: (userId) => new HostedIndex(userId).getBudget(),
        log: (line) => { logger.verbose(line.trim()); },
      });
    } else if (budgetEnabled()) {
      this.planner = createBudgetPlanner({
        model,
        queue: this.queue(),
        readBudget: (userId) => new HostedIndex(userId).getBudget(),
        log: (line) => { logger.verbose(line.trim()); },
      });
    }
  }

  /** Start reading every owner's event stream. */
  async start(): Promise<void> {
    // Running first: sweeps resume the moment the store opens, and they check it.
    this.running = true;
    await this.store.start();
    this.abort = new AbortController();
    this.reader = createRedisClient();
    void this.follow(this.reader);
  }

  /**
   * One intent's morning, as a durable task. Returns once it has run, so the
   * morning brief's cap still bounds how many run at once.
   *
   * @param since - The owner's previous morning; people who arrived after it are reached without the model.
   */
  async morningWake(userId: string, intent: Intent, since: Date | null): Promise<void> {
    if (!this.running) return;
    const item = this.hosted.morning(userId, intent, since ? since.toISOString() : null);
    const { ids } = await this.store.commit((tx) => ensure(tx, [item]));
    const id = ids[item.key];
    if (id !== undefined) await this.store.wait(id);
  }

  /**
   * The morning task's work. The intent id stays here, so a person it opens
   * takes the same negotiator an event wake starts.
   */
  private async morning(userId: string, intent: Intent, since: string | null, signal: AbortSignal): Promise<void> {
    if (!await this.holdsSeat(userId)) return;
    const index = new HostedIndex(userId);
    await this.spendQueued(userId);
    await runMorning(index, intent, {
      ...this.runtime(signal),
      ...(since ? { since } : {}),
      onNegotiate: (opportunityId) => this.enqueue([this.hosted.negotiate(userId, intent.id, opportunityId)]),
    });
    // An accept the budget deferred left its turn untaken, and nothing else
    // will move it: a new day's budget is the moment to try it again.
    // Under pacing, an accept left for later waits on its own list and is not run again here.
    if (this.pacer) {
      const owed: Ensure[] = [];
      for (const opportunityId of (await owedWork(index, intent)).negotiate) {
        if (await this.pacer.isWaiting(userId, opportunityId)) continue;
        owed.push(this.hosted.negotiate(userId, intent.id, opportunityId));
      }
      this.enqueue(owed);
    } else if (this.planner) {
      const owed: Ensure[] = [];
      for (const opportunityId of (await owedWork(index, intent)).negotiate) {
        if (await this.planner.isQueued(userId, opportunityId)) continue;
        owed.push(this.hosted.negotiate(userId, intent.id, opportunityId));
      }
      this.enqueue(owed);
    }
  }

  /**
   * Spend the owner's queued paid turns, best first, once a UTC day: the
   * first morning that day does it, and the rest find it done.
   */
  private async spendQueued(userId: string): Promise<void> {
    if (!this.planner) return;
    const today = new Date().toISOString().slice(0, 10);
    const due = await this.store.commit(async (tx) => {
      const queue = await tx.doc(QueueDoc, userId, null);
      if (queue.spentOn === today || !Object.keys(queue.turns).length) return false;
      queue.spentOn = today;
      return true;
    });
    if (!due || !await this.holdsSeat(userId)) return;
    const index = new HostedIndex(userId);
    const result = await this.planner.spend(userId, async (opportunityId, turn) => {
      try {
        await index.submitTurn(opportunityId, turn);
        return true;
      } catch (error) {
        logger.verbose('Queued turn not taken', { userId, opportunityId, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    });
    logger.verbose('Morning spend', { userId, ...result });
  }

  /** The planner's queue, kept in the durable store so a deploy does not drop paid turns. */
  private queue(): QueueStore {
    const store = () => this.store;
    return {
      list: (userId) => store().commit(async (tx) => plain<QueuedTurn[]>(Object.values((await tx.doc(QueueDoc, userId, null)).turns))),
      get: (userId, opportunityId) => store().commit(async (tx) => {
        const turn = (await tx.doc(QueueDoc, userId, null)).turns[opportunityId];
        return turn ? plain<QueuedTurn>(turn) : undefined;
      }),
      put: (item) => store().commit(async (tx) => {
        (await tx.doc(QueueDoc, item.userId, null)).turns[item.opportunityId] = plain<JsonObject>(item);
        (await tx.doc(HostedDoc)).queued[item.userId] = true;
        if (!this.options.morningBrief) await ensure(tx, [this.hosted.spend(item.userId)]);
      }),
      remove: (userId, opportunityId) => store().commit(async (tx) => {
        const queue = await tx.doc(QueueDoc, userId, null);
        delete queue.turns[opportunityId];
        if (!Object.keys(queue.turns).length) delete (await tx.doc(HostedDoc)).queued[userId];
      }),
      owners: () => store().commit(async (tx) => Object.keys((await tx.doc(HostedDoc)).queued)),
    };
  }

  /** Under pacing, the accepts each owner's agent left for later, kept in the durable store so a deploy does not drop them. */
  private waitingStore(): WaitingStore {
    const store = () => this.store;
    return {
      list: (userId) => store().commit(async (tx) => plain<WaitingTurn[]>(Object.values((await tx.doc(WaitingDoc, userId, null)).turns))),
      get: (userId, opportunityId) => store().commit(async (tx) => {
        const turn = (await tx.doc(WaitingDoc, userId, null)).turns[opportunityId];
        return turn ? plain<WaitingTurn>(turn) : undefined;
      }),
      put: (item) => store().commit(async (tx) => {
        (await tx.doc(WaitingDoc, item.userId, null)).turns[item.opportunityId] = plain<JsonObject>(item);
      }),
      remove: (userId, opportunityId) => store().commit(async (tx) => {
        delete (await tx.doc(WaitingDoc, userId, null)).turns[opportunityId];
      }),
    };
  }

  /**
   * Under pacing, once: every paid turn the old planner queued becomes an
   * accept waiting for its owner's room, with the negotiator's message kept,
   * so nothing queued is declined or run again. Then each of those owners'
   * agents looks at what waits. Idempotent: an emptied queue moves nothing.
   */
  private async migrateQueue(): Promise<void> {
    const moved = await this.store.commit(async (tx) => {
      const hosted = await tx.doc(HostedDoc);
      const owners: Record<string, number> = {};
      for (const userId of Object.keys(hosted.queued)) {
        const queue = await tx.doc(QueueDoc, userId, null);
        const waiting = await tx.doc(WaitingDoc, userId, null);
        for (const [opportunityId, raw] of Object.entries(queue.turns)) {
          const item = plain<QueuedTurn>(raw);
          if (!waiting.turns[opportunityId]) {
            const turn: WaitingTurn = {
              userId, intentId: item.intentId, opportunityId, turn: item.turn,
              summary: JSON.stringify({ acceptMessage: item.turn.message, earlierNote: item.reason }),
              since: new Date().toISOString(),
            };
            waiting.turns[opportunityId] = plain<JsonObject>(turn);
          }
          owners[userId] = (owners[userId] ?? 0) + 1;
        }
        queue.turns = {};
        delete hosted.queued[userId];
      }
      return owners;
    });
    const owners = Object.keys(moved);
    if (!owners.length) return;
    logger.info('Queued accepts moved to waiting', { owners: owners.length, turns: Object.values(moved).reduce((a, b) => a + b, 0) });
    for (const userId of owners) void this.relook(userId).catch((error: unknown) => { logger.error('Pacing relook failed', { userId, error: error instanceof Error ? error.message : String(error) }); });
  }

  /**
   * Under pacing: something changed for this owner (they answered an
   * introduction, one of theirs expired, a new one reached them), so their
   * agent looks again at the accepts it left for later.
   *
   * @param userId - The owner.
   */
  private async relook(userId: string): Promise<void> {
    if (!this.running || !this.pacer || this.relooking.has(userId)) return;
    this.relooking.add(userId);
    try {
      if (!await this.pacer.waitingCount(userId) || !await this.holdsSeat(userId)) return;
      const index = new HostedIndex(userId);
      const result = await this.pacer.relook(userId, async (opportunityId, turn) => {
        try {
          await index.submitTurn(opportunityId, turn);
          return true;
        } catch (error) {
          logger.verbose('Waiting accept not taken', { userId, opportunityId, error: error instanceof Error ? error.message : String(error) });
          return false;
        }
      }, this.abort.signal);
      logger.info('Pacing relook', { userId, ...result });
    } finally {
      this.relooking.delete(userId);
    }
  }

  /** Make sure of these tasks, in the background: a failure is logged, and the next event or restart recovers. */
  private enqueue(items: readonly Ensure[]): void {
    if (!items.length) return;
    void this.store.commit((tx) => ensure(tx, items)).catch((error: unknown) => {
      logger.error('Hosted enqueue failed', { keys: items.map((item) => item.key), error: error instanceof Error ? error.message : String(error) });
    });
  }

  /**
   * Withdraw questions owners left unanswered past their time, and run the
   * negotiations they held. A grouped question's time runs from when its group
   * was shown; one never grouped (older, or grouping failed) from when it was asked.
   */
  async expireQuestions(): Promise<void> {
    if (!this.running) return;
    const due = new Map<string, { userId: string; intentId: string; questionIds: Set<string> }>();
    const overdue = [
      ...await QuestionGroupsDatabaseAdapter.overdueQuestionIds(QUESTION_TTL_HOURS),
      ...await AgentSessionDatabaseAdapter.listOverdueQuestions(QUESTION_TTL_HOURS),
    ];
    for (const { userId, intentId, questionId } of overdue) {
      const key = `${userId}:${intentId}`;
      const entry = due.get(key) ?? { userId, intentId, questionIds: new Set<string>() };
      entry.questionIds.add(questionId);
      due.set(key, entry);
    }
    let taken = 0;
    for (const { userId, intentId, questionIds } of due.values()) {
      if (taken >= QUESTION_SWEEP_INTENTS) break;
      if (!await this.holdsSeat(userId)) continue;
      const intent = await this.activeIntent(userId, intentId);
      if (!intent) continue;
      try {
        const index = new HostedIndex(userId);
        const released = await expireUnanswered(index, intent, questionIds);
        if (!released.length) continue;
        taken++;
        this.enqueue((await owedWork(index, intent)).negotiate
          .filter((opportunityId) => released.includes(opportunityId))
          .map((opportunityId) => this.hosted.negotiate(userId, intentId, opportunityId)));
      } catch (error) {
        logger.error('Question expiry failed', { userId, intentId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * Give every owner's free proposal slots to the openings their agent held.
   * Slots free on events (a counterpart answers) and also with time (a
   * proposal left unanswered stops holding one), and nothing fires an event
   * for the second, so this runs as a sweep.
   */
  async refillAll(): Promise<void> {
    if (!this.running || !this.planner) return;
    const owners = await listOwnersWithHeldOpenings();
    for (const userId of owners) {
      if (!this.running) return;
      try {
        await this.refill(userId);
      } catch (error) {
        logger.error('Refill failed', { userId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    logger.info('Refill sweep done', { owners: owners.length });
  }

  /** Stop reading events and drop the reader. Tasks keep running until {@link close}. */
  async stop(): Promise<void> {
    this.running = false;
    this.abort.abort();
    this.reader?.disconnect();
    this.reader = undefined;
  }

  /** Close the durable store: running tasks stop where they are and resume in the next process. */
  async close(): Promise<void> {
    await this.store.close();
  }

  /**
   * Streams are per owner, so each pass discovers them by scan — there is no
   * pattern to read — joins the group on any new one, then takes one blocking
   * batch. The group's offset lives in Redis, so a wake reaches exactly one
   * process, and the first pass claims wakes an earlier process read but never
   * acknowledged.
   *
   * An owner with an external negotiator is left out of that batch. Pending
   * entries are acknowledged on the way out, and the group id moves to the
   * tail only when the seat comes back, so the external period is not replayed.
   */
  private async follow(reader: ReturnType<typeof createRedisClient>): Promise<void> {
    let from: '>' | '0' = '0';

    while (this.running) {
      try {
        const userIds = await scanUserEventStreams();
        for (const userId of userIds) {
          if (this.joined.has(userId)) continue;
          await ensureUserEventGroup(userId, WAKE_GROUP);
          this.joined.add(userId);
          // Joining is this process first seeing the owner, so whatever they
          // were owed while no process was reading is taken up now.
          this.recovery = this.recovery.then(() => this.recover(userId)).catch((error: unknown) => {
            logger.error('Hosted recovery failed', { error: error instanceof Error ? error.message : String(error) });
          });
        }

        const selected = new Set(await this.registry.listSelectedNegotiatorOwners());
        for (const userId of userIds) {
          if (selected.has(userId)) {
            if (this.aside.has(userId)) continue;
            await ackPendingUserEvents(userId, WAKE_GROUP);
            this.aside.add(userId);
            continue;
          }
          if (!this.aside.has(userId)) continue;
          await skipUserEventGroupToTail(userId, WAKE_GROUP);
          this.aside.delete(userId);
        }

        const seated = userIds.filter((userId) => !this.aside.has(userId));
        if (!seated.length) {
          await sleep(WAKE_BLOCK_MS);
          continue;
        }

        const records = await readUserEventGroup(reader, {
          group: WAKE_GROUP, consumer: WAKE_GROUP, userIds: seated, from, blockMs: WAKE_BLOCK_MS,
        });
        from = '>';

        // Acknowledged only once applied: an entry read before a crash is read again, and its cursor skips it if it was.
        for (const record of records) {
          await this.apply(record);
          await ackUserEvent(WAKE_GROUP, record);
        }
      } catch (error: unknown) {
        if (!this.running) return;
        logger.error('Hosted wake read failed', { error: error instanceof Error ? error.message : String(error) });
        // A restarted Redis has no groups, so the next pass rejoins every stream
        // and picks up whatever this group never acknowledged.
        this.joined.clear();
        this.aside.clear();
        from = '0';
        await sleep(WAKE_BLOCK_MS);
      }
    }
  }

  /**
   * Route one frame the way the reference runner routes it: a counterpart's
   * turn moves one opportunity and reaches the principal only if that
   * negotiator stalls, because it is not something they have to think about.
   * Their own input, a new intent, and a resumed one are.
   *
   * The tasks it asks for and the owner's stream cursor are stored together,
   * so an entry delivered twice is applied once.
   *
   * @param record - One entry from an owner's stream.
   */
  private async apply({ userId, id, data }: UserEventRecord): Promise<void> {
    let frame: WakeFrame;
    try { frame = JSON.parse(data) as WakeFrame; } catch { return; }
    const { opportunityId, status } = frame.data ?? {};
    const intentId = frame.data?.scopeId ?? frame.data?.intentId ?? (opportunityId ? negotiationScope(null, opportunityId) : undefined);

    const items: Ensure[] = [];
    let refill = false;
    let relook = false;
    let welcome = false;
    let steer: string | undefined;
    switch (frame.type) {
      case 'negotiation.turn':
        if (intentId && opportunityId) items.push(this.hosted.negotiate(userId, intentId, opportunityId));
        // A counterpart answering one of this owner's proposals frees its slot.
        refill = true;
        break;
      case 'opportunity.status':
        // Under pacing, an answer, an expiry or a new introduction changes the owner's room: look again at what waits.
        relook = !!this.pacer;
        break;
      case 'negotiation.settled':
        // An introduced pair's talks ended: tell whoever introduced them how it went.
        if (intentId && opportunityId) items.push(this.hosted.report(userId, intentId, opportunityId));
        refill = true;
        break;
      case 'principal.input':
        // An answer releases only the stalls its question asked about, which the
        // wake reads from the conversation; anything else they write releases none.
        // A plain message reaches a wake already running, which reads it before its next step.
        if (!intentId) break;
        steer = frame.data?.questionId ? undefined : frame.data?.text;
        items.push(this.hosted.wake(userId, intentId, !steer));
        break;
      case 'intent.created':
        if (intentId) items.push(this.hosted.wake(userId, intentId));
        break;
      case 'owner.returned':
        welcome = true;
        break;
      case 'intent.lifecycle':
        // A resumed intent is worth a think pass; pausing and removing are not.
        if (intentId && status === 'active') items.push(this.hosted.wake(userId, intentId));
        break;
      default:
        break;
    }

    const applied = await this.store.commit(async (tx) => {
      const cursor = await tx.doc(CursorDoc, userId, null);
      if (!after(id, cursor.last)) return null;
      cursor.last = id;
      return items.length ? ensure(tx, items) : { ids: {}, created: [] };
    });
    if (!applied) return;
    // A wake already running reads it before its next step; a new one reads the whole conversation.
    if (steer && intentId) {
      const key = keys.wake(userId, intentId);
      if (!applied.created.includes(key)) {
        const inbox = keys.steer(userId, intentId);
        this.steer.set(inbox, [...this.steer.get(inbox) ?? [], steer]);
      }
    }
    if (relook) void this.relook(userId).catch((error: unknown) => { logger.error('Pacing relook failed', { userId, error: error instanceof Error ? error.message : String(error) }); });
    if (refill) void this.refill(userId).catch((error: unknown) => { logger.error('Refill failed', { userId, error: error instanceof Error ? error.message : String(error) }); });
    if (welcome) void this.welcomeBack(userId).catch((error: unknown) => { logger.error('Welcome back failed', { userId, error: error instanceof Error ? error.message : String(error) }); });
  }

  /**
   * Send the introducer of a settled pair one line on how it went. Index
   * refuses a seat that may not report — nobody introduced it, the owner's
   * setting keeps notes back, or it already reported — before any model runs.
   *
   * @param userId - The seat's owner.
   * @param intentId - The intent, or opportunity scope, the negotiation belongs to.
   * @param opportunityId - The settled negotiation.
   */
  private async report(userId: string, intentId: string, opportunityId: string, signal: AbortSignal): Promise<void> {
    if (!await this.holdsSeat(userId)) return;
    if (await introducerService.reportRefusal(opportunityId, userId)) return;
    const scoped = opportunityFromScope(intentId);
    // A settled pair's intent may be paused or archived since; the note still owes its introducer.
    const intent: Intent = scoped
      ? { id: intentId, kind: 'identity', opportunityId: scoped, statement: '' }
      : await intentService.getById(intentId, userId).then((row) => row && !row.isPrivate ? { id: row.id, statement: row.payload } : null) ?? { id: intentId, statement: '' };
    const result = await runReport(new HostedIndex(userId), opportunityId, intent, this.runtime(signal));
    logger.verbose('note' in result ? 'Reported to introducer' : 'No report to introducer', { userId, opportunityId, ...('skipped' in result ? { reason: result.skipped } : {}) });
  }

  /**
   * @param userId - The owner in question.
   * @returns Whether Index still holds their seat and should work it: no
   * external negotiator is selected, the owner is not quiet (dormancy), and
   * they have written an intro (profile-hold).
   */
  private async holdsSeat(userId: string): Promise<boolean> {
    // Not gated on `running`: a task that runs while the process stops must not end as if the seat were gone.
    return await this.registry.getSelectedNegotiator(userId) === null
      && !await isDormant(userId) && !await isProfileHeld(userId);
  }

  /**
   * A quiet owner just acted: give every intent they are sharing a pass now,
   * so the people they come back to are found this visit, not next morning,
   * then take up whatever their open negotiations still owe.
   *
   * @param userId - The owner who came back.
   */
  private async welcomeBack(userId: string): Promise<void> {
    if (!await this.holdsSeat(userId)) return;
    const networks = await networkedIntentIds(userId);
    const intents = (await new HostedIndex(userId).listIntents())
      .filter((item) => item.status === 'active' && !item.isPrivate && networks.has(item.id));
    logger.info('Owner is back; waking their intents', { userId, intents: intents.length });
    this.enqueue(intents.map((item) => this.hosted.wake(userId, item.id)));
    // Their return is the change: what was held while they were away is due now.
    await this.recover(userId, true);
  }

  /**
   * @param userId - The intent's owner.
   * @param intentId - The intent a frame named.
   * @returns The intent as a run reads it, or null when it cannot be worked now.
   * A private intent is never worked: it only steers the owner's other intents.
   */
  private async activeIntent(userId: string, intentId: string): Promise<Intent | null> {
    const opportunityId = opportunityFromScope(intentId);
    if (opportunityId) {
      const record = await new HostedIndex(userId).getNegotiation(opportunityId).catch(() => null);
      if (!record || record.intentId !== null || record.protocol.blockedReason === 'intent_inactive') return null;
      return { id: intentId, kind: 'identity', opportunityId, statement: '' };
    }
    const intent = await intentService.getById(intentId, userId);
    if (!intent || intent.archivedAt || intent.status !== 'active' || intent.isPrivate) return null;
    return { id: intent.id, statement: intent.payload };
  }

  /** @returns What every run needs beyond Index: the model, the decision model, cancellation, and somewhere to report. */
  private runtime(signal: AbortSignal) {
    return {
      model: this.model,
      ...(this.decide ? { decide: this.decide } : {}),
      ...(this.pacer ? { negotiate: this.pacer.hook } : this.planner ? { negotiate: this.planner.hook } : {}),
      signal,
      log: (line: string) => { logger.verbose(line.trim()); },
    };
  }

  /**
   * Open as many held negotiations as this owner has free proposal slots.
   * Index lets only so many proposals stand at once, so a wake that opens
   * more people than that leaves the rest at turn zero; without this they
   * would wait for the next morning, even after every counterpart answered.
   *
   * The newest intent goes first, so one the owner just wrote is what the
   * free slots go to, and slots are shared across intents in turn.
   *
   * @param userId - The owner.
   */
  private async refill(userId: string): Promise<void> {
    if (!this.running || !this.planner || this.refilling.has(userId)) return;
    this.refilling.add(userId);
    try {
      if (!await this.holdsSeat(userId)) return;
      const index = new HostedIndex(userId);
      const budget = await index.getBudget();
      if (!budget.enabled || inboxFull(budget) || budget.openProposalLimit === undefined) return;
      const free = budget.openProposalLimit - (budget.openProposals ?? 0);
      if (free <= 0) return;
      const byIntent = new Map<string, { opportunityId: string; createdAt: string }[]>();
      for (const negotiation of await index.listNegotiations()) {
        if (negotiation.settledAt || negotiation.turnCount > 0 || negotiation.awaitingUserId !== userId) continue;
        const intentId = negotiationScope(negotiation.intentId, negotiation.opportunityId);
        const list = byIntent.get(intentId) ?? [];
        list.push({ opportunityId: negotiation.opportunityId, createdAt: negotiation.createdAt });
        byIntent.set(intentId, list);
      }
      const queues = [...byIntent.entries()]
        .map(([intentId, list]) => ({ intentId, list: list.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }))
        .sort((a, b) => b.list[b.list.length - 1].createdAt.localeCompare(a.list[a.list.length - 1].createdAt));
      const picked: { intentId: string; opportunityId: string }[] = [];
      while (picked.length < free && queues.some((queue) => queue.list.length)) {
        for (const queue of queues) {
          const next = queue.list.shift();
          if (next && picked.length < free) picked.push({ intentId: queue.intentId, opportunityId: next.opportunityId });
        }
      }
      if (picked.length) logger.info('Refilling proposal slots', { userId, free, opening: picked.length });
      this.enqueue(picked.map(({ intentId, opportunityId }) => this.hosted.negotiate(userId, intentId, opportunityId)));
    } finally {
      this.refilling.delete(userId);
    }
  }

  /**
   * Take up whatever one owner is still owed, as Index records it: the wake a
   * stall is waiting on, and the turns nothing is holding, on every intent with
   * an open negotiation.
   *
   * Work already run today on the same negotiation state, by a restart or by
   * its own event, is skipped: it ended held (a full inbox, the slot cap, the budget), and
   * running it again would pay the model for the same answer. Whatever moves
   * it (a turn, an answer, a freed slot, the next day's budget) reaches it
   * through its own event or sweep.
   *
   * @param userId - The owner.
   * @param fresh - Take everything up, whatever an earlier restart did.
   */
  private async recover(userId: string, fresh = false): Promise<void> {
    if (!await this.holdsSeat(userId)) return;
    const index = new HostedIndex(userId);
    const byIntent = new Map<string, { opportunityId: string; turnCount: number }[]>();
    for (const negotiation of await index.listNegotiations()) {
      const intentId = negotiationScope(negotiation.intentId, negotiation.opportunityId);
      byIntent.set(intentId, [...byIntent.get(intentId) ?? [], negotiation]);
    }
    const now = Date.now();
    const items: Ensure[] = [];
    const marks: Record<string, string> = {};
    for (const [intentId, negotiations] of byIntent) {
      const intent = await this.activeIntent(userId, intentId);
      if (!intent) continue;
      const owed = await owedWork(index, intent);
      const turns = new Map(negotiations.map((negotiation) => [negotiation.opportunityId, negotiation.turnCount]));
      if (owed.wake) {
        const item = this.hosted.wake(userId, intentId, false);
        items.push(item);
        marks[item.key] = recoveryMark(now, wakeState(negotiations));
      }
      for (const opportunityId of owed.negotiate) {
        // An accept the pacer left for later is not owed a run: it waits for its owner's room.
        if (this.pacer && await this.pacer.isWaiting(userId, opportunityId)) continue;
        const item = this.hosted.negotiate(userId, intentId, opportunityId);
        items.push(item);
        marks[item.key] = recoveryMark(now, `${turns.get(opportunityId) ?? ''}`);
      }
    }
    await this.store.commit(async (tx) => {
      const seen = await tx.doc(RecoveredDoc, userId, null);
      const due = fresh ? items : items.filter((item) => seen.marks[item.key] !== marks[item.key]);
      // What is no longer owed needs no mark.
      for (const key of Object.keys(seen.marks)) if (!(key in marks)) delete seen.marks[key];
      for (const item of due) seen.marks[item.key] = marks[item.key];
      if (due.length) await ensure(tx, due);
    });
  }
}
