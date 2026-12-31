/**
 * The personal agent's pacing record: what it knows about its owner (memory)
 * and every decision it made on when an accept goes out (the decision log).
 * Only ever the owner's own rows.
 */
import { and, db, desc, eq, inArray, isNull, schema } from './database.shared';

/** Where a seeded fact comes from. */
export const INDEX_DEFAULT_SOURCE = 'index_default';

/** How many earlier decisions the personal agent rereads on a wake. */
const HISTORY = 20;

/** One fact the personal agent knows. */
export interface MemoryFactRecord {
  id: string;
  fact: string;
  source: string;
}

/** One logged decision, with what came of its opportunity since. */
export interface PastDecisionRecord {
  opportunityId: string;
  choice: 'now' | 'wait';
  reason: string;
  at: string;
  outcome: string | null;
}

/** One decision to log. */
export interface DecisionRecord {
  userId: string;
  opportunityId: string;
  intentId: string | null;
  choice: 'now' | 'wait';
  decidedBy: 'agent' | 'code';
  reason: string;
  seen: Record<string, unknown> | null;
  submitted: boolean | null;
}

export class PersonalAgentPaceDatabaseAdapter {
  /** @returns The owner's live memory facts, oldest first. */
  static async memory(userId: string): Promise<MemoryFactRecord[]> {
    return db.select({ id: schema.personalAgentMemory.id, fact: schema.personalAgentMemory.fact, source: schema.personalAgentMemory.source })
      .from(schema.personalAgentMemory)
      .where(and(eq(schema.personalAgentMemory.userId, userId), isNull(schema.personalAgentMemory.doneAt)))
      .orderBy(schema.personalAgentMemory.createdAt);
  }

  /**
   * Seed a fact once: only for an owner with no memory at all, done or not,
   * so a fact the agent retired is never seeded again.
   *
   * @returns Whether it was written.
   */
  static async seedOnce(userId: string, fact: string): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [any] = await tx.select({ id: schema.personalAgentMemory.id }).from(schema.personalAgentMemory)
        .where(eq(schema.personalAgentMemory.userId, userId)).limit(1);
      if (any) return false;
      await tx.insert(schema.personalAgentMemory).values({ userId, fact, source: INDEX_DEFAULT_SOURCE });
      return true;
    });
  }

  /** Mark these of the owner's facts as no longer applying. */
  static async markDone(userId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await db.update(schema.personalAgentMemory).set({ doneAt: new Date() })
      .where(and(eq(schema.personalAgentMemory.userId, userId), inArray(schema.personalAgentMemory.id, ids), isNull(schema.personalAgentMemory.doneAt)));
  }

  /**
   * @returns The owner's latest decision on each opportunity, each with its
   * opportunity's status now: the ones that went out first, newest first, then
   * the ones still waiting. One row per opportunity, so a long list of holds
   * never pushes out what came of the introductions that went out.
   */
  static async history(userId: string): Promise<PastDecisionRecord[]> {
    const rows = await db.selectDistinctOn([schema.personalAgentDecisions.opportunityId], {
      opportunityId: schema.personalAgentDecisions.opportunityId,
      choice: schema.personalAgentDecisions.choice,
      reason: schema.personalAgentDecisions.reason,
      at: schema.personalAgentDecisions.createdAt,
      outcome: schema.opportunities.status,
    }).from(schema.personalAgentDecisions)
      .leftJoin(schema.opportunities, eq(schema.opportunities.id, schema.personalAgentDecisions.opportunityId))
      .where(and(eq(schema.personalAgentDecisions.userId, userId), eq(schema.personalAgentDecisions.decidedBy, 'agent')))
      .orderBy(schema.personalAgentDecisions.opportunityId, desc(schema.personalAgentDecisions.createdAt));
    return rows
      .sort((a, b) => Number(b.choice === 'now') - Number(a.choice === 'now') || b.at.getTime() - a.at.getTime())
      .slice(0, HISTORY)
      .map((row) => ({
        opportunityId: row.opportunityId,
        choice: row.choice === 'now' ? 'now' : 'wait',
        reason: row.reason,
        at: row.at.toISOString(),
        outcome: row.outcome ?? null,
      }));
  }

  /**
   * Log decisions that change something: the agent holding an opportunity it
   * already held is not logged again, so each wake adds only what moved.
   */
  static async record(rows: DecisionRecord[]): Promise<void> {
    const holds = rows.filter((row) => row.choice === 'wait' && row.decidedBy === 'agent');
    let held = new Set<string>();
    if (holds.length) {
      const latest = await db.selectDistinctOn([schema.personalAgentDecisions.opportunityId], {
        opportunityId: schema.personalAgentDecisions.opportunityId,
        choice: schema.personalAgentDecisions.choice,
        decidedBy: schema.personalAgentDecisions.decidedBy,
      }).from(schema.personalAgentDecisions)
        .where(and(
          eq(schema.personalAgentDecisions.userId, holds[0].userId),
          inArray(schema.personalAgentDecisions.opportunityId, holds.map((row) => row.opportunityId)),
        ))
        .orderBy(schema.personalAgentDecisions.opportunityId, desc(schema.personalAgentDecisions.createdAt));
      held = new Set(latest.filter((row) => row.choice === 'wait' && row.decidedBy === 'agent').map((row) => row.opportunityId));
    }
    const changed = rows.filter((row) => !(row.choice === 'wait' && row.decidedBy === 'agent' && held.has(row.opportunityId)));
    if (!changed.length) return;
    await db.insert(schema.personalAgentDecisions).values(changed);
  }
}
