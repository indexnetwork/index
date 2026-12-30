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
 * Months and days are UTC. The owner's agent paces itself from the owner's
 * engagement; code holds only the balance and {@link PACING_CEILING}.
 */
import { and, count, db, eq, gte, isNull, or, schema, sql } from './database.shared';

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
/** The most an owner may set, so a typo cannot authorise thousands. */
export const MAX_MONTHLY_CENTS = 100_000;
const DAY_MS = 86_400_000;

/**
 * @returns Whether charges are written and the cap enforced. Off by default, so
 * merging this changes nothing until the platform opts in.
 */
export function budgetEnabled(): boolean {
  return process.env.AGENT_BUDGET_ENABLED === 'true';
}

/** The most introductions an owner may take on in one UTC day, whichever side's yes settled them: a safety ceiling, not a pace. */
export const PACING_CEILING = 8;
/** The ceiling is the owner's, across all their agents, so its count is serialised per owner. */
const PACING_LOCK = 'pacing';
/** How far back an owner's engagement is read for pacing. */
const PACING_DAYS = 7;

/** What the suggested pace adds on top of the answers a day, so an engaged owner's pace can grow. */
const PACING_HEADROOM = 3;

/** The suggested pace for an owner whose introductions expired with no answers: a couple a day, never none. */
const PACING_QUIET = 2;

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

/** One agent's budget as that agent reads it. */
export interface AgentBudgetStatus {
  enabled: boolean;
  /** The agent this budget belongs to. */
  agentId: string;
  monthlyCents: number;
  acceptCents: number;
  periodStart: string;
  periodEnd: string;
  spentCents: number;
  /** What the agent paces its owner by. */
  pacing: PacingSignals;
}

/**
 * What an owner's agent reads to pace them, all of it the owner's own. The
 * suggested pace is input for the agent's judgement, never a cap: only
 * {@link PACING_CEILING} and the balance are enforced.
 */
export interface PacingSignals {
  /** The hard daily ceiling on introductions taken on. */
  ceiling: number;
  /** Introductions this owner took on today (UTC), from either side's yes. */
  agreementsToday: number;
  /** What the owner can still spend, in cents. */
  balanceCents: number;
  /** Introductions shown to the owner that they have not answered yet. */
  shownUnanswered: number;
  /** Yes or pass answers the owner gave over the last {@link PACING_DAYS} days. */
  answered: number;
  /** Introductions shown to the owner that expired unanswered over the same days. */
  expired: number;
  /** The window those counts cover, in days. */
  days: number;
  /** Whole days since the owner joined Index. */
  daysOnIndex: number;
  /**
   * Code's suggestion for how many introductions a day suit this owner:
   * their answers per day plus {@link PACING_HEADROOM}, so it never spirals
   * down. Null when there is no evidence yet (a new owner) — the agent's
   * starting memory covers that. {@link PACING_QUIET} when the owner has gone
   * quiet (things expire, nothing is answered).
   */
  suggestedPace: number | null;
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
  private static async spentThisMonth(tx: typeof db | Transaction, userId: string, agentId: string, now: Date): Promise<number> {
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
  private static async reservedCents(tx: typeof db | Transaction, userId: string, except: string): Promise<number> {
    return await this.standingProposals(tx, userId, except) * ACCEPT_CENTS;
  }

  /** @returns How many of this owner's proposals stand unanswered, leaving out `except`. */
  private static async standingProposals(tx: typeof db | Transaction, userId: string, except: string): Promise<number> {
    const rows = await tx.execute(sql`
      select count(*)::int as n from ${schema.negotiations} n
      join ${schema.opportunities} o on o.id = n.opportunity_id
      where n.outcome is null and o.status = 'negotiating' and n.opportunity_id <> ${except}
        and (n.initiator_user_id = ${userId} or n.responder_user_id = ${userId})
        and (select t.seat_user_id = ${userId} and t.action = 'propose'
             from ${schema.negotiationTurns} t
             where t.negotiation_id = n.id order by t.turn_index desc limit 1)`);
    return Number((rows as unknown as { n: number }[])[0]?.n ?? 0);
  }

  /** @returns Introductions shown to this owner that they have not answered yet. Only ever the owner's own. */
  private static async shownUnanswered(connection: typeof db | Transaction, userId: string): Promise<number> {
    const mine = sql`${schema.opportunities.actors} @> ${JSON.stringify([{ userId }])}::jsonb`;
    const [{ n }] = await connection.select({ n: count() }).from(schema.opportunities).where(and(
      eq(schema.opportunities.status, 'pending'), mine,
      sql`not exists (select 1 from ${schema.opportunityEvents} e where e.opportunity_id = ${schema.opportunities.id} and e.actor_user_id = ${userId} and e.type = 'committed')`,
    ));
    return n;
  }

  /** @returns How many introductions this owner took on since the start of today (UTC), across all their agents and from either side's yes. */
  private static async agreementsToday(connection: typeof db | Transaction, userId: string, now: Date): Promise<number> {
    const [{ n }] = await connection.select({ n: count() }).from(schema.agentSpend)
      .where(and(eq(schema.agentSpend.userId, userId), gte(schema.agentSpend.createdAt, dayOf(now))));
    return n;
  }

  /**
   * The owner's engagement over the last {@link PACING_DAYS} days: answers
   * (a yes or a pass on an introduction shown to them) and introductions that
   * expired on them unanswered.
   */
  private static async engagement(connection: typeof db | Transaction, userId: string, now: Date): Promise<{ answered: number; expired: number }> {
    const mine = sql`${schema.opportunities.actors} @> ${JSON.stringify([{ userId }])}::jsonb`;
    const since = new Date(now.getTime() - PACING_DAYS * DAY_MS);
    const agreed = sql`exists (select 1 from ${schema.opportunityEvents} a where a.opportunity_id = ${schema.opportunities.id} and a.type = 'agreed')`;
    const [{ answered }] = await connection.select({ answered: count() }).from(schema.opportunityEvents)
      .innerJoin(schema.opportunities, eq(schema.opportunities.id, schema.opportunityEvents.opportunityId))
      .where(and(gte(schema.opportunityEvents.at, since), mine, or(
        and(eq(schema.opportunityEvents.type, 'committed'), eq(schema.opportunityEvents.actorUserId, userId)),
        and(eq(schema.opportunityEvents.type, 'declined'), agreed),
      )));
    const [{ expired }] = await connection.select({ expired: count() }).from(schema.opportunityEvents)
      .innerJoin(schema.opportunities, eq(schema.opportunities.id, schema.opportunityEvents.opportunityId))
      .where(and(gte(schema.opportunityEvents.at, since), mine, eq(schema.opportunityEvents.type, 'expired'), agreed,
        sql`not exists (select 1 from ${schema.opportunityEvents} c where c.opportunity_id = ${schema.opportunities.id} and c.type = 'committed' and c.actor_user_id = ${userId})`));
    return { answered, expired };
  }

  /** @returns What this owner's agent paces them by. */
  private static async pacing(userId: string, agentId: string, now: Date): Promise<PacingSignals> {
    const { answered, expired } = await this.engagement(db, userId, now);
    const [user] = await db.select({ createdAt: schema.users.createdAt }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
    const daysOnIndex = user ? Math.max(0, Math.floor((now.getTime() - user.createdAt.getTime()) / DAY_MS)) : 0;
    const monthlyCents = await this.monthlyCents(db, userId, agentId);
    const balanceCents = Math.max(0, monthlyCents - await this.spentThisMonth(db, userId, agentId, now) - await this.reservedCents(db, userId, ''));
    const suggestedPace = answered > 0
      ? Math.min(PACING_CEILING, Math.ceil(answered / PACING_DAYS) + PACING_HEADROOM)
      : expired > 0 ? PACING_QUIET : null;
    return {
      ceiling: PACING_CEILING,
      agreementsToday: await this.agreementsToday(db, userId, now),
      balanceCents,
      shownUnanswered: await this.shownUnanswered(db, userId),
      answered,
      expired,
      days: PACING_DAYS,
      daysOnIndex,
      suggestedPace,
    };
  }

  /**
   * Whether this owner's agent may put a proposal on the table: one it might
   * have to pay for if the counterpart accepts. Refused, only the proposer
   * learns it — nothing about the counterpart is read.
   *
   * Held here, not only in the agent, so no path skips it (discovery's
   * opening proposals, external negotiators): none once today's
   * {@link PACING_CEILING} is reached, and never past the balance — each
   * standing proposal reserves its fee.
   */
  static async canPropose(tx: Transaction, userId: string, agentId: string, opportunityId: string, now = clock()): Promise<boolean> {
    if (!await this.pays(tx, userId)) return true;
    await this.lock(tx, userId, agentId);
    if (await this.agreementsToday(tx, userId, now) >= PACING_CEILING) return false;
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
   * @returns Whether the charge fit: under {@link PACING_CEILING} today and within the balance. When it did not, nothing was written and the caller must refuse the accept.
   */
  static async chargeAccept(tx: Transaction, userId: string, agentId: string, opportunityId: string, intentId: string | null, now = clock()): Promise<boolean> {
    if (!await this.pays(tx, userId)) return true;
    await this.lock(tx, userId, agentId);
    // The owner's own day and balance only; nothing about the proposer is read, so a refusal tells the counterpart nothing.
    await this.lock(tx, userId, PACING_LOCK);
    if (await this.agreementsToday(tx, userId, now) >= PACING_CEILING) return false;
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
   * @returns The agent's cap, what it spent this month, and what it paces its owner by.
   */
  static async status(userId: string, agentId: string, now = clock()): Promise<AgentBudgetStatus> {
    const { start, end } = monthOf(now);
    return {
      enabled: budgetEnabled() && await this.pays(db, userId),
      agentId,
      monthlyCents: await this.monthlyCents(db, userId, agentId),
      acceptCents: ACCEPT_CENTS,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      spentCents: await this.spentThisMonth(db, userId, agentId, now),
      pacing: await this.pacing(userId, agentId, now),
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
