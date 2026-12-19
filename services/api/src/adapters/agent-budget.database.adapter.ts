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
import { activeIntentLifecycleWhere, and, count, db, eq, gte, isNull, schema, sql } from './database.shared';

import { SYSTEM_AGENT_IDS } from './agent.database.adapter';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What one agent accept costs, in US cents. */
export const ACCEPT_CENTS = 50;
/** The agent a hosted seat spends as: the system negotiator. */
export const HOSTED_AGENT_ID = SYSTEM_AGENT_IDS.negotiator;
/** The monthly cap an agent whose owner never chose gets, in US cents. */
export const DEFAULT_MONTHLY_CENTS = 5000;
/** How many accepts a day the agent paces toward. */
export const DAILY_ACCEPTS = 3;
/** The most an owner may set, so a typo cannot authorise thousands. */
export const MAX_MONTHLY_CENTS = 100_000;
/** How far back an intent's record reaches when the agent weighs it. */
const RECORD_DAYS = 30;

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
   * Charge the accepting agent's budget, inside the accept's transaction. Call
   * it only once the accept is known to settle the negotiation as agreed.
   *
   * @param tx - The accept's transaction.
   * @param userId - The seat whose agent accepted.
   * @param agentId - The agent that accepted, whose budget pays.
   * @param opportunityId - The opportunity it settled.
   * @param intentId - The intent that seat stood on, if any.
   * @param now - The clock.
   * @returns Whether the charge fit under the monthly cap. When it did not, nothing was written and the caller must refuse the accept.
   */
  static async chargeAccept(tx: Transaction, userId: string, agentId: string, opportunityId: string, intentId: string | null, now = new Date()): Promise<boolean> {
    // One budget's charges are decided one at a time, so the sum read below is the sum the insert lands on.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent_budget:${userId}:${agentId}`}))`);
    const monthlyCents = await this.monthlyCents(tx, userId, agentId);
    const [{ spent }] = await tx.select({ spent: sql<number>`coalesce(sum(${schema.agentSpend.amountCents}), 0)::int` })
      .from(schema.agentSpend)
      .where(and(eq(schema.agentSpend.userId, userId), eq(schema.agentSpend.agentId, agentId), gte(schema.agentSpend.createdAt, monthOf(now).start)));
    if (spent + ACCEPT_CENTS > monthlyCents) return false;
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
  static async status(userId: string, agentId: string, now = new Date()): Promise<AgentBudgetStatus> {
    const { start, end } = monthOf(now);
    const today = dayOf(now);
    const since = new Date(Math.min(start.getTime(), today.getTime() - (RECORD_DAYS - 1) * DAY_MS));
    const monthlyCents = await this.monthlyCents(db, userId, agentId);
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
      enabled: budgetEnabled(),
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
