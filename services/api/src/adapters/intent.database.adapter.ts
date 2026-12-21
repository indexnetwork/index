import { buildProfileFromUser, schema, ActiveIntentRow, ArchiveResultShape, CreateIntentInput, CreatedIntentRow, IntentLifecycleStatus, IntentListRow, UpdateIntentInput, activeIntentLifecycleWhere, activeOwnIntentsWhere, and, count, db, desc, eq, inArray, isNull, logger, or, ownIntentsListWhere, sql } from './database.shared';

import { IntentEvents } from '../events/intent.event';
import { emitOpportunityTransitionBestEffort } from '../events/opportunity.event';
import { canApplyExpectedIntentUpdate, computeIntentFingerprint } from '../lib/intent/intent.fingerprint';
import { publishUserEvent, publishUserInvalidation, type IntentLifecycleWireStatus } from '../lib/user-events';
import { publishIntentsAddedToNetwork } from '../lib/steward/steward-events';
import { recordOpportunityEvent } from '../lib/opportunity/opportunity.command';
import { negotiationDatabaseAdapter } from './negotiation.database.adapter';


const LIFECYCLE_WIRE_COPY: Record<IntentLifecycleWireStatus, { title: string; body: string }> = {
  active: { title: 'Intent resumed', body: 'Discovery is running for this intent again.' },
  paused: { title: 'Intent paused', body: 'Discovery and negotiations are on hold.' },
  archived: { title: 'Intent removed', body: 'This intent is no longer active.' },
};

/**
 * Tell an intent's owner that its effective state changed, so an agent holding
 * the seat stops or resumes work without waiting for a poll.
 *
 * Called after the writing transaction commits and never inside it: a failed
 * publish must not roll back a transition that already happened, so delivery
 * errors are logged and swallowed.
 *
 * @param userId - The intent owner, whose channel carries the frame.
 * @param intentId - The intent whose state changed.
 * @param status - Its effective state as agents see it.
 * @param lifecycleVersionMs - Monotonic version, letting agents order frames.
 */
async function publishIntentLifecycle(
  userId: string,
  intentId: string,
  status: IntentLifecycleWireStatus,
  lifecycleVersionMs: number,
): Promise<void> {
  try {
    await publishUserEvent(userId, {
      type: 'intent.lifecycle',
      id: `${intentId}:${lifecycleVersionMs}`,
      ...LIFECYCLE_WIRE_COPY[status],
      data: { intentId, status, lifecycleVersionMs },
    });
  } catch (error: unknown) {
    logger.error('Failed to publish intent lifecycle event', {
      intentId,
      status,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await negotiationDatabaseAdapter.notifyIntentNegotiations(intentId);
}

export class IntentDatabaseAdapter {
  /** @param userId - Restrict event-triggered discovery to this owner. @returns Active intents and confirmed profile facts. */
  async listAgentPrincipals(userId?: string) {
    const rows = await db.select({ userId: schema.users.id, name: schema.users.name, intro: schema.users.intro,
      location: schema.users.location, onboarding: schema.users.onboarding, intentId: schema.intents.id, intent: schema.intents.payload })
      .from(schema.intents).innerJoin(schema.users, eq(schema.users.id, schema.intents.userId))
      .where(and(isNull(schema.intents.archivedAt), activeIntentLifecycleWhere(), userId ? eq(schema.intents.userId, userId) : undefined))
      .orderBy(schema.users.name, schema.intents.createdAt);
    return rows.map((row) => ({ userId: row.userId, name: row.name, intentId: row.intentId, intent: row.intent,
      confirmedProfile: row.onboarding?.profileConfirmedAt ? { name: row.name, intro: row.intro, location: row.location } : null }));
  }

  /**
   * Retrieve a single user_context row (global when networkId is null), or null.
   * Mirrors {@link ChatDatabaseAdapter.getUserContext} for the intent graph.
   */
  async getUserContext(userId: string, _networkId: string | null) {
    const profile = await buildProfileFromUser(userId);
    if (!profile) return null;
    const text = [profile.identity.bio, profile.identity.name, profile.identity.location]
      .map((s) => s?.trim()).filter(Boolean).join(' ');
    if (!text) return null;
    return { id: userId, text, embedding: [] as number[], generatedAt: new Date() };
  }

  async getActiveIntents(userId: string): Promise<ActiveIntentRow[]> {
    try {
      const result = await db.select({
        id: schema.intents.id,
        payload: schema.intents.payload,
        summary: schema.intents.summary,
        createdAt: schema.intents.createdAt,
      })
        .from(schema.intents)
        .where(activeOwnIntentsWhere(userId))
        .orderBy(desc(schema.intents.createdAt));
      return result;
    } catch (error: unknown) {
      logger.error('IntentDatabaseAdapter.getActiveIntents error', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  async createIntent(data: CreateIntentInput): Promise<CreatedIntentRow> {
    try {
      const [created] = await db.insert(schema.intents)
        .values({
          userId: data.userId,
          payload: data.payload,
          summary: data.summary ?? null,
          embedding: data.embedding,
          isPrivate: data.isPrivate ?? false,
          sourceType: data.sourceType,
          sourceId: data.sourceId,
          // Null means unmeasured; only omitted fields may use database defaults.
          semanticEntropy: data.semanticEntropy,
          referentialAnchor: data.referentialAnchor,
          felicityAuthority: data.felicityAuthority,
          felicitySincerity: data.felicitySincerity,
          felicityClarity: data.felicityClarity,
          intentMode: data.intentMode,
          speechActType: data.speechActType,
          allowedSeats: data.allowedSeats,
        })
        .returning({
          id: schema.intents.id,
          payload: schema.intents.payload,
          summary: schema.intents.summary,
          isPrivate: schema.intents.isPrivate,
          createdAt: schema.intents.createdAt,
          updatedAt: schema.intents.updatedAt,
          userId: schema.intents.userId,
        });
      if (!created) throw new Error('Insert did not return a row');
      await publishUserInvalidation(created.userId, 'intent.created', created.id);
      return created;
    } catch (error: unknown) {
      logger.error('IntentDatabaseAdapter.createIntent error', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Apply measurements only to the exact saved text that was scored.
   * @param intentId - Saved intent.
   * @param userId - Expected owner.
   * @param payload - Exact description sent to the scorer.
   * @param metadata - Semantic measurements; never content or lifecycle fields.
   * @returns Once the conditional metadata write finishes.
   */
  async updateSemanticMetadata(
    intentId: string,
    userId: string,
    payload: string,
    metadata: Pick<CreateIntentInput, 'semanticEntropy' | 'referentialAnchor' | 'felicityAuthority' | 'felicitySincerity' | 'felicityClarity' | 'intentMode' | 'speechActType'>,
  ): Promise<void> {
    await db.update(schema.intents).set(metadata).where(and(
      eq(schema.intents.id, intentId), eq(schema.intents.userId, userId), eq(schema.intents.payload, payload),
    ));
  }

  async updateIntent(intentId: string, data: UpdateIntentInput): Promise<CreatedIntentRow | null> {
    try {
      const updateData: Record<string, unknown> = { updatedAt: new Date() };
      if (data.payload !== undefined) updateData.payload = data.payload;
      // New words are a new ask: its introduction potential is judged again.
      if (data.payload !== undefined) updateData.introPotential = null;
      if (data.summary !== undefined) updateData.summary = data.summary;
      if (data.embedding !== undefined) updateData.embedding = data.embedding;
      if (data.isPrivate !== undefined) updateData.isPrivate = data.isPrivate;
      if (data.sourceType !== undefined) updateData.sourceType = data.sourceType;
      if (data.sourceId !== undefined) updateData.sourceId = data.sourceId;
      if (data.semanticEntropy !== undefined) updateData.semanticEntropy = data.semanticEntropy;
      if (data.referentialAnchor !== undefined) updateData.referentialAnchor = data.referentialAnchor;
      if (data.felicityAuthority !== undefined) updateData.felicityAuthority = data.felicityAuthority;
      if (data.felicitySincerity !== undefined) updateData.felicitySincerity = data.felicitySincerity;
      if (data.felicityClarity !== undefined) updateData.felicityClarity = data.felicityClarity;
      if (data.intentMode !== undefined) updateData.intentMode = data.intentMode;
      if (data.speechActType !== undefined) updateData.speechActType = data.speechActType;
      if (data.allowedSeats !== undefined) updateData.allowedSeats = data.allowedSeats;

      const result = await db.transaction(async (tx) => {
        const [before] = await tx.select({
          payload: schema.intents.payload,
          summary: schema.intents.summary,
          userId: schema.intents.userId,
          status: schema.intents.status,
          archivedAt: schema.intents.archivedAt,
        }).from(schema.intents).where(eq(schema.intents.id, intentId)).limit(1).for('update');
        if (!before) return null;
        const oldFingerprint = computeIntentFingerprint(before.payload, before.summary);
        if (!canApplyExpectedIntentUpdate(
          before,
          data.expectedIntentFingerprint,
          data.expectedIntentUserId,
        )) return null;
        const [updated] = await tx.update(schema.intents)
          .set(updateData)
          .where(eq(schema.intents.id, intentId))
          .returning({
            id: schema.intents.id,
            payload: schema.intents.payload,
            summary: schema.intents.summary,
            isPrivate: schema.intents.isPrivate,
            createdAt: schema.intents.createdAt,
            updatedAt: schema.intents.updatedAt,
            userId: schema.intents.userId,
          });
        if (!updated) return null;
        return {
          updated,
          oldFingerprint,
          newFingerprint: computeIntentFingerprint(updated.payload, updated.summary),
        };
      });
      if (!result) return null;
      if (result.oldFingerprint !== result.newFingerprint) {
        await publishUserInvalidation(result.updated.userId, 'intent.updated', intentId);
        await IntentEvents.onMaterialUpdated({
          intentId,
          userId: result.updated.userId,
          oldFingerprint: result.oldFingerprint,
          newFingerprint: result.newFingerprint,
        });
      }
      return result.updated;
    } catch (error: unknown) {
      logger.error('IntentDatabaseAdapter.updateIntent error', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * Atomically transition an owned intent between active and paused.
   * The row is locked for the transaction, terminal/archived records are
   * rejected, and an optional network scope is enforced again in the UPDATE.
   * Idempotent calls preserve `updatedAt`; real transitions advance it
   * monotonically so the timestamp is a stable resume-dedup lifecycle version.
   *
   * @param input - Owner, intent, target status, and optional bound network.
   * @returns The transition outcome and stable lifecycle version on success.
   */
  async transitionIntentLifecycle(input: {
    intentId: string;
    userId: string;
    status: 'active' | 'paused';
    networkScopeId?: string | null;
    expectedUpdatedAtMs?: number;
  }): Promise<
    | { kind: 'success'; id: string; status: 'active' | 'paused'; changed: boolean; lifecycleVersionMs: number }
    | { kind: 'not_found' }
    | { kind: 'scope_violation' }
    | { kind: 'stale' }
    | { kind: 'conflict'; status: IntentLifecycleStatus | null; archived: boolean }
  > {
    const outcome = await db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: schema.intents.id,
          status: schema.intents.status,
          archivedAt: schema.intents.archivedAt,
          updatedAt: schema.intents.updatedAt,
        })
        .from(schema.intents)
        .where(and(
          eq(schema.intents.id, input.intentId),
          eq(schema.intents.userId, input.userId),
        ))
        .limit(1)
        .for('update');
      const current = rows[0];
      if (!current) return { kind: 'not_found' } as const;

      if (input.expectedUpdatedAtMs !== undefined && current.updatedAt.getTime() !== input.expectedUpdatedAtMs) {
        return { kind: 'stale' } as const;
      }

      if (input.networkScopeId) {
        const scoped = await tx
          .select({ intentId: schema.intentNetworks.intentId })
          .from(schema.intentNetworks)
          .where(and(
            eq(schema.intentNetworks.intentId, input.intentId),
            eq(schema.intentNetworks.networkId, input.networkScopeId),
          ))
          .limit(1);
        if (scoped.length === 0) return { kind: 'scope_violation' } as const;
      }

      if (current.archivedAt) {
        return {
          kind: 'conflict',
          status: current.status,
          archived: current.archivedAt !== null,
        } as const;
      }

      const normalizedCurrent = current.status ?? 'active';
      if (normalizedCurrent === input.status) {
        return {
          kind: 'success',
          id: current.id,
          status: input.status,
          changed: false,
          lifecycleVersionMs: current.updatedAt.getTime(),
        } as const;
      }

      const updatedAt = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
      const scopeCondition = input.networkScopeId
        ? sql`EXISTS (
            SELECT 1 FROM ${schema.intentNetworks} lifecycle_scope
            WHERE lifecycle_scope.intent_id = ${schema.intents.id}
              AND lifecycle_scope.network_id = ${input.networkScopeId}
          )`
        : sql`true`;
      const [updated] = await tx
        .update(schema.intents)
        .set({ status: input.status, updatedAt })
        .where(and(
          eq(schema.intents.id, input.intentId),
          eq(schema.intents.userId, input.userId),
          isNull(schema.intents.archivedAt),
          scopeCondition,
        ))
        .returning({
          id: schema.intents.id,
          status: schema.intents.status,
          updatedAt: schema.intents.updatedAt,
        });
      if (!updated) {
        return input.networkScopeId
          ? { kind: 'scope_violation' } as const
          : { kind: 'not_found' } as const;
      }
      return {
        kind: 'success',
        id: updated.id,
        status: updated.status as 'active' | 'paused',
        changed: true,
        lifecycleVersionMs: updated.updatedAt.getTime(),
      } as const;
    });

    if (outcome.kind === 'success' && outcome.changed) {
      await publishIntentLifecycle(input.userId, outcome.id, outcome.status, outcome.lifecycleVersionMs);
    }
    return outcome;
  }

  /**
   * Compare-and-set a resume made by this request back to paused when its
   * enqueue acknowledgement fails. The lifecycle version makes this a narrow
   * compensation: a concurrent lifecycle write is never overwritten.
   *
   * @param input - Resume owner, scope, and exact lifecycle version to undo.
   * @returns The authoritative visible lifecycle state, or null if no longer visible.
   */
  async compensateFailedResume(input: {
    intentId: string;
    userId: string;
    lifecycleVersionMs: number;
    networkScopeId?: string | null;
  }): Promise<{ status: IntentLifecycleStatus; lifecycleVersionMs: number } | null> {
    const scopeCondition = input.networkScopeId
      ? sql`EXISTS (
          SELECT 1 FROM ${schema.intentNetworks} lifecycle_scope
          WHERE lifecycle_scope.intent_id = ${schema.intents.id}
            AND lifecycle_scope.network_id = ${input.networkScopeId}
        )`
      : sql`true`;
    const expectedUpdatedAt = new Date(input.lifecycleVersionMs);
    const compensatedAt = new Date(Math.max(Date.now(), input.lifecycleVersionMs + 1));
    const [compensated] = await db
      .update(schema.intents)
      .set({ status: 'paused', updatedAt: compensatedAt })
      .where(and(
        eq(schema.intents.id, input.intentId),
        eq(schema.intents.userId, input.userId),
        eq(schema.intents.status, 'active'),
        isNull(schema.intents.archivedAt),
        eq(schema.intents.updatedAt, expectedUpdatedAt),
        scopeCondition,
      ))
      .returning({
        status: schema.intents.status,
        updatedAt: schema.intents.updatedAt,
      });
    if (compensated) {
      const lifecycleVersionMs = compensated.updatedAt.getTime();
      await publishIntentLifecycle(input.userId, input.intentId, 'paused', lifecycleVersionMs);
      return {
        status: compensated.status as IntentLifecycleStatus,
        lifecycleVersionMs,
      };
    }

    const [current] = await db
      .select({ status: schema.intents.status, updatedAt: schema.intents.updatedAt })
      .from(schema.intents)
      .where(and(
        eq(schema.intents.id, input.intentId),
        eq(schema.intents.userId, input.userId),
        scopeCondition,
      ))
      .limit(1);
    if (!current) return null;
    return {
      status: current.status ?? 'active',
      lifecycleVersionMs: current.updatedAt.getTime(),
    };
  }

  async archiveIntent(intentId: string): Promise<ArchiveResultShape> {
    try {
      const [archived] = await db.update(schema.intents)
        .set({ archivedAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.intents.id, intentId))
        .returning({
          id: schema.intents.id,
          userId: schema.intents.userId,
          updatedAt: schema.intents.updatedAt,
        });
      if (!archived) return { success: false, error: 'Intent not found' };
      await publishIntentLifecycle(archived.userId, archived.id, 'archived', archived.updatedAt.getTime());
      return { success: true };
    } catch (error: unknown) {
      logger.error('IntentDatabaseAdapter.archiveIntent error', { error: error instanceof Error ? error.message : String(error) });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  async deleteIntentNetworkAssociations(intentId: string): Promise<void> {
    await db.delete(schema.intentNetworks)
      .where(eq(schema.intentNetworks.intentId, intentId));
  }

  /**
   * Expires all non-expired opportunities where the given intent appears in the actors JSONB array.
   * @param intentId - The intent ID to match inside actors[].intent
   * @returns The number of opportunities expired
   */
  async expireOpportunitiesByIntentActor(intentId: string): Promise<number> {
    const rows = await db
      .select({ id: schema.opportunities.id })
      .from(schema.opportunities)
      .where(and(
        sql`${schema.opportunities.actors} @> ${JSON.stringify([{ intent: intentId }])}::jsonb`,
        inArray(schema.opportunities.status, ['negotiating', 'pending']),
      ));
    const expiredIds: string[] = [];
    for (const row of rows) {
      const applied = await recordOpportunityEvent(row.id, { type: 'expired', actorUserId: null });
      if (applied.ok) expiredIds.push(row.id);
    }
    await negotiationDatabaseAdapter.closeForOpportunities(expiredIds);
    for (const id of expiredIds) emitOpportunityTransitionBestEffort({ id, status: 'expired' });
    return expiredIds.length;
  }

  async getIntentsInNetworkForMember(userId: string, networkNameOrId: string): Promise<ActiveIntentRow[]> {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let networkId: string | null;

    if (uuidRegex.test(networkNameOrId.trim())) {
      const membership = await db
        .select({ networkId: schema.networkMembers.networkId })
        .from(schema.networkMembers)
        .innerJoin(schema.networks, eq(schema.networkMembers.networkId, schema.networks.id))
        .where(
          and(
            eq(schema.networkMembers.userId, userId),
            eq(schema.networkMembers.networkId, networkNameOrId.trim()),
            isNull(schema.networks.deletedAt)
          )
        )
        .limit(1);
      networkId = membership[0]?.networkId ?? null;
    } else {
      const memberships = await db
        .select({
          networkId: schema.networkMembers.networkId,
          networkTitle: schema.networks.title,
        })
        .from(schema.networkMembers)
        .innerJoin(schema.networks, eq(schema.networkMembers.networkId, schema.networks.id))
        .where(
          and(
            eq(schema.networkMembers.userId, userId),
            isNull(schema.networks.deletedAt)
          )
        );
      const needle = networkNameOrId.trim().toLowerCase();
      const match = memberships.find(
        (m) => (m.networkTitle ?? '').toLowerCase() === needle || (m.networkTitle ?? '').toLowerCase().includes(needle)
      );
      networkId = match?.networkId ?? null;
    }

    if (!networkId) {
      return [];
    }

    try {
      const result = await db
        .select({
          id: schema.intents.id,
          payload: schema.intents.payload,
          summary: schema.intents.summary,
          createdAt: schema.intents.createdAt,
          relevancyScore: schema.intentNetworks.relevancyScore,
        })
        .from(schema.intents)
        .innerJoin(schema.intentNetworks, eq(schema.intents.id, schema.intentNetworks.intentId))
        .where(
          and(
            eq(schema.intentNetworks.networkId, networkId),
            eq(schema.intentNetworks.visibility, 'networks_only'),
            eq(schema.intents.userId, userId),
            eq(schema.intents.isPrivate, false),
            isNull(schema.intents.archivedAt),
            activeIntentLifecycleWhere(),
          )
        );
      return result.map((r) => ({
        id: r.id,
        payload: r.payload,
        summary: r.summary,
        createdAt: r.createdAt,
        relevancyScore: r.relevancyScore != null ? Number(r.relevancyScore) : null,
      }));
    } catch (error: unknown) {
      logger.error('IntentDatabaseAdapter.getIntentsInNetworkForMember error', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  async listIntents(userId: string, options: {
    page: number;
    limit: number;
    archived: boolean;
    sourceType?: string;
    q?: string;
  }): Promise<{ rows: IntentListRow[]; total: number; totalWaitingOpportunities: number }> {
    const offset = (options.page - 1) * options.limit;
    const where = ownIntentsListWhere(userId, { archived: options.archived, sourceType: options.sourceType, q: options.q });

    const [rows, totalResult] = await Promise.all([
      db.select({
        id: schema.intents.id,
        payload: schema.intents.payload,
        summary: schema.intents.summary,
        status: schema.intents.status,
        isPrivate: schema.intents.isPrivate,
        createdAt: schema.intents.createdAt,
        updatedAt: schema.intents.updatedAt,
        archivedAt: schema.intents.archivedAt,
        sourceType: schema.intents.sourceType,
        sourceId: schema.intents.sourceId,
        allowedSeats: schema.intents.allowedSeats,
        firstDiscoverySucceededAt: schema.intents.firstDiscoverySucceededAt,
      })
        .from(schema.intents)
        .where(where)
        .orderBy(desc(schema.intents.createdAt))
        .offset(offset)
        .limit(options.limit),
      db.select({ count: count() }).from(schema.intents).where(where),
    ]);

    const { rows: withExtras, totalWaitingOpportunities } = await this.attachIntentExtras(rows, userId);
    return {
      rows: withExtras,
      total: Number(totalResult[0]?.count ?? 0),
      totalWaitingOpportunities,
    };
  }

  /**
   * Enrich a page of intent list rows with their registered networks, the
   * per-intent waiting-opportunity and unanswered-question counts the shelf
   * badge sums, and the fresh-intent discovery state. Runs the grouped queries
   * in parallel and joins in memory, so it stays O(1) round-trips regardless
   * of page size.
   *
   * @param rows - The paginated base intent rows to enrich.
   * @param userId - Owner, used to scope the waiting-opportunity actor match.
   * @returns The rows with `networks`, `waitingOpportunityCount`, and
   *   `pendingQuestionCount` populated (empty/zero when none), plus a
   *   deduplicated total of waiting opportunities across the page's intents.
   */
  private async attachIntentExtras(
    rows: (Omit<IntentListRow, 'networks' | 'waitingOpportunityCount' | 'pendingQuestionCount' | 'warming'> & {
      /** Stamped by the discovery queue on first successful discovery (IND-482). */
      firstDiscoverySucceededAt: Date | null;
    })[],
    userId: string,
  ): Promise<{ rows: IntentListRow[]; totalWaitingOpportunities: number }> {
    if (rows.length === 0) return { rows: [], totalWaitingOpportunities: 0 };
    const intentIds = rows.map(r => r.id);
    const warmingCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [networks, countResult, questions] = await Promise.all([
      this.networksByIntent(intentIds),
      this.countsByIntent(intentIds, userId),
      this.pendingQuestionsByIntent(intentIds, userId),
    ]);
    return {
      rows: rows.map(({ firstDiscoverySucceededAt, ...r }) => ({
        ...r,
        networks: networks.get(r.id) ?? [],
        waitingOpportunityCount: countResult.byIntent.get(r.id)?.opportunities ?? 0,
        pendingQuestionCount: questions.get(r.id) ?? 0,
        warming: r.createdAt > warmingCutoff
          && firstDiscoverySucceededAt == null,
      })),
      totalWaitingOpportunities: countResult.totalWaitingOpportunities,
    };
  }


  /**
   * Group each intent's registered networks (excluding soft-deleted networks)
   * into a map, in a single query.
   */
  private async networksByIntent(intentIds: string[]): Promise<Map<string, { id: string; title: string; visibility: 'networks_only' | 'mutuals_only' }[]>> {
    const byIntent = new Map<string, { id: string; title: string; visibility: 'networks_only' | 'mutuals_only' }[]>();
    if (intentIds.length === 0) return byIntent;
    const memberships = await db
      .select({
        intentId: schema.intentNetworks.intentId,
        networkId: schema.networks.id,
        title: schema.networks.title,
        visibility: schema.intentNetworks.visibility,
      })
      .from(schema.intentNetworks)
      .innerJoin(schema.networks, eq(schema.intentNetworks.networkId, schema.networks.id))
      .where(and(
        inArray(schema.intentNetworks.intentId, intentIds),
        isNull(schema.networks.deletedAt),
      ));
    for (const m of memberships) {
      const list = byIntent.get(m.intentId) ?? [];
      list.push({ id: m.networkId, title: m.title, visibility: m.visibility });
      byIntent.set(m.intentId, list);
    }
    return byIntent;
  }

  /**
   * Per-intent counts of opportunities awaiting the viewer: pending, not yet
   * accepted by them, and with no chat already open between the two. The query also
   * returns one deduplicated total across every requested intent. Every
   * requested ID is present in the returned map (zero when it has none).
   */
  private async countsByIntent(
    intentIds: string[],
    userId: string,
  ): Promise<{
    byIntent: Map<string, { opportunities: number }>;
    totalWaitingOpportunities: number;
  }> {
    const byIntent = new Map<string, { opportunities: number }>();
    if (intentIds.length === 0) return { byIntent, totalWaitingOpportunities: 0 };
    for (const id of intentIds) byIntent.set(id, { opportunities: 0 });
    const idList = sql.join(intentIds.map(id => sql`${id}`), sql`, `);

    const oppRows = await db.execute(sql`
      WITH matching AS (
        SELECT DISTINCT
          ${schema.opportunities.id} AS opportunity_id,
          requested.intent_id
        FROM ${schema.opportunities}
        CROSS JOIN LATERAL jsonb_array_elements(${schema.opportunities.actors}) AS actor
        CROSS JOIN LATERAL unnest(ARRAY[${idList}]::text[]) AS requested(intent_id)
        WHERE ${schema.opportunities.status} = 'pending'
          AND actor->>'userId' = ${userId}
          AND NOT EXISTS (
            SELECT 1 FROM opportunity_events committed
            WHERE committed.opportunity_id = ${schema.opportunities.id}
              AND committed.type = 'committed'
              AND committed.actor_user_id = ${userId}
          )
          -- A match with someone the owner already chats with awaits nothing.
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(${schema.opportunities.actors}) AS peer
            JOIN conversation_participants mine
              ON mine.participant_id = ${userId} AND mine.participant_type = 'user'
            JOIN conversation_participants theirs
              ON theirs.conversation_id = mine.conversation_id
             AND theirs.participant_id = peer->>'userId'
             AND theirs.participant_type = 'user'
            WHERE peer->>'userId' <> ${userId}
          )
          AND (
            ${schema.opportunities.detection}->>'triggeredBy' = requested.intent_id
            OR actor->>'intent' = requested.intent_id
          )
      )
      SELECT intent_id, COUNT(DISTINCT opportunity_id)::int AS cnt
      FROM matching
      GROUP BY GROUPING SETS ((intent_id), ())
    `) as unknown as Array<{ intent_id: string | null; cnt: number }>;

    let totalWaitingOpportunities = 0;
    for (const r of oppRows) {
      if (r.intent_id == null) {
        totalWaitingOpportunities = Number(r.cnt);
        continue;
      }
      const entry = byIntent.get(r.intent_id);
      if (entry) entry.opportunities = Number(r.cnt);
    }
    return { byIntent, totalWaitingOpportunities };
  }

  /**
   * Unanswered agent questions on each intent, matching the agent-DM queue:
   * a question stays open until a later answer or expire names it.
   *
   * @param intentIds - Intents on this page.
   * @param userId - Owner, whose single agent DM holds every intent's questions.
   * @returns A count for every requested id, zero when none are open.
   */
  private async pendingQuestionsByIntent(intentIds: string[], userId: string): Promise<Map<string, number>> {
    const byIntent = new Map<string, number>();
    for (const id of intentIds) byIntent.set(id, 0);
    if (intentIds.length === 0) return byIntent;
    const idList = sql.join(intentIds.map(id => sql`${id}`), sql`, `);
    const rows = await db.execute(sql`
      SELECT asked.metadata->>'intentId' AS intent_id, COUNT(*)::int AS cnt
      FROM ${schema.messages} AS asked
      INNER JOIN ${schema.conversations} AS dm
        ON dm.id = asked.conversation_id
      WHERE dm.dm_pair = ${`agent-dm:${userId}`}
        AND asked.metadata->>'intentId' IN (${idList})
        AND asked.metadata->'principalMessage'->>'kind' = 'question'
        AND NOT EXISTS (
          SELECT 1
          FROM ${schema.messages} AS retired
          WHERE retired.conversation_id = asked.conversation_id
            AND retired.metadata->>'intentId' = asked.metadata->>'intentId'
            AND retired.metadata->'principalMessage'->>'kind' IN ('answer', 'expire')
            AND retired.metadata->'principalMessage'->>'questionId' = COALESCE(
              asked.metadata->'principalMessage'->>'questionId',
              asked.id
            )
            AND (retired.created_at, retired.id) > (asked.created_at, asked.id)
        )
      GROUP BY intent_id
    `) as unknown as Array<{ intent_id: string; cnt: number }>;
    for (const row of rows) {
      if (byIntent.has(row.intent_id)) byIntent.set(row.intent_id, Number(row.cnt));
    }
    return byIntent;
  }

  /** @returns Whether the owned intent now excludes that person. */
  async excludeUser(intentId: string, userId: string, excludedUserId: string): Promise<boolean> {
    const owned = await this.getIntentById(intentId, userId);
    if (!owned) return false;
    await db.insert(schema.intentExclusions).values({ intentId, excludedUserId }).onConflictDoNothing();
    return true;
  }

  /** @returns Whether the owned intent no longer excludes that person. */
  async unexcludeUser(intentId: string, userId: string, excludedUserId: string): Promise<boolean> {
    const owned = await this.getIntentById(intentId, userId);
    if (!owned) return false;
    await db.delete(schema.intentExclusions).where(and(
      eq(schema.intentExclusions.intentId, intentId),
      eq(schema.intentExclusions.excludedUserId, excludedUserId),
    ));
    return true;
  }

  async getIntentById(intentId: string, userId: string): Promise<IntentListRow | null> {
    const row = await db.select({
      id: schema.intents.id,
      payload: schema.intents.payload,
      summary: schema.intents.summary,
      status: schema.intents.status,
      isPrivate: schema.intents.isPrivate,
      createdAt: schema.intents.createdAt,
      updatedAt: schema.intents.updatedAt,
      archivedAt: schema.intents.archivedAt,
      sourceType: schema.intents.sourceType,
      sourceId: schema.intents.sourceId,
      allowedSeats: schema.intents.allowedSeats,
      firstDiscoverySucceededAt: schema.intents.firstDiscoverySucceededAt,
    })
      .from(schema.intents)
      .where(and(eq(schema.intents.id, intentId), eq(schema.intents.userId, userId)))
      .limit(1);

    if (!row[0]) return null;
    const { rows: [withExtras] } = await this.attachIntentExtras(row, userId);
    return withExtras ?? null;
  }

  /**
   * Resolve an intent ID from a full UUID or short prefix.
   * @param idOrPrefix - Full UUID or prefix (e.g. first 8 chars)
   * @param userId - The owning user's ID (for ownership scoping)
   * @returns Object with resolved id, or null/ambiguous status
   */
  async resolveIntentId(
    idOrPrefix: string,
    userId: string,
  ): Promise<{ id: string } | { ambiguous: true } | null> {
    const normalized = idOrPrefix.trim().toLowerCase();
    const isFullUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized);
    if (isFullUuid) {
      return { id: normalized };
    }
    const rows = await db.select({ id: schema.intents.id })
      .from(schema.intents)
      .where(and(
        sql`${schema.intents.id} LIKE ${normalized + '%'}`,
        eq(schema.intents.userId, userId),
      ))
      .limit(2);
    if (rows.length === 0) return null;
    if (rows.length > 1) return { ambiguous: true };
    return { id: rows[0].id };
  }

  async isOwnedByUser(intentId: string, userId: string): Promise<boolean> {
    const row = await db.select({ id: schema.intents.id })
      .from(schema.intents)
      .where(and(eq(schema.intents.id, intentId), eq(schema.intents.userId, userId)))
      .limit(1);
    return row.length > 0;
  }

  /**
   * Read discovered candidate intents with the facts an agent needs to judge
   * them. A later search can return the same people. Whether an opportunity
   * already exists is decided when one is opened, not here.
   *
   * @param _intentId - The searching intent. Kept so callers stay stable.
   * @param candidateIntentIds - Candidate intent ids from vector retrieval.
   * @returns One row per candidate, with its statement, owner, and whether that owner has joined Index.
   */
  async listCounterpartyCandidates(
    _intentId: string,
    candidateIntentIds: string[],
  ): Promise<{ id: string; userId: string; name: string; bio: string | null; location: string | null; statement: string; joined: boolean }[]> {
    if (candidateIntentIds.length === 0) return [];

    return db.select({
      id: schema.intents.id,
      userId: schema.intents.userId,
      name: schema.users.name,
      bio: schema.users.intro,
      location: schema.users.location,
      statement: schema.intents.payload,
      joined: schema.users.emailVerified,
    })
      .from(schema.intents)
      .innerJoin(schema.users, eq(schema.users.id, schema.intents.userId))
      .where(and(inArray(schema.intents.id, candidateIntentIds), isNull(schema.users.deletedAt)));
  }

  /**
   * Associates an intent with a network (inserts intent_networks row).
   * @param intentId - The intent identifier.
   * @param networkId - The network identifier.
   * @returns Promise that resolves when the row is inserted.
   * @throws May throw on database insertion errors (db.insert/schema.intentNetworks).
   */
  async assignIntentToNetwork(
    intentId: string,
    networkId: string,
    relevancyScore?: number,
    assignmentMetadata?: import('@indexnetwork/protocol').NetworkAssignmentMetadata,
    visibility?: import('../schemas/database.schema').AssignmentVisibility,
  ): Promise<void> {
    const [row] = await db.insert(schema.intentNetworks)
      .values({
        intentId,
        networkId,
        relevancyScore: relevancyScore != null ? String(relevancyScore) : null,
        ...(assignmentMetadata !== undefined ? { assignmentMetadata } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
      })
      .onConflictDoUpdate({
        target: [schema.intentNetworks.intentId, schema.intentNetworks.networkId],
        set: {
          relevancyScore: relevancyScore != null ? String(relevancyScore) : null,
          ...(assignmentMetadata !== undefined ? { assignmentMetadata } : {}),
          ...(visibility !== undefined ? { visibility } : {}),
        },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    // Only a new link is news to a steward; re-assigning an existing one is not.
    if (row?.inserted) void publishIntentsAddedToNetwork(networkId, [intentId]);
  }

  /**
   * Atomically assign an existing owned intent while its network membership is current.
   *
   * @param userId - Exact authenticated owner and member.
   * @param intentId - Existing intent to assign.
   * @param networkId - Existing active network requiring accepted membership.
   * @param relevancyScore - Optional assignment score.
   * @param assignmentMetadata - Optional durable assignment decision metadata.
   * @returns A discriminated final-authority result.
   */
  async assignIntentToNetworkIfMember(
    userId: string,
    intentId: string,
    networkId: string,
    relevancyScore?: number,
    assignmentMetadata?: import('@indexnetwork/protocol').NetworkAssignmentMetadata,
    visibility?: import('../schemas/database.schema').AssignmentVisibility,
  ): Promise<import('@indexnetwork/protocol').IntentNetworkFinalAssignmentResult> {
    return db.transaction(async (tx) => {
      const [intent] = await tx
        .select({ userId: schema.intents.userId, archivedAt: schema.intents.archivedAt })
        .from(schema.intents)
        .where(eq(schema.intents.id, intentId))
        .limit(1)
        .for('update');
      if (!intent || intent.userId !== userId || intent.archivedAt !== null) {
        return { kind: 'intent_not_owned_or_not_found' } as const;
      }

      const [network] = await tx
        .select({ deletedAt: schema.networks.deletedAt })
        .from(schema.networks)
        .where(eq(schema.networks.id, networkId))
        .limit(1)
        .for('update');
      if (!network || network.deletedAt !== null) {
        return { kind: 'membership_required' } as const;
      }

      const [membership] = await tx
        .select({ permissions: schema.networkMembers.permissions })
        .from(schema.networkMembers)
        .where(and(
          eq(schema.networkMembers.networkId, networkId),
          eq(schema.networkMembers.userId, userId),
          isNull(schema.networkMembers.deletedAt),
          sql`${schema.networkMembers.permissions} && ARRAY['owner', 'member', 'admin']::text[]`,
        ))
        .limit(1)
        .for('update');
      if (!membership) {
        return { kind: 'membership_required' } as const;
      }

      const [existing] = await tx
        .select({ intentId: schema.intentNetworks.intentId })
        .from(schema.intentNetworks)
        .where(and(
          eq(schema.intentNetworks.intentId, intentId),
          eq(schema.intentNetworks.networkId, networkId),
        ))
        .limit(1);
      if (existing) {
        if (visibility) {
          await tx.update(schema.intentNetworks).set({ visibility }).where(and(
            eq(schema.intentNetworks.intentId, intentId),
            eq(schema.intentNetworks.networkId, networkId),
          ));
        }
        return { kind: 'already_assigned' } as const;
      }

      await tx.insert(schema.intentNetworks).values({
        intentId,
        networkId,
        relevancyScore: relevancyScore != null ? String(relevancyScore) : null,
        ...(assignmentMetadata !== undefined ? { assignmentMetadata } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
      });
      return { kind: 'assigned' } as const;
    }).then((result) => {
      if (result.kind === 'assigned') void publishIntentsAddedToNetwork(networkId, [intentId], userId);
      return result;
    });
  }

  /**
   * Delete all intents for a user (for test teardown).
   */
  async deleteByUserId(userId: string): Promise<void> {
    const userIntentIds = db
      .select({ id: schema.intents.id })
      .from(schema.intents)
      .where(eq(schema.intents.userId, userId));
    await db.delete(schema.intentNetworks).where(inArray(schema.intentNetworks.intentId, userIntentIds));
    await db.delete(schema.intents).where(eq(schema.intents.userId, userId));
  }

  // --- Read mode methods (required by IntentGraphDatabase for queryNode) ---

  async getUser(userId: string) {
    const result = await db.select()
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    const user = result[0];
    if (!user) return null;
    const socialRows = await db.select()
      .from(schema.userSocials)
      .where(eq(schema.userSocials.userId, userId));
    return {
      id: user.id,
      name: user.name ?? '',
      email: user.email ?? '',
      intro: user.intro ?? null,
      avatar: user.avatar ?? null,
      location: user.location ?? null,
      socials: socialRows.map(s => ({ id: s.id, userId: s.userId, label: s.label, value: s.value })),
      onboarding: user.onboarding ?? null,
      deletedAt: user.deletedAt ?? null,
    };
  }

  async isNetworkMember(networkId: string, userId: string): Promise<boolean> {
    const result = await db
      .select({ networkId: schema.networkMembers.networkId })
      .from(schema.networkMembers)
      .innerJoin(schema.networks, eq(schema.networkMembers.networkId, schema.networks.id))
      .where(
        and(
          eq(schema.networkMembers.networkId, networkId),
          eq(schema.networkMembers.userId, userId),
          isNull(schema.networkMembers.deletedAt),
          isNull(schema.networks.deletedAt),
          sql`${schema.networkMembers.permissions} && ARRAY['owner', 'member', 'admin']::text[]`
        )
      )
      .limit(1);
    return result.length > 0;
  }

  async getNetworkIntentsForMember(
    networkId: string,
    requestingUserId: string,
    options?: { limit?: number; offset?: number }
  ) {
    const isMember = await this.isNetworkMember(networkId, requestingUserId);
    if (!isMember) throw new Error('Access denied: Not a member of this network');

    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;

    const result = await db
      .select({
        id: schema.intents.id,
        payload: schema.intents.payload,
        summary: schema.intents.summary,
        userId: schema.intents.userId,
        userName: schema.users.name,
        createdAt: schema.intents.createdAt,
        relevancyScore: schema.intentNetworks.relevancyScore,
      })
      .from(schema.intents)
      .innerJoin(schema.intentNetworks, eq(schema.intents.id, schema.intentNetworks.intentId))
      .leftJoin(schema.users, eq(schema.intents.userId, schema.users.id))
      .where(
        and(
          eq(schema.intentNetworks.networkId, networkId),
          eq(schema.intentNetworks.visibility, 'networks_only'),
          eq(schema.intents.isPrivate, false),
          isNull(schema.intents.archivedAt),
          activeIntentLifecycleWhere(),
        )
      )
      .orderBy(desc(schema.intents.createdAt))
      .limit(limit)
      .offset(offset);

    return result.map((r) => ({
      id: r.id,
      payload: r.payload,
      summary: r.summary,
      userId: r.userId,
      userName: r.userName ?? 'Unknown',
      createdAt: r.createdAt,
      relevancyScore: r.relevancyScore != null ? Number(r.relevancyScore) : null,
    }));
  }

  async getActiveIntentsAcrossNetworks(userId: string, networkIds: string[]) {
    try {
      if (networkIds.length === 0) return [];

      const rows = await db
        .selectDistinctOn([schema.intents.id], {
          id: schema.intents.id,
          payload: schema.intents.payload,
          summary: schema.intents.summary,
          createdAt: schema.intents.createdAt,
        })
        .from(schema.intents)
        .innerJoin(schema.intentNetworks, eq(schema.intentNetworks.intentId, schema.intents.id))
        .where(
          and(
            activeOwnIntentsWhere(userId),
            inArray(schema.intentNetworks.networkId, networkIds),
          ),
        )
        .orderBy(schema.intents.id, desc(schema.intents.createdAt));

      return rows;
    } catch (error: unknown) {
      logger.error('IntentDatabaseAdapter.getActiveIntentsAcrossNetworks error', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Chat Graph Database Adapter
// ═══════════════════════════════════════════════════════════════════════════════

// Chat Session and Message interfaces — exported so the unified ConversationService can use them.
