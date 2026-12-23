/**
 * Stored opportunity pages: what the agents wrote and who has shared it.
 * Sharing is a single jsonb update, so two people acting at once never
 * overwrite each other.
 */
import { db, eq, schema, sql } from './database.shared';

import type { OpportunityPage, OpportunityPageContent } from '../schemas/database.schema';

const { opportunityPages } = schema;

export class OpportunityPageDatabaseAdapter {
  /** The page for an opportunity, if one has been written. */
  async get(opportunityId: string): Promise<OpportunityPage | null> {
    const [row] = await db.select().from(opportunityPages).where(eq(opportunityPages.opportunityId, opportunityId)).limit(1);
    return row ?? null;
  }

  /** The page behind a share code, if any. */
  async getByShareCode(shareCode: string): Promise<OpportunityPage | null> {
    const [row] = await db.select().from(opportunityPages).where(eq(opportunityPages.shareCode, shareCode)).limit(1);
    return row ?? null;
  }

  /**
   * Writes or rewrites a page's content. A rewrite keeps the share code,
   * and who shared it; the caller rewrites only pages nobody has shared yet.
   */
  async saveContent(opportunityId: string, content: OpportunityPageContent, sourceKey: string, shareCode: string): Promise<OpportunityPage> {
    const now = new Date();
    const [row] = await db.insert(opportunityPages)
      .values({ opportunityId, content, sourceKey, shareCode, generatedAt: now })
      .onConflictDoUpdate({
        target: opportunityPages.opportunityId,
        set: { content, sourceKey, generatedAt: now, updatedAt: now },
      })
      .returning();
    return row;
  }

  /** Shares the page from one person's side, or stops sharing it from their side. */
  async setConsent(opportunityId: string, userId: string, agree: boolean): Promise<OpportunityPage | null> {
    const [row] = await db.update(opportunityPages)
      .set({
        consents: agree
          ? sql`${opportunityPages.consents} || jsonb_build_object(${userId}::text, ${new Date().toISOString()}::text)`
          : sql`${opportunityPages.consents} - ${userId}::text`,
        updatedAt: new Date(),
      })
      .where(eq(opportunityPages.opportunityId, opportunityId))
      .returning();
    return row ?? null;
  }

}

export const opportunityPageDatabaseAdapter = new OpportunityPageDatabaseAdapter();
