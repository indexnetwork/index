/**
 * The agent budget: what one agent may spend for its owner, and the ledger of
 * what it spent. The budget belongs to the agent that takes the turns — an
 * external negotiator, or the system negotiator for a hosted seat — so each
 * agent an owner runs has its own, keyed by (owner, agent).
 *
 * A charge is one accept that settled a negotiation as agreed. It is written
 * in that accept's own transaction ({@link chargeAccept}), so a charge exists
 * exactly when the agreement does, and the monthly cap is checked under a
 * per-(owner, agent) lock so two accepts racing cannot both squeeze under it.
 *
 * Months and days are UTC. The agent paces inside the month; the platform
 * only refuses what would go past it.
 */
import { activeIntentLifecycleWhere, and, count, db, eq, gte, isNull, or, schema, sql } from './database.shared';

import { SYSTEM_AGENT_IDS } from './agent.database.adapter';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The budget's clock. Replaceable so a simulation or test can stand a day anywhere; the platform never replaces it. */
let clock: () => Date = () => new Date();
/** @param next - The clock budget reads and charges use from now on. */
export function setBudgetClock(next: () => Date): void {
  clock = next;
}

/** What one agent accept costs, in US cents. */
export const ACCEPT_CENTS = 50;
/** The agent a hosted seat spends as: the system negotiator. */
export const HOSTED_AGENT_ID = SYSTEM_AGENT_IDS.negotiator;
/** The monthly cap an agent whose owner never chose gets, in US cents. */
export const DEFAULT_MONTHLY_CENTS = 5000;
/** How many accepts a day the agent paces toward. */
export const DAILY_ACCEPTS = 3;
/** Hard ceiling on one agent's accepts in a UTC day: the even share plus one exceptional. */
export const DAILY_ACCEPT_LIMIT = DAILY_ACCEPTS + 1;
/** Most proposals one owner may have standing at once, each awaiting the counterpart's answer. */
export const OPEN_PROPOSALS = 5;
/**
 * A proposal left unanswered this long stops holding one of those slots. It
 * stays open and can still be answered, but a counterpart who never answers
 * (quiet, or an external negotiator that went silent) cannot freeze the
 * owner's outreach for good.
 */
export const PROPOSAL_SLOT_HOURS = 24;
/** An owner more than this many days of reviews behind is sent nothing new (mirrors the agent's INBOX_DAYS). */
export const INBOX_DAYS = 3;
/** The most an owner may set, so a typo cannot authorise thousands. */
export const MAX_MONTHLY_CENTS = 100_000;
/** How far back an intent's record reaches when the agent weighs it. */
const RECORD_DAYS = 30;
/** How far back an owner's pace of decisions is read. */
const DECISION_DAYS = 21;

const DAY_MS = 86_400_000;

/**
 * @returns Whether charges are written and the cap enforced. Off by default, so
 * merging this changes nothing until the platform opts in.
 */
export function budgetEnabled(): boolean {
  return process.env.AGENT_BUDGET_ENABLED === 'true';
}

/** @returns The first instant of `now`'s UTC month and of the month after. */
export function monthOf(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

/** @returns The first instant of `now`'s UTC day. */
export function dayOf(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** One intent's spending record: how often its accepts were paid for, and what the humans then did with them. */
export interface IntentSpendRecord {
  intentId: string;
  acceptsToday: number;
  /** Paid accepts over the last 30 days. */
  accepts: number;
  /** Of those, how many both humans went on to accept. */
  humanAccepted: number;
  /** Of those, how many a human rejected. */
  humanRejected: number;
}

/** One agent's budget as that agent reads it. */
export interface AgentBudgetStatus {
  enabled: boolean;
  /** The agent this budget belongs to. */
  agentId: string;
  monthlyCents: number;
  acceptCents: number;
  dailyAccepts: number;
  periodStart: string;
  periodEnd: string;
  spentCents: number;
  spentTodayCents: number;
  acceptsToday: number;
  /** The owner's active, public intents: the goals today's budget is split across. */
  activeIntents: number;
  /** Agreed introductions waiting on this owner's own decision. Only ever the owner's own inbox. */
  waiting: number;
  /** How many introductions this owner decides on a day, over the last 21 days; at least 1. */
  reviewsPerDay: number;
  /** This owner's proposals holding a slot now: unanswered, and made within {@link PROPOSAL_SLOT_HOURS}. */
  openProposals: number;
  /** The most proposals Index lets stand at once ({@link OPEN_PROPOSALS}). */
  openProposalLimit: number;
  intents: IntentSpendRecord[];
}

export class AgentBudgetDatabaseAdapter {
  /** @returns The cap the owner set for this agent, or the default. */
  private static async monthlyCents(connection: typeof db | Transaction, userId: string, agentId: string): Promise<number> {
    const [budget] = await connection.select({ monthlyCents: schema.agentBudgets.monthlyCents }).from(schema.agentBudgets)
      .where(and(eq(schema.agentBudgets.ownerId, userId), eq(schema.agentBudgets.agentId, agentId))).limit(1);
    return budget?.monthlyCents ?? DEFAULT_MONTHLY_CENTS;
  }

  /**
   * Whether this owner pays for accepts at all. A seat nobody has claimed yet
   * (a ghost: an account whose email was never verified) has no budget: its
   * agent's accepts go through free, and nothing is reserved or charged to it.
   * The member on the other side still pays as usual.
   */
  static async pays(connection: typeof db | Transaction, userId: string): Promise<boolean> {
    const [user] = await connection.select({ emailVerified: schema.users.emailVerified }).from(schema.users)
      .where(eq(schema.users.id, userId)).limit(1);
    return user?.emailVerified ?? true;
  }

  /** Serialise one budget's decisions, so the sums read under it are the sums the writes land on. */
  private static async lock(tx: Transaction, userId: string, agentId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent_budget:${userId}:${agentId}`}))`);
  }

  /** @returns What this budget spent this month, in cents. */
  private static async spentThisMonth(tx: Transaction, userId: string, agentId: string, now: Date): Promise<number> {
    const [{ spent }] = await tx.select({ spent: sql<number>`coalesce(sum(${schema.agentSpend.amountCents}), 0)::int` })
      .from(schema.agentSpend)
      .where(and(eq(schema.agentSpend.userId, userId), eq(schema.agentSpend.agentId, agentId), gte(schema.agentSpend.createdAt, monthOf(now).start)));
    return spent;
  }

  /**
   * What this owner's standing proposals hold back: each could be accepted at
   * any moment, and its acceptance charges the proposer, so it is paid for in
   * advance against the cap. A negotiation whose opportunity expired can no
   * longer be accepted, so its proposal holds nothing back.
   *
   * @param except - The negotiation being decided now, counted by the caller itself.
   */
  private static async reservedCents(tx: Transaction, userId: string, except: string): Promise<number> {
    return await this.openProposals(tx, userId, except) * ACCEPT_CENTS;
  }

  /**
   * @param now - When given, count only the proposals that still hold a slot:
   *   one left unanswered past {@link PROPOSAL_SLOT_HOURS} stays open but no
   *   longer blocks the next. Without it every standing proposal counts, as
   *   the money reserved against the cap must.
   * @returns How many of this owner's proposals stand unanswered, leaving out `except`.
   */
  private static async openProposals(tx: typeof db | Transaction, userId: string, except: string, now?: Date): Promise<number> {
    const since = now ? new Date(now.getTime() - PROPOSAL_SLOT_HOURS * 3_600_000).toISOString() : null;
    const rows = await tx.execute(sql`
      select count(*)::int as n from ${schema.negotiations} n
      join ${schema.opportunities} o on o.id = n.opportunity_id
      where n.outcome is null and o.status = 'negotiating' and n.opportunity_id <> ${except}
        and (n.initiator_user_id = ${userId} or n.responder_user_id = ${userId})
        and (select t.seat_user_id = ${userId} and t.action = 'propose'
               and (${since}::timestamptz is null or t.created_at > ${since}::timestamptz)
             from ${schema.negotiationTurns} t
             where t.negotiation_id = n.id order by t.turn_index desc limit 1)`);
    return Number((rows as unknown as { n: number }[])[0]?.n ?? 0);
  }

  /**
   * The owner's own inbox, never anyone else's: agreed introductions waiting
   * on their decision, and how many they decide on a day over the last
   * {@link DECISION_DAYS} days (at least 1).
   */
  private static async inbox(connection: typeof db | Transaction, userId: string, now: Date): Promise<{ waiting: number; reviewsPerDay: number }> {
    const mine = sql`${schema.opportunities.actors} @> ${JSON.stringify([{ userId }])}::jsonb`;
    const [{ waiting }] = await connection.select({ waiting: count() }).from(schema.opportunities).where(and(
      eq(schema.opportunities.status, 'pending'), mine,
      sql`not exists (select 1 from ${schema.opportunityEvents} e where e.opportunity_id = ${schema.opportunities.id} and e.actor_user_id = ${userId} and e.type = 'committed')`,
    ));
    const decidedSince = new Date(dayOf(now).getTime() - (DECISION_DAYS - 1) * DAY_MS);
    const [{ decided }] = await connection.select({ decided: count() }).from(schema.opportunityEvents)
      .innerJoin(schema.opportunities, eq(schema.opportunities.id, schema.opportunityEvents.opportunityId))
      .where(and(gte(schema.opportunityEvents.at, decidedSince), mine, or(
        and(eq(schema.opportunityEvents.type, 'committed'), eq(schema.opportunityEvents.actorUserId, userId)),
        // A decline carries no actor; one after the pair was agreed is a human passing on an introduction, not a negotiation ending.
        and(eq(schema.opportunityEvents.type, 'declined'), sql`exists (select 1 from ${schema.opportunityEvents} a where a.opportunity_id = ${schema.opportunities.id} and a.type = 'agreed')`),
      )));
    return { waiting, reviewsPerDay: Math.max(1, decided / DECISION_DAYS) };
  }

  /** @returns Whether the owner is more than {@link INBOX_DAYS} days of reviews behind. */
  private static async inboxFull(tx: Transaction, userId: string, now: Date): Promise<boolean> {
    const { waiting, reviewsPerDay } = await this.inbox(tx, userId, now);
    return waiting > INBOX_DAYS * reviewsPerDay;
  }

  /** @returns How many accepts this budget paid for since the start of today (UTC). */
  private static async acceptsToday(tx: Transaction, userId: string, agentId: string, now: Date): Promise<number> {
    const [{ n }] = await tx.select({ n: count() }).from(schema.agentSpend)
      .where(and(eq(schema.agentSpend.userId, userId), eq(schema.agentSpend.agentId, agentId), gte(schema.agentSpend.createdAt, dayOf(now))));
    return n;
  }

  /**
   * Whether this owner's agent may put a proposal on the table: one it might
   * have to pay for if the counterpart accepts. Refused, only the proposer
   * learns it — nothing about the counterpart is read.
   *
   * Held here, not only in the agent, so no path skips it (discovery's
   * opening proposals, external negotiators): at most {@link OPEN_PROPOSALS}
   * standing at once, none while the owner's own inbox is full, and never
   * past the monthly cap.
   */
  static async canPropose(tx: Transaction, userId: string, agentId: string, opportunityId: string, now = clock()): Promise<boolean> {
    if (!await this.pays(tx, userId)) return true;
    await this.lock(tx, userId, agentId);
    if (await this.openProposals(tx, userId, opportunityId, now) >= OPEN_PROPOSALS) return false;
    if (await this.inboxFull(tx, userId, now)) return false;
    const monthlyCents = await this.monthlyCents(tx, userId, agentId);
    const committed = await this.spentThisMonth(tx, userId, agentId, now) + await this.reservedCents(tx, userId, opportunityId);
    return committed + ACCEPT_CENTS <= monthlyCents;
  }

  /**
   * Charge the side whose proposal was just accepted. Its proposal was
   * reserved against its cap when it was made, so this never refuses: a
   * refusal here would tell the accepting side something about the
   * proposer's budget.
   */
  static async chargeProposer(tx: Transaction, userId: string, agentId: string, opportunityId: string, intentId: string | null, now = clock()): Promise<void> {
    if (!await this.pays(tx, userId)) return;
    await this.lock(tx, userId, agentId);
    await tx.insert(schema.agentSpend).values({ userId, agentId, opportunityId, intentId, amountCents: ACCEPT_CENTS, createdAt: now })
      .onConflictDoNothing({ target: [schema.agentSpend.userId, schema.agentSpend.opportunityId] });
  }

  /** @returns The agent that takes this owner's turns now: their selected external negotiator, else the hosted seat. */
  static async executorOf(tx: Transaction, userId: string): Promise<string> {
    const [selected] = await tx.select({ id: schema.agents.id }).from(schema.agents).where(and(
      eq(schema.agents.ownerId, userId), eq(schema.agents.type, 'external'), eq(schema.agents.handleNegotiations, true), isNull(schema.agents.deletedAt),
    )).limit(1);
    return selected?.id ?? HOSTED_AGENT_ID;
  }

  /**
   * Charge the accepting agent's budget, inside the accept's transaction. Call
   * it only once the accept is known to settle the negotiation as agreed.
   *
   * @param tx - The accept's transaction.
   * @param userId - The seat whose agent accepted.
   * @param agentId - The agent that accepted, whose budget pays.
   * @param opportunityId - The opportunity it settled.
   * @param intentId - The intent that seat stood on, if any.
   * @param now - The clock.
   * @returns Whether the charge fit: under {@link DAILY_ACCEPT_LIMIT} today, the owner's own inbox not full, and under the monthly cap. When it did not, nothing was written and the caller must refuse the accept.
   */
  static async chargeAccept(tx: Transaction, userId: string, agentId: string, opportunityId: string, intentId: string | null, now = clock()): Promise<boolean> {
    if (!await this.pays(tx, userId)) return true;
    await this.lock(tx, userId, agentId);
    // The owner's own day and inbox only; nothing about the proposer is read, so a refusal tells the counterpart nothing.
    if (await this.acceptsToday(tx, userId, agentId, now) >= DAILY_ACCEPT_LIMIT) return false;
    if (await this.inboxFull(tx, userId, now)) return false;
    const monthlyCents = await this.monthlyCents(tx, userId, agentId);
    const committed = await this.spentThisMonth(tx, userId, agentId, now) + await this.reservedCents(tx, userId, opportunityId);
    if (committed + ACCEPT_CENTS > monthlyCents) return false;
    await tx.insert(schema.agentSpend).values({ userId, agentId, opportunityId, intentId, amountCents: ACCEPT_CENTS, createdAt: now })
      .onConflictDoNothing({ target: [schema.agentSpend.userId, schema.agentSpend.opportunityId] });
    return true;
  }

  /**
   * @param userId - The owner.
   * @param agentId - The agent whose budget to read.
   * @param now - The clock.
   * @returns The agent's cap, what it spent this month and today, and each intent's record.
   */
  static async status(userId: string, agentId: string, now = clock()): Promise<AgentBudgetStatus> {
    const { start, end } = monthOf(now);
    const today = dayOf(now);
    const since = new Date(Math.min(start.getTime(), today.getTime() - (RECORD_DAYS - 1) * DAY_MS));
    const monthlyCents = await this.monthlyCents(db, userId, agentId);
    const { waiting, reviewsPerDay } = await this.inbox(db, userId, now);
    const openProposals = await this.openProposals(db, userId, '', now);
    const [{ activeIntents }] = await db.select({ activeIntents: count() }).from(schema.intents).where(and(
      eq(schema.intents.userId, userId), isNull(schema.intents.archivedAt), eq(schema.intents.isPrivate, false), activeIntentLifecycleWhere(),
    ));
    const rows = await db.select({
      intentId: schema.agentSpend.intentId,
      amountCents: schema.agentSpend.amountCents,
      createdAt: schema.agentSpend.createdAt,
      status: schema.opportunities.status,
    })
      .from(schema.agentSpend)
      .innerJoin(schema.opportunities, eq(schema.opportunities.id, schema.agentSpend.opportunityId))
      .where(and(eq(schema.agentSpend.userId, userId), eq(schema.agentSpend.agentId, agentId), gte(schema.agentSpend.createdAt, since)));

    const recordFrom = today.getTime() - (RECORD_DAYS - 1) * DAY_MS;
    let spentCents = 0;
    let spentTodayCents = 0;
    let acceptsToday = 0;
    const intents = new Map<string, IntentSpendRecord>();
    for (const row of rows) {
      const at = row.createdAt.getTime();
      const isToday = at >= today.getTime();
      if (at >= start.getTime()) spentCents += row.amountCents;
      if (isToday) {
        spentTodayCents += row.amountCents;
        acceptsToday++;
      }
      if (!row.intentId || at < recordFrom) continue;
      const record = intents.get(row.intentId) ?? { intentId: row.intentId, acceptsToday: 0, accepts: 0, humanAccepted: 0, humanRejected: 0 };
      record.accepts++;
      if (isToday) record.acceptsToday++;
      if (row.status === 'accepted') record.humanAccepted++;
      if (row.status === 'rejected') record.humanRejected++;
      intents.set(row.intentId, record);
    }

    return {
      enabled: budgetEnabled() && await this.pays(db, userId),
      agentId,
      monthlyCents,
      acceptCents: ACCEPT_CENTS,
      dailyAccepts: DAILY_ACCEPTS,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      spentCents,
      spentTodayCents,
      acceptsToday,
      activeIntents,
      waiting,
      reviewsPerDay,
      openProposals,
      openProposalLimit: OPEN_PROPOSALS,
      intents: [...intents.values()],
    };
  }

  /**
   * @param userId - The owner.
   * @param agentId - The agent whose budget changes.
   * @param monthlyCents - Its new monthly cap. Lowering it below this month's spend stops further accepts; it refunds nothing.
   */
  static async setMonthly(userId: string, agentId: string, monthlyCents: number): Promise<void> {
    await db.insert(schema.agentBudgets).values({ ownerId: userId, agentId, monthlyCents, updatedAt: new Date() })
      .onConflictDoUpdate({ target: [schema.agentBudgets.ownerId, schema.agentBudgets.agentId], set: { monthlyCents, updatedAt: new Date() } });
  }
}
