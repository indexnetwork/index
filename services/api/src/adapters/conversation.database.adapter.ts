import { buildProfileFromUser, schema, Conversation, ConversationSession, ConversationSummary, Message, ResolvedParticipant, SYSTEM_AGENT_ID, and, asc, count, db, desc, eq, gt, inArray, intents, isNull, lt, lte, ne, opportunities, or, sql, toOpportunityRow, type OpportunityRow } from './database.shared';
import { emitOpportunityLifecycleBestEffort, emitOpportunityTransitionBestEffort } from '../events/opportunity.event';
import { recordOpportunityEvent } from '../lib/opportunity/opportunity.command';
import { publishConversationMessageEvent } from '../lib/user-events';
import { log } from '../lib/log';

const logger = log.lib.from('conversation-database');

/** Aligned with the protocol's `PeerChat`; adapters do not import the protocol. */
interface PeerChat {
  conversationId: string;
  lastMessage?: { fromUserId: string; at: string };
}

/** Inactivity gap that opens a new durable H2A/H2H conversation session. */
const CHAT_SESSION_GAP_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a viewer may see a message. A message sent while its sender was
 * shadowbanned is visible to that sender alone.
 * @param viewerId - The participant reading.
 * @returns A condition on `messages`.
 */
function visibleTo(viewerId: string) {
  return sql`(${schema.messages.senderId} = ${viewerId} OR NOT EXISTS (
    SELECT 1 FROM ${schema.users} shadow
    WHERE shadow.id = ${schema.messages.senderId} AND shadow.shadowbanned_at <= ${schema.messages.createdAt}
  ))`;
}

interface MatchProvenanceEntry {
  opportunityId: string;
  intents: Array<{ userId: string; intentId: string }>;
  recordedAt: string;
}

function isMatchProvenanceEntry(value: unknown): value is MatchProvenanceEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.opportunityId === 'string'
    && typeof entry.recordedAt === 'string'
    && Array.isArray(entry.intents)
    && entry.intents.every((intent) => {
      if (typeof intent !== 'object' || intent === null || Array.isArray(intent)) return false;
      const record = intent as Record<string, unknown>;
      return typeof record.userId === 'string' && typeof record.intentId === 'string';
    });
}

export class ConversationDatabaseAdapter {
  /**
   * Retrieve a single user_context row (global when networkId is null), or null.
   * Mirrors {@link ChatDatabaseAdapter.getUserContext} for the negotiation graph.
   */
  async getUserContext(userId: string, _networkId: string | null) {
    const profile = await buildProfileFromUser(userId);
    if (!profile) return null;
    const text = [profile.identity.bio, profile.identity.name, profile.identity.location]
      .map((s) => s?.trim()).filter(Boolean).join(' ');
    if (!text) return null;
    return { id: userId, text, embedding: [] as number[], generatedAt: new Date() };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Conversations
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Creates a conversation and inserts participants in a single transaction.
   * @param participants - List of participant descriptors
   * @returns The newly created conversation row
   */
  async createConversation(
    participants: { participantId: string; participantType: 'user' | 'agent' }[],
  ): Promise<Conversation> {
    const id = crypto.randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      await tx.insert(schema.conversations).values({ id, createdAt: now, updatedAt: now });
      if (participants.length > 0) {
        await tx.insert(schema.conversationParticipants).values(
          participants.map((p) => ({
            conversationId: id,
            participantId: p.participantId,
            participantType: p.participantType,
          })),
        );
      }
    });

    return { id, dmPair: null, lastMessageAt: null, createdAt: now, updatedAt: now };
  }

  /**
   * Resolve a conversation ID from a full UUID or short prefix.
   * @param idOrPrefix - Full UUID or prefix (e.g. first 8 chars)
   * @param userId - The user ID (for participant scoping)
   * @returns Object with resolved id, or null/ambiguous status
   */
  async resolveConversationId(idOrPrefix: string, userId: string): Promise<{ id: string } | { ambiguous: true } | null> {
    const normalized = idOrPrefix.trim().toLowerCase();
    const isFullUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized);
    if (isFullUuid) {
      return { id: normalized };
    }
    const rows = await db.select({ id: schema.conversationParticipants.conversationId })
      .from(schema.conversationParticipants)
      .where(and(
        sql`${schema.conversationParticipants.conversationId} LIKE ${normalized + '%'}`,
        eq(schema.conversationParticipants.participantId, userId),
      ))
      .limit(2);
    if (rows.length === 0) return null;
    if (rows.length > 1) return { ambiguous: true };
    return { id: rows[0].id };
  }

  /**
   * Lists conversations for a user, ordered by most recent message.
   * @param participantId - The participant whose conversations to list. This
   * can be an `agent:<userId>` identity for A2A negotiations.
   * @param viewerUserId - The human owner whose intent provenance may be
   * projected into the summary. Defaults to `participantId` for ordinary DMs.
   * @returns Summaries with participant lists
   */
  async getConversationsForUser(
    participantId: string,
    viewerUserId = participantId,
  ): Promise<ConversationSummary[]> {
    // Include conversations that are not hidden OR have new messages since hiding
    const rows = await db
      .select({
        conversationId: schema.conversationParticipants.conversationId,
        hiddenAt: schema.conversationParticipants.hiddenAt,
      })
      .from(schema.conversationParticipants)
      .innerJoin(
        schema.conversations,
        eq(schema.conversationParticipants.conversationId, schema.conversations.id),
      )
      .where(
        and(
          eq(schema.conversationParticipants.participantId, participantId),
          or(
            isNull(schema.conversationParticipants.hiddenAt),
            gt(schema.conversations.lastMessageAt, schema.conversationParticipants.hiddenAt),
          ),
        ),
      );

    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.conversationId);
    const hiddenAtByConv = new Map<string, Date | null>();
    for (const r of rows) {
      hiddenAtByConv.set(r.conversationId, r.hiddenAt);
    }

    // Everything below only needs `ids` — run the lookups in one parallel
    // wave instead of sequential round trips; this method is on the chat
    // sidebar's critical path (GET /conversations).
    const [
      convs,
      allParticipants,
      negotiatorRow,
      lastMessages,
      allMeta,
      unreadRows,
    ] = await Promise.all([
      db
        .select()
        .from(schema.conversations)
        .where(inArray(schema.conversations.id, ids)),
      db
        .select()
        .from(schema.conversationParticipants)
        .where(inArray(schema.conversationParticipants.conversationId, ids)),
      // System negotiator name — fallback label when no personal agent drove a
      // side. Well-known UUID from agent.database.adapter.ts SYSTEM_AGENT_IDS.
      db
        .select({ name: schema.agents.name })
        .from(schema.agents)
        .where(eq(schema.agents.id, '00000000-0000-0000-0000-000000000002'))
        .limit(1),
      // Last message per conversation via DISTINCT ON.
      db
        .selectDistinctOn([schema.messages.conversationId], {
          conversationId: schema.messages.conversationId,
          parts: schema.messages.parts,
          senderId: schema.messages.senderId,
          createdAt: schema.messages.createdAt,
        })
        .from(schema.messages)
        .where(and(inArray(schema.messages.conversationId, ids), visibleTo(participantId)))
        .orderBy(schema.messages.conversationId, desc(schema.messages.createdAt)),
      db
        .select()
        .from(schema.conversationMetadata)
        .where(inArray(schema.conversationMetadata.conversationId, ids)),
      // Count only messages from other participants after this viewer's
      // participant-scoped read cursor. An inner join makes missing viewer
      // participant rows a defensive zero rather than counting everything.
      db
        .select({
          conversationId: schema.messages.conversationId,
          unreadCount: count(schema.messages.id),
        })
        .from(schema.messages)
        .innerJoin(
          schema.conversationParticipants,
          and(
            eq(schema.conversationParticipants.conversationId, schema.messages.conversationId),
            eq(schema.conversationParticipants.participantId, participantId),
          ),
        )
        .where(and(
          inArray(schema.messages.conversationId, ids),
          ne(schema.messages.senderId, participantId),
          visibleTo(participantId),
          or(
            isNull(schema.conversationParticipants.lastReadAt),
            gt(schema.messages.createdAt, schema.conversationParticipants.lastReadAt),
          ),
        ))
        .groupBy(schema.messages.conversationId),
    ]);

    const unreadCountByConv = new Map(
      unreadRows.map((row) => [row.conversationId, Number(row.unreadCount)]),
    );

    // Resolve user names/avatars for participants
    const userIds = [...new Set(allParticipants.filter(p => p.participantType === 'user').map(p => p.participantId))];
    // Also resolve owner users behind agent: participants
    const agentOwnerIds = [...new Set(
      allParticipants
        .filter(p => p.participantType === 'agent' && p.participantId.startsWith('agent:'))
        .map(p => p.participantId.slice('agent:'.length)),
    )];
    const allUserIds = [...new Set([...userIds, ...agentOwnerIds])];
    const userMap = new Map<string, { name: string; avatar: string | null }>();
    if (allUserIds.length > 0) {
      const users = await db
        .select({ id: schema.users.id, name: schema.users.name, avatar: schema.users.avatar })
        .from(schema.users)
        .where(inArray(schema.users.id, allUserIds));
      for (const u of users) {
        userMap.set(u.id, { name: u.name, avatar: u.avatar });
      }
    }

    const systemNegotiatorName = negotiatorRow.length > 0 ? negotiatorRow[0].name : 'Index Negotiator';

    const participantsByConv = new Map<string, ResolvedParticipant[]>();
    for (const p of allParticipants) {
      const list = participantsByConv.get(p.conversationId) ?? [];
      if (p.participantType === 'agent' && p.participantId.startsWith('agent:')) {
        const ownerId = p.participantId.slice('agent:'.length);
        const ownerInfo = userMap.get(ownerId);
        list.push({
          participantId: p.participantId,
          participantType: p.participantType,
          name: systemNegotiatorName,
          avatar: ownerInfo?.avatar ?? null,
          ownerName: ownerInfo?.name ?? null,
        });
      } else {
        const userInfo = userMap.get(p.participantId);
        list.push({
          participantId: p.participantId,
          participantType: p.participantType,
          name: userInfo?.name ?? null,
          avatar: userInfo?.avatar ?? null,
        });
      }
      participantsByConv.set(p.conversationId, list);
    }

    const lastMessageByConv = new Map<string, { parts: unknown[]; senderId: string; createdAt: Date }>();
    for (const r of lastMessages) {
      const hiddenAt = hiddenAtByConv.get(r.conversationId);
      if (hiddenAt && r.createdAt <= hiddenAt) continue;
      lastMessageByConv.set(r.conversationId, {
        parts: r.parts as unknown[],
        senderId: r.senderId,
        createdAt: r.createdAt,
      });
    }

    const metaByConv = new Map<string, Record<string, unknown>>();
    const provenanceIntentIds = new Set<string>();
    for (const m of allMeta) {
      const metadata = m.metadata as Record<string, unknown>;
      const publicMetadata = { ...metadata };
      delete publicMetadata.matchProvenance;
      metaByConv.set(m.conversationId, publicMetadata);
      if (Array.isArray(metadata.matchProvenance)) {
        for (const rawEntry of metadata.matchProvenance) {
          if (!isMatchProvenanceEntry(rawEntry)) continue;
          for (const intent of rawEntry.intents) {
            if (intent.userId === viewerUserId) provenanceIntentIds.add(intent.intentId);
          }
        }
      }
    }

    // Resolve only the viewer's own intent titles. Filtering by owner in the
    // query is a second privacy boundary: counterpart intent IDs in metadata
    // can never become visible through a conversation summary.
    const viewerIntentRows = provenanceIntentIds.size > 0
      ? await db
        .select({ id: schema.intents.id, payload: schema.intents.payload, summary: schema.intents.summary })
        .from(schema.intents)
        .where(and(
          inArray(schema.intents.id, [...provenanceIntentIds]),
          eq(schema.intents.userId, viewerUserId),
        ))
      : [];
    const viewerIntentTitles = new Map(
      viewerIntentRows.map((intent) => [intent.id, intent.summary?.trim() || intent.payload]),
    );

    const viaByConv = new Map<string, Array<{ intentId: string; opportunityId: string; title: string }>>();
    for (const metadataRow of allMeta) {
      const metadata = metadataRow.metadata as Record<string, unknown>;
      if (!Array.isArray(metadata.matchProvenance)) continue;
      const entries = metadata.matchProvenance
        .filter(isMatchProvenanceEntry)
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => {
          const recordedAtDelta = new Date(b.entry.recordedAt).getTime() - new Date(a.entry.recordedAt).getTime();
          return Number.isNaN(recordedAtDelta) || recordedAtDelta === 0
            ? b.index - a.index
            : recordedAtDelta;
        });
      const via: Array<{ intentId: string; opportunityId: string; title: string }> = [];
      for (const { entry } of entries) {
        for (const intent of entry.intents) {
          const title = intent.userId === viewerUserId ? viewerIntentTitles.get(intent.intentId) : undefined;
          if (title) via.push({ intentId: intent.intentId, opportunityId: entry.opportunityId, title });
        }
      }
      viaByConv.set(metadataRow.conversationId, via);
    }


    // A shadowbanned sender's messages leave `lastMessageAt` alone, so report
    // and order by the latest message this viewer can see.
    const activityAt = (c: Conversation) => lastMessageByConv.get(c.id)?.createdAt ?? c.lastMessageAt;
    convs.sort((a, b) => (activityAt(b)?.getTime() ?? 0) - (activityAt(a)?.getTime() ?? 0));

    return convs.map((c) => ({
      ...c,
      lastMessageAt: activityAt(c),
      participants: participantsByConv.get(c.id) ?? [],
      lastMessage: lastMessageByConv.get(c.id) ?? null,
      metadata: metaByConv.get(c.id) ?? null,
      via: viaByConv.get(c.id) ?? [],
      unreadCount: unreadCountByConv.get(c.id) ?? 0,
    }));
  }

  /**
   * Finds an existing DM between exactly two users, or creates one.
   * Uses a unique `dmPair` column to prevent duplicate DMs under concurrency.
   * @param userA - First user ID
   * @param userB - Second user ID
   * @returns The existing or newly created conversation
   */
  async getOrCreateDM(userA: string, userB: string, participantType: 'user' | 'agent' = 'user'): Promise<Conversation> {
    if (userA === userB) {
      throw new Error('Cannot create a DM with yourself');
    }

    const dmPair = [userA, userB].sort().join(':');

    // Try to find existing DM by the unique pair key
    const [existing] = await db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.dmPair, dmPair))
      .limit(1);

    if (existing) return existing;

    // Try to create — unique constraint prevents duplicates
    try {
      return await this.createConversationWithDmPair(
        [
          { participantId: userA, participantType },
          { participantId: userB, participantType },
        ],
        dmPair,
        userA,
      );
    } catch (err: unknown) {
      // Unique constraint violation — concurrent create won
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        const [conv] = await db
          .select()
          .from(schema.conversations)
          .where(eq(schema.conversations.dmPair, dmPair))
          .limit(1);
        if (conv) return conv;
      }
      throw err;
    }
  }

  /**
   * Read-only: the DM between the viewer and each peer, with the latest
   * message's sender and time. Never creates a conversation.
   *
   * @param viewerId - The viewing user.
   * @param peerIds - Counterpart user IDs.
   * @returns Map of peer user ID to their chat; peers with no chat are absent.
   */
  async findPeerChats(viewerId: string, peerIds: string[]): Promise<Map<string, PeerChat>> {
    const chats = new Map<string, PeerChat>();
    const peers = [...new Set(peerIds)].filter((id) => id !== viewerId);
    if (peers.length === 0) return chats;
    const peerByPair = new Map(peers.map((id) => [[viewerId, id].sort().join(':'), id]));
    const rows = await db.execute<{ dmPair: string; conversationId: string; fromUserId: string | null; at: Date | string | null }>(sql`
      SELECT c.dm_pair AS "dmPair", c.id AS "conversationId", lm.sender_id AS "fromUserId", lm.created_at AS at
      FROM conversations c
      LEFT JOIN LATERAL (
        SELECT ${schema.messages.senderId}, ${schema.messages.createdAt} FROM ${schema.messages}
        WHERE ${schema.messages.conversationId} = c.id AND ${visibleTo(viewerId)}
        ORDER BY ${schema.messages.createdAt} DESC LIMIT 1
      ) lm ON true
      WHERE c.dm_pair = ANY(ARRAY[${sql.join([...peerByPair.keys()].map((pair) => sql`${pair}`), sql`, `)}]::text[])
    `);
    for (const row of rows) {
      const peerId = peerByPair.get(row.dmPair);
      if (!peerId) continue;
      chats.set(peerId, {
        conversationId: row.conversationId,
        ...(row.fromUserId && row.at ? { lastMessage: { fromUserId: row.fromUserId, at: new Date(row.at).toISOString() } } : {}),
      });
    }
    return chats;
  }

  /**
   * The owner's single agent DM, created on first use.
   *
   * One conversation per owner, not one per intent: an untagged message is how
   * the owner says something that holds for every intent, which only works if
   * they all share a thread. `dm_pair` is unique, so a concurrent first use
   * loses the insert and re-reads the winner.
   *
   * @param userId - The owner.
   * @returns Their agent DM.
   */
  async getOrCreateAgentDm(userId: string): Promise<Conversation> {
    const dmPair = `agent-dm:${userId}`;

    const [existing] = await db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.dmPair, dmPair))
      .limit(1);
    if (existing) return existing;

    try {
      return await this.createConversationWithDmPair(
        [
          { participantId: userId, participantType: 'user' },
          { participantId: SYSTEM_AGENT_ID, participantType: 'agent' },
        ],
        dmPair,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        const [conv] = await db
          .select()
          .from(schema.conversations)
          .where(eq(schema.conversations.dmPair, dmPair))
          .limit(1);
        if (conv) return conv;
      }
      throw err;
    }
  }

  /**
   * Creates a conversation with a dmPair key for DM deduplication.
   * @param participants - List of participant descriptors
   * @param dmPair - Normalized pair key (sorted user IDs joined by ':')
   * @param starterId - When set, everyone else starts hidden until the first message, so an empty DM never shows up for them
   * @returns The newly created conversation row
   */
  private async createConversationWithDmPair(
    participants: { participantId: string; participantType: 'user' | 'agent' }[],
    dmPair: string,
    starterId?: string,
  ): Promise<Conversation> {
    const id = crypto.randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      await tx.insert(schema.conversations).values({ id, dmPair, createdAt: now, updatedAt: now });
      if (participants.length > 0) {
        await tx.insert(schema.conversationParticipants).values(
          participants.map((p) => ({
            conversationId: id,
            participantId: p.participantId,
            participantType: p.participantType,
            hiddenAt: starterId && p.participantId !== starterId ? now : null,
          })),
        );
      }
    });

    return { id, dmPair, lastMessageAt: null, createdAt: now, updatedAt: now };
  }

  /**
   * Deletes a conversation (cascades to participants, sessions, messages).
   * @param id - Conversation ID
   */
  async deleteConversation(id: string): Promise<void> {
    await db.delete(schema.conversations).where(eq(schema.conversations.id, id));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Messages
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Creates a message, stamps its durable conversation session, and updates the
   * conversation timestamp. A transaction-scoped advisory lock serializes
   * writers for a conversation so concurrent writes cannot open duplicate
   * sessions.
   *
   * @param data - Message payload.
   * @returns The inserted and session-stamped message row.
   */
  async createMessage(data: {
    conversationId: string;
    senderId: string;
    role: 'user' | 'agent';
    parts: unknown[];
    metadata?: Record<string, unknown> | null;
    extensions?: string[];
  }): Promise<Message> {
    const message = await db.transaction((tx) => this.insertMessageWithConversationSession(tx, {
      id: crypto.randomUUID(),
      conversationId: data.conversationId,
      senderId: data.senderId,
      role: data.role,
      parts: data.parts,
      metadata: data.metadata ?? null,
      extensions: data.extensions ?? null,
    }));
    await this.publishMessage(message);
    return message;
  }

  /** @param message - A message whose containing transaction has committed. */
  async publishMessage(message: Message): Promise<void> {

    // All message writers converge here. Publish only after persistence, and
    // only to authenticated owners represented by the stored participant rows.
    try {
      const senderUserId = message.senderId.startsWith('agent:')
        ? message.senderId.slice('agent:'.length)
        : message.senderId;
      // The owner's agent has no `users` row, so it needs its name spelled out;
      // this is what the agent DM notification is titled with.
      const [sender] = senderUserId === SYSTEM_AGENT_ID ? [] : await db
        .select({ name: schema.users.name, avatar: schema.users.avatar, shadowbannedAt: schema.users.shadowbannedAt })
        .from(schema.users)
        .where(eq(schema.users.id, senderUserId))
        .limit(1);
      const participants = await this.getParticipants(message.conversationId);
      const shadowed = sender?.shadowbannedAt != null && sender.shadowbannedAt <= message.createdAt;
      const senderName = senderUserId === SYSTEM_AGENT_ID ? 'Your agent' : sender?.name?.trim();
      await publishConversationMessageEvent(
        {
          ...message,
          ...(senderName ? { senderName } : {}),
          ...(sender?.avatar?.trim() ? { senderAvatar: sender.avatar.trim() } : {}),
        },
        shadowed ? participants.filter((p) => p.participantId === message.senderId) : participants,
      );
    } catch (error) {
      logger.error('Failed to publish conversation SSE event', {
        conversationId: message.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

  }

  /**
   * Persist a message under the durable session selected for the
   * conversation's activity window.
   *
   * @param tx - Transaction shared with the caller's checkpoint or message operation.
   * @param data - Fully normalized message fields.
   * @returns The newly persisted message.
   */
  async insertMessageWithConversationSession(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], data: {
    id: string;
    conversationId: string;
    senderId: string;
    role: 'user' | 'agent';
    parts: unknown[];
    metadata: Record<string, unknown> | null;
    extensions: string[] | null;
    createdAt?: Date;
  }): Promise<Message> {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`conversation-session:${data.conversationId}`}, 0)
      )
    `);

    const now = data.createdAt ?? new Date();
    let sessionId: string;

    const [currentSession] = await tx
      .select()
      .from(schema.conversationSessions)
      .where(eq(schema.conversationSessions.conversationId, data.conversationId))
      .orderBy(
        desc(schema.conversationSessions.lastMessageAt),
        desc(schema.conversationSessions.startedAt),
        desc(schema.conversationSessions.id),
      )
      .limit(1);

    const startsNewSession = !currentSession
      || now.getTime() - currentSession.lastMessageAt.getTime() > CHAT_SESSION_GAP_MS;
    if (startsNewSession) {
      sessionId = crypto.randomUUID();
      await tx.insert(schema.conversationSessions).values({
        id: sessionId,
        conversationId: data.conversationId,
        startedAt: now,
        lastMessageAt: now,
      });
    } else {
      sessionId = currentSession.id;
      await tx
        .update(schema.conversationSessions)
        .set({ lastMessageAt: now })
        .where(eq(schema.conversationSessions.id, sessionId));
    }

    const [message] = await tx
      .insert(schema.messages)
      .values({ ...data, sessionId, createdAt: now })
      .returning();

    // A shadowbanned sender's message must not resurface the conversation for
    // anyone else, so it leaves the conversation's activity time alone.
    const [shadowbanned] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(and(eq(schema.users.id, data.senderId), lte(schema.users.shadowbannedAt, now)))
      .limit(1);
    if (!shadowbanned) {
      await tx
        .update(schema.conversations)
        .set({ lastMessageAt: now, updatedAt: now })
        .where(eq(schema.conversations.id, data.conversationId));
    }
    await tx
      .update(schema.conversationParticipants)
      .set({ hiddenAt: null })
      .where(and(
        eq(schema.conversationParticipants.conversationId, data.conversationId),
        eq(schema.conversationParticipants.participantId, data.senderId),
      ));

    return message;
  }

  /**
   * Retag every message in a conversation from one scope to another, so a
   * scoped read (like the home agent chat) starts empty without deleting anything.
   *
   * @param conversationId - Conversation ID
   * @param from - Current `metadata.scope`
   * @param to - New `metadata.scope`
   * @returns How many messages moved
   */
  async rescopeMessages(conversationId: string, from: string, to: string): Promise<number> {
    const moved = await db
      .update(schema.messages)
      .set({ metadata: sql`jsonb_set(${schema.messages.metadata}, '{scope}', to_jsonb(${to}::text))` })
      .where(and(
        eq(schema.messages.conversationId, conversationId),
        sql`${schema.messages.metadata}->>'scope' = ${from}`,
      ))
      .returning({ id: schema.messages.id });
    return moved.length;
  }

  /**
   * Retrieves messages for a conversation, ordered by creation time ascending.
   * @param conversationId - Conversation ID
   * @param opts - Optional limit, cursor (before), intent filter, or scope filter
   * @returns Ordered list of messages
   */
  async getMessages(
    conversationId: string,
    opts?: { limit?: number; before?: string; after?: string; userId?: string; intentId?: string; scope?: string },
  ): Promise<Message[]> {
    const conditions = [eq(schema.messages.conversationId, conversationId)];

    // The home agent's chat shares the agent DM but is tagged `scope: 'home'`
    // and carries no intent, so it reads back on its own.
    if (opts?.scope) {
      conditions.push(sql`${schema.messages.metadata}->>'scope' = ${opts.scope}`);
    }

    // The agent DM is one conversation carrying every intent's questions, so a
    // message belongs to the intent it is tagged with and to no other.
    if (opts?.intentId) {
      conditions.push(sql`${schema.messages.metadata}->>'intentId' = ${opts.intentId}`);
    }

    // Filter out messages before hiddenAt for this user
    if (opts?.userId) {
      const [participant] = await db
        .select({ hiddenAt: schema.conversationParticipants.hiddenAt })
        .from(schema.conversationParticipants)
        .where(and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.participantId, opts.userId),
        ))
        .limit(1);
      if (participant?.hiddenAt) {
        conditions.push(gt(schema.messages.createdAt, participant.hiddenAt));
      }
      conditions.push(visibleTo(opts.userId));
    }

    if (opts?.before) {
      // Cursor-based: get messages created before the given message
      const [ref] = await db
        .select({ createdAt: schema.messages.createdAt, id: schema.messages.id })
        .from(schema.messages)
        .where(and(
          eq(schema.messages.id, opts.before),
          eq(schema.messages.conversationId, conversationId),
        ))
        .limit(1);

      if (ref) {
        const beforeCondition = or(
          lt(schema.messages.createdAt, ref.createdAt),
          and(
            eq(schema.messages.createdAt, ref.createdAt),
            lt(schema.messages.id, ref.id),
          ),
        );
        if (beforeCondition) conditions.push(beforeCondition);
      }
    }

    if (opts?.after) {
      // Cursor-based: messages created after the given one, oldest first, so a
      // reader polling forward with a limit never skips any.
      const [ref] = await db
        .select({ createdAt: schema.messages.createdAt, id: schema.messages.id })
        .from(schema.messages)
        .where(and(
          eq(schema.messages.id, opts.after),
          eq(schema.messages.conversationId, conversationId),
        ))
        .limit(1);

      if (ref) {
        const afterCondition = or(
          gt(schema.messages.createdAt, ref.createdAt),
          and(
            eq(schema.messages.createdAt, ref.createdAt),
            gt(schema.messages.id, ref.id),
          ),
        );
        if (afterCondition) conditions.push(afterCondition);
      }

      let forward = db
        .select()
        .from(schema.messages)
        .where(and(...conditions))
        .orderBy(asc(schema.messages.createdAt), asc(schema.messages.id));
      if (opts.limit) forward = forward.limit(opts.limit) as typeof forward;
      return forward;
    }

    // Query newest messages first (DESC), then reverse for chronological order.
    // This ensures limit returns the LATEST N messages, not the oldest.
    let query = db
      .select()
      .from(schema.messages)
      .where(and(...conditions))
      .orderBy(desc(schema.messages.createdAt), desc(schema.messages.id));

    if (opts?.limit) {
      query = query.limit(opts.limit) as typeof query;
    }

    const rows = await query;
    return rows.reverse();
  }

  /**
   * Load one durable conversation session and its messages. Calling without a
   * cursor selects the latest session; a `beforeSessionId` cursor selects the
   * immediately preceding session. The message read stays participant-scoped.
   *
   * @param conversationId - Conversation to read.
   * @param opts - Visibility and prior-session cursor constraints.
   * @returns Exactly one session (when present), its messages, and whether an earlier session exists.
   */
  async getConversationSessionHistory(
    conversationId: string,
    opts?: { beforeSessionId?: string; userId?: string },
  ): Promise<{
    session: ConversationSession | null;
    messages: Message[];
    hasPreviousSession: boolean;
  }> {
    // Skip sessions that hold only messages this viewer cannot see.
    const hasVisibleMessage = opts?.userId
      ? sql`EXISTS (SELECT 1 FROM ${schema.messages} WHERE ${schema.messages.sessionId} = ${schema.conversationSessions.id} AND ${visibleTo(opts.userId)})`
      : undefined;
    const conditions = [eq(schema.conversationSessions.conversationId, conversationId)];
    if (hasVisibleMessage) conditions.push(hasVisibleMessage);
    if (opts?.beforeSessionId) {
      const [cursor] = await db
        .select({
          id: schema.conversationSessions.id,
          startedAt: schema.conversationSessions.startedAt,
        })
        .from(schema.conversationSessions)
        .where(and(
          eq(schema.conversationSessions.id, opts.beforeSessionId),
          eq(schema.conversationSessions.conversationId, conversationId),
        ))
        .limit(1);
      if (!cursor) {
        return { session: null, messages: [], hasPreviousSession: false };
      }
      const beforeSessionCondition = or(
        lt(schema.conversationSessions.startedAt, cursor.startedAt),
        and(
          eq(schema.conversationSessions.startedAt, cursor.startedAt),
          lt(schema.conversationSessions.id, cursor.id),
        ),
      );
      if (beforeSessionCondition) conditions.push(beforeSessionCondition);
    }

    const [session] = await db
      .select()
      .from(schema.conversationSessions)
      .where(and(...conditions))
      .orderBy(
        desc(schema.conversationSessions.startedAt),
        desc(schema.conversationSessions.id),
      )
      .limit(1);
    if (!session) return { session: null, messages: [], hasPreviousSession: false };

    const messageConditions = [eq(schema.messages.sessionId, session.id)];
    if (opts?.userId) {
      const [participant] = await db
        .select({ hiddenAt: schema.conversationParticipants.hiddenAt })
        .from(schema.conversationParticipants)
        .where(and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.participantId, opts.userId),
        ))
        .limit(1);
      if (participant?.hiddenAt) {
        messageConditions.push(gt(schema.messages.createdAt, participant.hiddenAt));
      }
      messageConditions.push(visibleTo(opts.userId));
    }

    const messages = await db
      .select()
      .from(schema.messages)
      .where(and(...messageConditions))
      .orderBy(asc(schema.messages.createdAt), asc(schema.messages.id));

    const previousConditions = [eq(schema.conversationSessions.conversationId, conversationId)];
    if (hasVisibleMessage) previousConditions.push(hasVisibleMessage);
    const previousSessionCondition = or(
      lt(schema.conversationSessions.startedAt, session.startedAt),
      and(
        eq(schema.conversationSessions.startedAt, session.startedAt),
        lt(schema.conversationSessions.id, session.id),
      ),
    );
    if (previousSessionCondition) previousConditions.push(previousSessionCondition);
    const [previous] = await db
      .select({ id: schema.conversationSessions.id })
      .from(schema.conversationSessions)
      .where(and(...previousConditions))
      .limit(1);

    return { session, messages, hasPreviousSession: Boolean(previous) };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Conversation State
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Bumps the lastMessageAt timestamp on a conversation to now.
   * @param conversationId - Conversation ID
   */
  async updateLastMessageAt(conversationId: string): Promise<void> {
    await db
      .update(schema.conversations)
      .set({ lastMessageAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.conversations.id, conversationId));
  }

  /**
   * Retrieves participant info for a conversation.
   * @param conversationId - Conversation ID
   * @returns Array of participant records
   */
  async getParticipants(conversationId: string) {
    return db
      .select({
        participantId: schema.conversationParticipants.participantId,
        participantType: schema.conversationParticipants.participantType,
      })
      .from(schema.conversationParticipants)
      .where(eq(schema.conversationParticipants.conversationId, conversationId));
  }

  /**
   * Checks whether a user is a participant in a conversation.
   * @param conversationId - Conversation ID
   * @param userId - User ID to check
   * @returns True if the user is a participant
   */
  async isParticipant(conversationId: string, userId: string): Promise<boolean> {
    const [row] = await db
      .select({ participantId: schema.conversationParticipants.participantId })
      .from(schema.conversationParticipants)
      .where(
        and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.participantId, userId),
        ),
      )
      .limit(1);
    return !!row;
  }

  /**
   * Marks a conversation read for a specific participant.
   * @param userId - The participant marking the conversation read
   * @param conversationId - Conversation ID
   */
  async markConversationRead(userId: string, conversationId: string): Promise<void> {
    await db
      .update(schema.conversationParticipants)
      .set({ lastReadAt: new Date() })
      .where(
        and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.participantId, userId),
        ),
      );
  }

  /**
   * Hides a conversation for a specific user by setting hiddenAt.
   * @param userId - The user hiding the conversation
   * @param conversationId - The conversation to hide
   */
  async hideConversation(userId: string, conversationId: string): Promise<void> {
    await db
      .update(schema.conversationParticipants)
      .set({ hiddenAt: new Date() })
      .where(
        and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.participantId, userId),
        ),
      );
  }

  /**
   * Unhides a conversation for a specific user by clearing hiddenAt.
   * @param userId - The user unhiding the conversation
   * @param conversationId - Conversation ID
   */
  async unhideConversation(userId: string, conversationId: string): Promise<void> {
    await db
      .update(schema.conversationParticipants)
      .set({ hiddenAt: null })
      .where(
        and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.participantId, userId),
        ),
      );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Metadata
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Upserts metadata for a conversation.
   * @param conversationId - Conversation ID
   * @param metadata - Arbitrary JSON metadata
   */
  async upsertMetadata(conversationId: string, metadata: Record<string, unknown>): Promise<void> {
    await db
      .insert(schema.conversationMetadata)
      .values({ conversationId, metadata })
      .onConflictDoUpdate({
        target: schema.conversationMetadata.conversationId,
        set: { metadata, updatedAt: new Date() },
      });
  }

  /**
   * Retrieves metadata for a conversation.
   * @param conversationId - Conversation ID
   * @returns The metadata object, or null if none exists
   */
  async getMetadata(conversationId: string): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select({ metadata: schema.conversationMetadata.metadata })
      .from(schema.conversationMetadata)
      .where(eq(schema.conversationMetadata.conversationId, conversationId))
      .limit(1);

    return (row?.metadata as Record<string, unknown>) ?? null;
  }

  /**
   * Appends match provenance without duplicating an opportunity on DM re-entry.
   * The metadata sidecar remains the source of truth; no message is written.
   */
  async appendMatchProvenance(conversationId: string, provenance: MatchProvenanceEntry): Promise<void> {
    const existing = await this.getMetadata(conversationId);
    const existingEntries = Array.isArray(existing?.matchProvenance)
      ? existing.matchProvenance.filter(isMatchProvenanceEntry)
      : [];
    const nextEntries = [
      ...existingEntries.filter((entry) => entry.opportunityId !== provenance.opportunityId),
      provenance,
    ];
    await this.upsertMetadata(conversationId, {
      ...(existing ?? {}),
      matchProvenance: nextEntries,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Users
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Looks up a user by ID.
   * @param userId - User ID
   * @returns Core user fields, or null if not found
   */
  async getUser(userId: string): Promise<{ id: string; name: string | null; email: string | null; deletedAt: Date | null } | null> {
    const [row] = await db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        email: schema.users.email,
        deletedAt: schema.users.deletedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    return row ?? null;
  }

  /**
   * Returns notification settings for a user, creating a default row if none exists.
   * @param userId - The user's ID
   * @returns The notification settings row (includes unsubscribeToken)
   */
  async getOrCreateNotificationSettings(userId: string): Promise<{ id: string; userId: string; unsubscribeToken: string }> {
    const projection = {
      id: schema.userNotificationSettings.id,
      userId: schema.userNotificationSettings.userId,
      unsubscribeToken: schema.userNotificationSettings.unsubscribeToken,
    };

    await db.insert(schema.userNotificationSettings)
      .values({ userId })
      .onConflictDoNothing({ target: schema.userNotificationSettings.userId });

    const [row] = await db.select(projection)
      .from(schema.userNotificationSettings)
      .where(eq(schema.userNotificationSettings.userId, userId))
      .limit(1);
    if (!row) {
      throw new Error(`Failed to get or create notification settings for user ${userId}`);
    }
    return row;
  }


  /**
   * Resolves the intent carried by the given user's actor for each opportunity.
   * Missing opportunities or actor intents remain null for fail-closed callers.
   *
   * @param opportunityIds - Opportunity IDs to inspect
   * @param userId - User whose actor intent should be resolved
   * @returns One intent ID (or null) per requested opportunity ID
   */
  async getIntentIdsForOpportunities(opportunityIds: string[], userId: string): Promise<Record<string, string | null>> {
    const ids = [...new Set(opportunityIds.map((id) => id.trim()).filter(Boolean))];
    const resolved = Object.fromEntries(ids.map((id) => [id, null as string | null]));
    if (ids.length === 0) return resolved;

    const rows = await db
      .select({ id: schema.opportunities.id, actors: schema.opportunities.actors })
      .from(schema.opportunities)
      .where(inArray(schema.opportunities.id, ids));

    for (const row of rows) {
      const actorIntent = row.actors.find(
        (actor) => actor.userId === userId && typeof actor.intent === 'string' && actor.intent.trim().length > 0,
      )?.intent?.trim();
      if (actorIntent) resolved[row.id] = actorIntent;
    }

    return resolved;
  }


  // ─────────────────────────────────────────────────────────────────────────
  // NegotiationGraph (rewrite, #1494) — implements the protocol's
  // `NegotiationGraphDatabase` port by duck typing (adapters must not import
  // from `@indexnetwork/protocol`; see the file-top note on
  // `NegotiationCounterpartyBinding`). A negotiation is one `tasks` row, its
  // own `conversations` row (never pair-shared), and its own messages.
  // ─────────────────────────────────────────────────────────────────────────

  /** `NegotiationGraphDatabase`'s opportunity read — mirrors `OpportunityDatabaseAdapter.getOpportunity`. */
  async getOpportunity(id: string): Promise<OpportunityRow | null> {
    const [row] = await db.select().from(opportunities).where(eq(opportunities.id, id)).limit(1);
    return row ? toOpportunityRow(row) : null;
  }

  /** `NegotiationGraphDatabase`'s intent read — mirrors `ChatDatabaseAdapter.getIntent`. */
  async getIntent(intentId: string) {
    const rows = await db
      .select({
        id: intents.id,
        payload: intents.payload,
        summary: intents.summary,
        isPrivate: intents.isPrivate,
        createdAt: intents.createdAt,
        updatedAt: intents.updatedAt,
        userId: intents.userId,
        archivedAt: intents.archivedAt,
        embedding: intents.embedding,
        sourceType: intents.sourceType,
        sourceId: intents.sourceId,
        status: intents.status,
      })
      .from(intents)
      .where(eq(intents.id, intentId))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const emb = row.embedding;
    const embedding: number[] | null =
      emb == null
        ? null
        : Array.isArray(emb) && emb.length > 0 && Array.isArray(emb[0])
          ? (emb[0] as number[])
          : Array.isArray(emb)
            ? (emb as number[])
            : null;
    return {
      id: row.id,
      payload: row.payload,
      summary: row.summary,
      isPrivate: row.isPrivate,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      userId: row.userId,
      archivedAt: row.archivedAt,
      embedding: embedding ?? undefined,
      sourceType: row.sourceType ?? undefined,
      sourceId: row.sourceId ?? undefined,
      status: row.status,
    };
  }

  /**
   * Update the status of an opportunity. Used by the negotiation graph/timeout queues
   * to advance the opportunity lifecycle (negotiating → pending/rejected).
   * @param id - Opportunity ID
   * @param status - New status
   * @returns The updated opportunity id+status, or null if not found
   */
  async updateOpportunityStatus(
    id: string,
    status: 'negotiating' | 'pending' | 'accepted' | 'rejected' | 'expired',
  ): Promise<{ id: string; status: 'negotiating' | 'pending' | 'accepted' | 'rejected' | 'expired' } | null> {
    if (status === 'accepted' || status === 'negotiating') return null;
    const applied = await recordOpportunityEvent(id, {
      type: status === 'pending' ? 'agreed' : status === 'rejected' ? 'declined' : 'expired',
      actorUserId: null,
    });
    if (!applied.ok) return null;
    const row = { id, status: applied.status };
    emitOpportunityLifecycleBestEffort(row);
    emitOpportunityTransitionBestEffort(row);
    return row;
  }

}

/** Singleton instance of the conversation database adapter. */

let _convDbInstance: ConversationDatabaseAdapter | null = null;
export function _convDb(): ConversationDatabaseAdapter {
  if (!_convDbInstance) _convDbInstance = new ConversationDatabaseAdapter();
  return _convDbInstance;
}

/**
 * Database adapter for Chat Graph and its subgraphs.
 * Session/message methods delegate to ConversationDatabaseAdapter (unified adapter).
 */
