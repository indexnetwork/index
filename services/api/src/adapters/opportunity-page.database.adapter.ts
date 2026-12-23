/**
 * Stored opportunity pages: the two people, the link's share code, and the
 * notes and files they added.
 */
import { and, asc, db, eq, isNull, schema } from './database.shared';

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

  /** The page row for an opportunity, made on first open with its share code. */
  async ensure(opportunityId: string, parties: [string, string], shareCode: string): Promise<OpportunityPage> {
    const content: OpportunityPageContent = { parties };
    await db.insert(opportunityPages)
      .values({ opportunityId, content, shareCode })
      .onConflictDoNothing({ target: opportunityPages.opportunityId });
    const row = await this.get(opportunityId);
    if (!row) throw new Error('Opportunity page row missing after insert');
    return row;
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
