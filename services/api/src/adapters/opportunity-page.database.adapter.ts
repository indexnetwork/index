/**
 * Stored opportunity pages: what the agents wrote, who has shared it, and
 * the notes and files the two people added.
 * Sharing is a single jsonb update, so two people acting at once never
 * overwrite each other.
 */
import { and, asc, db, eq, isNull, schema, sql } from './database.shared';

import type { OpportunityPage, OpportunityPageContent, OpportunityPageItem } from '../schemas/database.schema';

const { opportunityPages, opportunityPageItems } = schema;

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


  /** The notes and files on a page, oldest first, without removed ones. */
  async listItems(opportunityId: string): Promise<OpportunityPageItem[]> {
    return db.select().from(opportunityPageItems)
      .where(and(eq(opportunityPageItems.opportunityId, opportunityId), isNull(opportunityPageItems.deletedAt)))
      .orderBy(asc(opportunityPageItems.createdAt));
  }

  /** One live item on a page. */
  async getItem(opportunityId: string, itemId: string): Promise<OpportunityPageItem | null> {
    const [row] = await db.select().from(opportunityPageItems)
      .where(and(eq(opportunityPageItems.id, itemId), eq(opportunityPageItems.opportunityId, opportunityId), isNull(opportunityPageItems.deletedAt)))
      .limit(1);
    return row ?? null;
  }

  async addItem(item: typeof opportunityPageItems.$inferInsert): Promise<OpportunityPageItem> {
    const [row] = await db.insert(opportunityPageItems).values(item).returning();
    return row;
  }

  /** Changes who can see an item; only whoever added it. */
  async setItemPublic(opportunityId: string, itemId: string, userId: string, isPublic: boolean): Promise<OpportunityPageItem | null> {
    const [row] = await db.update(opportunityPageItems).set({ public: isPublic })
      .where(and(eq(opportunityPageItems.id, itemId), eq(opportunityPageItems.opportunityId, opportunityId), eq(opportunityPageItems.userId, userId), isNull(opportunityPageItems.deletedAt)))
      .returning();
    return row ?? null;
  }

  /** Removes an item (soft delete); only whoever added it. */
  async removeItem(opportunityId: string, itemId: string, userId: string): Promise<boolean> {
    const rows = await db.update(opportunityPageItems).set({ deletedAt: new Date() })
      .where(and(eq(opportunityPageItems.id, itemId), eq(opportunityPageItems.opportunityId, opportunityId), eq(opportunityPageItems.userId, userId), isNull(opportunityPageItems.deletedAt)))
      .returning({ id: opportunityPageItems.id });
    return rows.length > 0;
  }
}

export const opportunityPageDatabaseAdapter = new OpportunityPageDatabaseAdapter();
