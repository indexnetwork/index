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

import { closeInitiation, createBudgetPlanner, encodeActions, expireUnanswered, inboxFull, owedWork, runMorning, runNegotiate, runReport, runWake, type Decide, type BudgetPlanner, type Intent, type Model } from '@indexnetwork/agent';

import { AgentDatabaseAdapter } from '../../adapters/agent.database.adapter';
import { AgentSessionDatabaseAdapter } from '../../adapters/agent-session.database.adapter';
import { listOwnersWithHeldOpenings } from '../../adapters/negotiation.database.adapter';
import { isDormant } from '../../adapters/dormancy.database.adapter';
import { isProfileHeld } from '../../adapters/profile-hold.database.adapter';
import { QuestionGroupsDatabaseAdapter } from '../../adapters/question-groups.database.adapter';
import { createRedisClient, getRedisClient } from '../../adapters/cache.adapter';
import { budgetEnabled } from '../../services/agent-budget.service';
import { intentService } from '../../services/intent.service';
import { introducerService } from '../../services/introducer.service';
import { log } from '../log';
import { ackPendingUserEvents, ackUserEvent, ensureUserEventGroup, readUserEventGroup, scanUserEventStreams, skipUserEventGroupToTail, type UserEventRecord } from '../user-events';

import { HostedIndex } from './hosted.index';
import { HostedSession } from './hosted.session';
import { networkedIntentIds } from './morning.store';

const logger = log.agent.from('IntentAgent');

/** Redis holds this group's offset, so every wake is handled by exactly one replica. */
const WAKE_GROUP = 'hosted-negotiator';
/** Short enough that an owner's first-ever stream is picked up by the next scan. */
const WAKE_BLOCK_MS = 2000;
/** How long a question waits on its owner, from when they were shown it, before the agent decides without it. */
const QUESTION_TTL_HOURS = 72;
/** Shorter than the sweep interval, so one replica takes each sweep and a dead one does not hold the next. */
const QUESTION_SWEEP_LOCK_SEC = 600;
/** Shorter than the refill interval, so one replica takes each sweep and a dead one does not hold the next. */
const REFILL_SWEEP_LOCK_SEC = 540;
/** Each released negotiation is a model run, so a backlog drains over several sweeps. */
const QUESTION_SWEEP_INTENTS = 20;
/** One frame as this host reads it; every other field is somebody else's business. */
interface WakeFrame {
  type?: string;
  data?: { intentId?: string | null; scopeId?: string; opportunityId?: string; status?: string; questionId?: string | null; text?: string };
}

/** Runs brief, wake and negotiate for owners who left the seat to Index. */
export class IntentAgent {
  private readonly registry = new AgentDatabaseAdapter();
  private readonly session: HostedSession;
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

  constructor(private readonly model: Model, private readonly decide?: Decide) {
    if (budgetEnabled()) {
      this.planner = createBudgetPlanner({
        model,
        readBudget: (userId) => new HostedIndex(userId).getBudget(),
        log: (line) => { logger.verbose(line.trim()); },
      });
    }
    this.session = new HostedSession({
      running: () => this.running,
      holdsSeat: (userId) => this.holdsSeat(userId),
      activeIntent: (userId, intentId) => this.activeIntent(userId, intentId),
      runWake: (userId, intent, steer) => this.invokeWake(userId, intent, steer),
      notify: (userId, intentId, text) => new HostedIndex(userId).sendPrincipal(intentId, encodeActions([{ type: 'progress', text }], { counterparts: new Map() })),
      closeInitiation: (userId, intent) => closeInitiation(new HostedIndex(userId), intent, this.runtime()),
      runNegotiate: (userId, intent, opportunityId) => runNegotiate(new HostedIndex(userId), opportunityId, intent, this.runtime()),
      getNegotiation: async (userId, opportunityId) => {
        const record = await new HostedIndex(userId).getNegotiation(opportunityId).catch(() => null);
        if (!record) return null;
        return { settledAt: record.settledAt, awaitingUserId: record.awaitingUserId };
      },
      schedule: (run, delayMs) => { setTimeout(run, delayMs).unref(); },
      onError: (line) => {
        const detail = line.includes(': ') ? line.slice(line.indexOf(': ') + 2) : line;
        logger.error(line, { error: detail });
      },
      verbose: (message, meta) => { logger.verbose(message, meta); },
    });
  }

  /** Start reading every owner's event stream. */
  async start(): Promise<void> {
    this.running = true;
    this.abort = new AbortController();
    this.reader = createRedisClient();
    void this.follow(this.reader);
  }

  /**
   * One intent's morning. The intent id stays here, so a person it opens takes
   * the same negotiator an event wake starts.
   *
   * @param since - The owner's previous morning; people who arrived after it are reached without the model.
   */
  async morningWake(userId: string, intent: Intent, since: Date | null): Promise<void> {
    if (!this.running || !await this.holdsSeat(userId)) return;
    const index = new HostedIndex(userId);
    await this.spendQueued(userId, index);
    await runMorning(index, intent, {
      ...this.runtime(),
      ...(since ? { since: since.toISOString() } : {}),
      onNegotiate: (opportunityId) => this.session.run(this.session.negotiate(userId, intent.id, opportunityId)),
    });
    // An accept the budget deferred left its turn untaken, and nothing else
    // will move it: a new day's budget is the moment to try it again.
    if (this.planner) {
      for (const opportunityId of (await owedWork(index, intent)).negotiate) {
        if (this.planner.isQueued(userId, opportunityId)) continue;
        this.session.run(this.session.negotiate(userId, intent.id, opportunityId));
      }
    }
  }

  /**
   * Spend every owner's queued paid turns, for when no morning brief runs to
   * do it (`DISABLE_MORNING_BRIEF`). Without it, queued accepts would never go out.
   */
  async spendAllQueued(): Promise<void> {
    if (!this.running || !this.planner) return;
    for (const userId of this.planner.owners()) {
      if (!await this.holdsSeat(userId)) continue;
      try {
        await this.spendQueued(userId, new HostedIndex(userId));
      } catch (error) {
        logger.error('Queued spend failed', { userId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * Spend the owner's queued paid turns, best first, once per morning: the
   * first intent's morning does it, and the rest find the queue empty.
   */
  private async spendQueued(userId: string, index: HostedIndex): Promise<void> {
    if (!this.planner?.queued(userId)) return;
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

  /**
   * Withdraw questions owners left unanswered past their time, and run the
   * negotiations they held. A grouped question's time runs from when its group
   * was shown; one never grouped (older, or grouping failed) from when it was asked.
   */
  async expireQuestions(): Promise<void> {
    if (!this.running) return;
    if (await getRedisClient().set('hosted:question-sweep', '1', 'EX', QUESTION_SWEEP_LOCK_SEC, 'NX') !== 'OK') return;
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
        for (const opportunityId of (await owedWork(index, intent)).negotiate) {
          if (released.includes(opportunityId)) this.session.run(this.session.negotiate(userId, intentId, opportunityId));
        }
      } catch (error) {
        logger.error('Question expiry failed', { userId, intentId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * Give every owner's free proposal slots to the openings their agent held.
   * Slots free on events (a counterpart answers) and also with time (a
   * proposal left unanswered stops holding one), and nothing fires an event
   * for the second, so this runs on a timer. One replica takes each sweep.
   */
  async refillAll(): Promise<void> {
    if (!this.running || !this.planner) return;
    if (await getRedisClient().set('hosted:refill-sweep', '1', 'EX', REFILL_SWEEP_LOCK_SEC, 'NX') !== 'OK') return;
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

  /** Stop answering, cancel the runs in flight, and drop the reader. */
  async stop(): Promise<void> {
    this.running = false;
    this.abort.abort();
    this.reader?.disconnect();
    this.reader = undefined;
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

        for (const record of records) {
          this.dispatch(record);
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
   * @param record - One entry from an owner's stream.
   */
  private dispatch({ userId, data }: UserEventRecord): void {
    let frame: WakeFrame;
    try { frame = JSON.parse(data) as WakeFrame; } catch { return; }
    const { opportunityId, status } = frame.data ?? {};
    const intentId = frame.data?.scopeId ?? frame.data?.intentId ?? (opportunityId ? negotiationScope(null, opportunityId) : undefined);

    switch (frame.type) {
      case 'negotiation.turn':
        if (intentId && opportunityId) this.session.run(this.session.negotiate(userId, intentId, opportunityId));
        // A counterpart answering one of this owner's proposals frees its slot.
        this.session.run(this.refill(userId));
        break;
      case 'negotiation.settled':
        // An introduced pair's talks ended: tell whoever introduced them how it went.
        if (intentId && opportunityId) this.session.run(this.report(userId, intentId, opportunityId));
        this.session.run(this.refill(userId));
        break;
      case 'principal.input':
        // An answer releases only the stalls its question asked about, which the
        // wake reads from the conversation; anything else they write releases none.
        // A plain message reaches a wake already running, which reads it before its next step.
        if (intentId) this.session.run(this.session.wake(userId, intentId, frame.data?.questionId ? undefined : frame.data?.text));
        break;
      case 'intent.created':
        if (intentId) this.session.run(this.session.wake(userId, intentId));
        break;
      case 'owner.returned':
        this.session.run(this.welcomeBack(userId));
        break;
      case 'intent.lifecycle':
        // A resumed intent is worth a think pass; pausing and removing are not.
        if (intentId && status === 'active') this.session.run(this.session.wake(userId, intentId));
        break;
      default:
        break;
    }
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
  private async report(userId: string, intentId: string, opportunityId: string): Promise<void> {
    if (!await this.holdsSeat(userId)) return;
    if (await introducerService.reportRefusal(opportunityId, userId)) return;
    const scoped = opportunityFromScope(intentId);
    // A settled pair's intent may be paused or archived since; the note still owes its introducer.
    const intent: Intent = scoped
      ? { id: intentId, kind: 'identity', opportunityId: scoped, statement: '' }
      : await intentService.getById(intentId, userId).then((row) => row && !row.isPrivate ? { id: row.id, statement: row.payload } : null) ?? { id: intentId, statement: '' };
    const result = await runReport(new HostedIndex(userId), opportunityId, intent, this.runtime());
    logger.verbose('note' in result ? 'Reported to introducer' : 'No report to introducer', { userId, opportunityId, ...('skipped' in result ? { reason: result.skipped } : {}) });
  }

  /**
   * @param userId - The owner in question.
   * @returns Whether Index still holds their seat and should work it: no
   * external negotiator is selected, the owner is not quiet (dormancy), and
   * they have written an intro (profile-hold).
   */
  private async holdsSeat(userId: string): Promise<boolean> {
    return this.running && await this.registry.getSelectedNegotiator(userId) === null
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
    for (const item of intents) this.session.run(this.session.wake(userId, item.id));
    await this.recover(userId);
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
  private runtime() {
    return {
      model: this.model,
      ...(this.decide ? { decide: this.decide } : {}),
      ...(this.planner ? { negotiate: this.planner.hook } : {}),
      signal: this.abort.signal,
      log: (line: string) => { logger.verbose(line.trim()); },
    };
  }

  /**
   * One event wake. Each opportunity opens the moment its own decision is
   * published, so the first turns go out while the wake is still thinking.
   */
  private async invokeWake(userId: string, intent: Intent, steer: () => string[]): Promise<void> {
    await runWake(new HostedIndex(userId), intent, {
      ...this.runtime(),
      steer,
      onNegotiate: (opportunityId) => this.session.run(this.session.negotiate(userId, intent.id, opportunityId)),
    });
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
      for (const { intentId, opportunityId } of picked) this.session.run(this.session.negotiate(userId, intentId, opportunityId));
    } finally {
      this.refilling.delete(userId);
    }
  }

  /**
   * Take up whatever one owner is still owed, as Index records it: the wake a
   * stall is waiting on, and the turns nothing is holding, on every intent with
   * an open negotiation.
   *
   * @param userId - The owner.
   */
  private async recover(userId: string): Promise<void> {
    if (!await this.holdsSeat(userId)) return;
    const index = new HostedIndex(userId);
    const open = await index.listNegotiations();
    for (const intentId of new Set(open.map((negotiation) => negotiationScope(negotiation.intentId, negotiation.opportunityId)))) {
      const intent = await this.activeIntent(userId, intentId);
      if (!intent) continue;
      const owed = await owedWork(index, intent);
      if (owed.wake) this.session.run(this.session.wake(userId, intentId));
      for (const opportunityId of owed.negotiate) this.session.run(this.session.negotiate(userId, intentId, opportunityId));
    }
  }
}
