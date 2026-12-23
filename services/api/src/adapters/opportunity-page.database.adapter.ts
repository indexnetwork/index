/**
 * Stored opportunity pages: what the agents wrote, who agreed to share it, and
 * which sections are kept off the shared copy. Consent and hiding are single
 * jsonb updates, so two people acting at once never overwrite each other.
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
   * consents and hidden sections; the caller rewrites only pages nobody has
   * agreed to share yet.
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

  /** Records or withdraws one person's agreement to share. */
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

  /**
   * Hides a section from the shared copy, or shows it again. Only whoever hid
   * a section can show it again.
   */
  async setHidden(opportunityId: string, userId: string, sectionKey: string, hidden: boolean): Promise<OpportunityPage | null> {
    const [row] = await db.update(opportunityPages)
      .set({
        hidden: hidden
          ? sql`${opportunityPages.hidden} || jsonb_build_object(${sectionKey}::text, ${userId}::text)`
          : sql`case when ${opportunityPages.hidden} ->> ${sectionKey}::text = ${userId}::text then ${opportunityPages.hidden} - ${sectionKey}::text else ${opportunityPages.hidden} end`,
        updatedAt: new Date(),
      })
      .where(eq(opportunityPages.opportunityId, opportunityId))
      .returning();
    return row ?? null;
  }
}

export const opportunityPageDatabaseAdapter = new OpportunityPageDatabaseAdapter();
