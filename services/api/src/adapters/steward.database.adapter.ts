import { activeOwnIntentsWhere, and, db, desc, eq, inArray, isNotNull, isNull, normalizeEmbedding, schema, sql } from './database.shared';

/** A network's steward wiring as stored in `networks.permissions.steward`. */
export type StewardWiring = NonNullable<schema.NetworkPermissionsState['steward']>;

/** Thrown by {@link StewardDatabaseAdapter.writeSteward} when an enable finds the steward already on. */
export class StewardAlreadyOnError extends Error {
  constructor() {
    super('The steward is already on for this network');
    this.name = 'StewardAlreadyOnError';
  }
}

/** Which of a person's intents joining a network would share: their own live, non-private ones with an embedding. */
function shareableIntentsWhere(userId: string) {
  return and(activeOwnIntentsWhere(userId), eq(schema.intents.isPrivate, false), isNotNull(schema.intents.embedding));
}

/** A join request as the steward reads it: who asked, and where it stands. */
export interface StewardJoinRequestRow {
  userId: string;
  name: string;
  bio: string | null;
  status: schema.NetworkJoinRequestStatus;
  source: 'request' | 'link';
  reason: string | null;
  createdAt: Date;
  /** When the person's account was made. */
  accountCreatedAt: Date;
  /** Whether staff have shadowbanned the account. */
  shadowbanned: boolean;
}

/** An applicant's intent that joining would share into the network. */
export interface StewardApplicantIntent {
  id: string;
  statement: string;
  embedding: number[];
}

/** A person's own profile facts, as the decision model reads them. */
export interface StewardPersonRow {
  id: string;
  name: string;
  intro: string | null;
  location: string | null;
  timezone: string | null;
}

/** What enable and disable read about a network. */
export interface StewardNetworkRow {
  id: string;
  title: string;
  permissions: schema.NetworkPermissionsState;
}

/**
 * StewardDatabaseAdapter
 *
 * SQL for switching a network's steward on and off: the network's steward
 * wiring, its owners, and the steward conversation's participants.
 */
export class StewardDatabaseAdapter {
  /**
   * Read a live network's permissions.
   * @param networkId - The network to read.
   * @returns The network, or null when it does not exist or was deleted.
   */
  async getNetwork(networkId: string): Promise<StewardNetworkRow | null> {
    const [row] = await db
      .select({ id: schema.networks.id, title: schema.networks.title, permissions: schema.networks.permissions })
      .from(schema.networks)
      .where(and(eq(schema.networks.id, networkId), isNull(schema.networks.deletedAt)))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      permissions: row.permissions ?? { joinPolicy: 'invite_only', invitationLink: null },
    };
  }

  /**
   * Current owners of a network.
   * @param networkId - The network.
   * @returns Owner user ids, oldest membership first.
   */
  async listOwnerIds(networkId: string): Promise<string[]> {
    const rows = await db
      .select({ userId: schema.networkMembers.userId })
      .from(schema.networkMembers)
      .where(and(
        eq(schema.networkMembers.networkId, networkId),
        sql`'owner' = ANY(${schema.networkMembers.permissions})`,
        isNull(schema.networkMembers.deletedAt),
      ))
      .orderBy(schema.networkMembers.createdAt);
    return rows.map((row) => row.userId);
  }

  /**
   * Who sits in the steward chat besides the steward: current owners and admins.
   * @param networkId - The network.
   * @returns Their user ids, oldest membership first.
   */
  async listOwnerAndAdminIds(networkId: string): Promise<string[]> {
    const rows = await db
      .select({ userId: schema.networkMembers.userId })
      .from(schema.networkMembers)
      .where(and(
        eq(schema.networkMembers.networkId, networkId),
        sql`${schema.networkMembers.permissions} && ARRAY['owner', 'admin']::text[]`,
        isNull(schema.networkMembers.deletedAt),
      ))
      .orderBy(schema.networkMembers.createdAt);
    return rows.map((row) => row.userId);
  }

  /**
   * Replace the steward wiring, leaving every other permission as it is.
   * The row is locked for the read-modify-write, since `permissions` is a
   * `json` column and cannot be patched in place.
   * @param networkId - The network.
   * @param steward - The new wiring, or null to remove it.
   * @param requireAdminApproval - When given, also set this flag.
   * @param options.onlyIfOff - Refuse with {@link StewardAlreadyOnError} when the
   *   stored steward is already on. Enable sets this, so of two concurrent
   *   enables exactly one writes.
   */
  async writeSteward(
    networkId: string,
    steward: StewardWiring | null,
    requireAdminApproval?: boolean,
    options: { onlyIfOff?: boolean } = {},
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ permissions: schema.networks.permissions })
        .from(schema.networks)
        .where(eq(schema.networks.id, networkId))
        .for('update');
      if (!row) throw new Error('Network not found');
      const current: schema.NetworkPermissionsState = row.permissions ?? { joinPolicy: 'invite_only', invitationLink: null };
      if (options.onlyIfOff && current.steward?.enabled) throw new StewardAlreadyOnError();
      const { steward: _previous, ...rest } = current;
      const next: schema.NetworkPermissionsState = {
        ...rest,
        ...(steward && { steward }),
        ...(requireAdminApproval !== undefined && { requireAdminApproval }),
      };
      await tx
        .update(schema.networks)
        .set({ permissions: next, updatedAt: new Date() })
        .where(eq(schema.networks.id, networkId));
    });
  }

  /**
   * Add participants to a conversation. Someone already in it stays as they are.
   * @param conversationId - The conversation.
   * @param participants - Who to add.
   */
  async addParticipants(
    conversationId: string,
    participants: { participantId: string; participantType: 'user' | 'agent' }[],
  ): Promise<void> {
    if (participants.length === 0) return;
    await db
      .insert(schema.conversationParticipants)
      .values(participants.map((p) => ({ conversationId, ...p })))
      .onConflictDoNothing();
  }

  /**
   * Remove participants from a conversation.
   * @param conversationId - The conversation.
   * @param participantIds - Who to remove.
   */
  async removeParticipants(conversationId: string, participantIds: string[]): Promise<void> {
    if (participantIds.length === 0) return;
    await db
      .delete(schema.conversationParticipants)
      .where(and(
        eq(schema.conversationParticipants.conversationId, conversationId),
        inArray(schema.conversationParticipants.participantId, participantIds),
      ));
  }

  /**
   * Whether a steward key is still the live key of its network's enabled
   * steward: the key row exists and is enabled, and the network's stored
   * steward is on and names this key. One indexed query.
   * @param networkId - The steward's network.
   * @param apiKeyId - The key.
   */
  async isStewardKeyLive(networkId: string, apiKeyId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: schema.networks.id })
      .from(schema.networks)
      .innerJoin(schema.apikeys, and(
        eq(schema.apikeys.id, apiKeyId),
        eq(schema.apikeys.enabled, true),
        sql`(${schema.apikeys.expiresAt} IS NULL OR ${schema.apikeys.expiresAt} > now())`,
      ))
      .where(and(
        eq(schema.networks.id, networkId),
        isNull(schema.networks.deletedAt),
        sql`(${schema.networks.permissions}::jsonb -> 'steward' ->> 'enabled') = 'true'`,
        sql`(${schema.networks.permissions}::jsonb -> 'steward' ->> 'apiKeyId') = ${apiKeyId}`,
      ))
      .limit(1);
    return Boolean(row);
  }

  /**
   * Whether a conversation still exists.
   * @param conversationId - The conversation.
   */
  async conversationExists(conversationId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
      .limit(1);
    return Boolean(row);
  }

  /**
   * A live member's roles in a network.
   * @param networkId - The network.
   * @param userId - The person.
   * @returns Their permissions (`owner`, `admin`, `member`), or null when they are not a member.
   */
  async getMemberPermissions(networkId: string, userId: string): Promise<string[] | null> {
    const [row] = await db
      .select({ permissions: schema.networkMembers.permissions })
      .from(schema.networkMembers)
      .where(and(
        eq(schema.networkMembers.networkId, networkId),
        eq(schema.networkMembers.userId, userId),
        isNull(schema.networkMembers.deletedAt),
      ))
      .limit(1);
    return row ? (row.permissions ?? []) : null;
  }

  /**
   * Current members of a network, by name, with their role and the day they
   * joined: who they are, nothing about what they do. Deleted accounts are left out.
   * @param networkId - The network.
   * @returns Their user ids, names, roles and join days (`YYYY-MM-DD`), by name.
   */
  async listMemberNames(networkId: string): Promise<{ userId: string; name: string; role: 'owner' | 'admin' | 'member'; joinedAt: string }[]> {
    const rows = await db
      .select({ userId: schema.networkMembers.userId, name: schema.users.name, permissions: schema.networkMembers.permissions, joinedAt: schema.networkMembers.createdAt })
      .from(schema.networkMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.networkMembers.userId))
      .where(and(
        eq(schema.networkMembers.networkId, networkId),
        isNull(schema.networkMembers.deletedAt),
        isNull(schema.users.deletedAt),
      ))
      .orderBy(schema.users.name);
    return rows.map(({ userId, name, permissions, joinedAt }) => ({
      userId,
      name,
      joinedAt: joinedAt.toISOString().slice(0, 10),
      role: permissions?.includes('owner') ? 'owner' as const : permissions?.includes('admin') ? 'admin' as const : 'member' as const,
    }));
  }

  /**
   * Join requests in the given states, newest first. Deleted accounts are left out.
   * @param networkId - The network.
   * @param statuses - Which states to list.
   */
  async listJoinRequests(networkId: string, statuses: schema.NetworkJoinRequestStatus[]): Promise<StewardJoinRequestRow[]> {
    if (statuses.length === 0) return [];
    return db
      .select({
        userId: schema.networkJoinRequests.userId,
        name: schema.users.name,
        bio: schema.users.intro,
        status: schema.networkJoinRequests.status,
        source: schema.networkJoinRequests.source,
        reason: schema.networkJoinRequests.reason,
        createdAt: schema.networkJoinRequests.createdAt,
        accountCreatedAt: schema.users.createdAt,
        shadowbannedAt: schema.users.shadowbannedAt,
      })
      .from(schema.networkJoinRequests)
      .innerJoin(schema.users, eq(schema.users.id, schema.networkJoinRequests.userId))
      .where(and(
        eq(schema.networkJoinRequests.networkId, networkId),
        inArray(schema.networkJoinRequests.status, statuses),
        isNull(schema.users.deletedAt),
      ))
      .orderBy(desc(schema.networkJoinRequests.createdAt))
      .then((rows) => rows.map(({ shadowbannedAt, ...row }) => ({ ...row, shadowbanned: shadowbannedAt !== null })));
  }

  /**
   * One person's join request in a network.
   * @returns Its status and who decided it, or null when they have none.
   */
  async getJoinRequest(
    networkId: string,
    userId: string,
  ): Promise<{ status: schema.NetworkJoinRequestStatus; decidedBy: 'owner' | 'steward' | null; source: 'request' | 'link'; createdAt: Date } | null> {
    const [row] = await db
      .select({
        status: schema.networkJoinRequests.status,
        decidedBy: schema.networkJoinRequests.decidedBy,
        source: schema.networkJoinRequests.source,
        createdAt: schema.networkJoinRequests.createdAt,
      })
      .from(schema.networkJoinRequests)
      .where(and(eq(schema.networkJoinRequests.networkId, networkId), eq(schema.networkJoinRequests.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Record a decision on an existing join request. A request that is not in
   * one of `from` is left alone, so a decision never lands on a row that moved
   * under it.
   * @param networkId - The network.
   * @param userId - The applicant.
   * @param from - The states the request may be in.
   * @param decision - The new status, who decided, and why.
   * @returns Whether a request was updated.
   */
  async decideJoinRequest(
    networkId: string,
    userId: string,
    from: schema.NetworkJoinRequestStatus[],
    decision: { status: schema.NetworkJoinRequestStatus; decidedBy: 'owner' | 'steward'; reason: string | null },
  ): Promise<boolean> {
    const now = new Date();
    const updated = await db
      .update(schema.networkJoinRequests)
      .set({ ...decision, decidedAt: now, updatedAt: now })
      .where(and(
        eq(schema.networkJoinRequests.networkId, networkId),
        eq(schema.networkJoinRequests.userId, userId),
        inArray(schema.networkJoinRequests.status, from),
      ))
      .returning({ userId: schema.networkJoinRequests.userId });
    return updated.length > 0;
  }

  /**
   * Write a join request in the given state, creating it when there is none:
   * the `admitted` record beside a new membership, or the waitlisted or
   * blocked request after someone leaves the member list (undo, removal).
   * @param networkId - The network.
   * @param userId - The person.
   * @param decision - The status, who decided, and why.
   */
  async upsertJoinRequest(
    networkId: string,
    userId: string,
    decision: { status: schema.NetworkJoinRequestStatus; decidedBy: 'owner' | 'steward'; reason: string | null },
    /** The original request's way in and time, kept when its row was cleared before this write. */
    original?: { source: 'request' | 'link'; createdAt: Date },
  ): Promise<void> {
    const now = new Date();
    await db
      .insert(schema.networkJoinRequests)
      .values({ networkId, userId, ...original, ...decision, decidedAt: now })
      .onConflictDoUpdate({
        target: [schema.networkJoinRequests.networkId, schema.networkJoinRequests.userId],
        set: { ...decision, decidedAt: now, updatedAt: now },
      });
  }

  /**
   * Names of accounts that still exist, for the people the steward's chat lines
   * are about. A deleted account has no name here, so its lines stay unnamed.
   * @param userIds - The people.
   */
  async namesOf(userIds: string[]): Promise<Map<string, string>> {
    if (userIds.length === 0) return new Map();
    const rows = await db
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(and(inArray(schema.users.id, userIds), isNull(schema.users.deletedAt)));
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * Intent statements by id, for the steward chat's match lines. A deleted or
   * archived intent has none here, so its match drops out.
   * @param intentIds - The intents.
   */
  async statementsOf(intentIds: string[]): Promise<Map<string, string>> {
    if (intentIds.length === 0) return new Map();
    const rows = await db
      .select({ id: schema.intents.id, payload: schema.intents.payload, summary: schema.intents.summary })
      .from(schema.intents)
      .where(and(inArray(schema.intents.id, intentIds), isNull(schema.intents.archivedAt)));
    return new Map(rows.map((row) => [row.id, row.summary?.trim() || row.payload]));
  }

  /**
   * The intents joining would share into a network: active, own and not
   * private (the rule `linkMemberIntents` applies), with a stored embedding.
   * @param userId - The applicant.
   */
  async listShareableIntents(userId: string): Promise<StewardApplicantIntent[]> {
    const rows = await db
      .select({ id: schema.intents.id, payload: schema.intents.payload, summary: schema.intents.summary, embedding: schema.intents.embedding })
      .from(schema.intents)
      .where(shareableIntentsWhere(userId))
      .orderBy(desc(schema.intents.createdAt));
    return rows
      .map((row) => ({ id: row.id, statement: row.summary?.trim() || row.payload, embedding: normalizeEmbedding(row.embedding) }))
      .filter((row) => row.embedding.length > 0);
  }

  /**
   * The statements of {@link listShareableIntents}, newest first, without the embeddings.
   * @param userId - The applicant.
   */
  async listShareableStatements(userId: string): Promise<string[]> {
    const rows = await db
      .select({ payload: schema.intents.payload, summary: schema.intents.summary, embedding: schema.intents.embedding })
      .from(schema.intents)
      .where(shareableIntentsWhere(userId))
      .orderBy(desc(schema.intents.createdAt));
    return rows
      .filter((row) => normalizeEmbedding(row.embedding).length > 0)
      .map((row) => row.summary?.trim() || row.payload);
  }

  /**
   * What a network says it is for: its title and the owner's own words.
   * @param networkId - The network.
   */
  async getNetworkPurpose(networkId: string): Promise<{ title: string; prompt: string | null } | null> {
    const [row] = await db
      .select({ title: schema.networks.title, prompt: schema.networks.prompt })
      .from(schema.networks)
      .where(and(eq(schema.networks.id, networkId), isNull(schema.networks.deletedAt)))
      .limit(1);
    return row ?? null;
  }

  /**
   * A live person's own profile facts.
   * @returns The person, or null when the account is missing or deleted.
   */
  async getPerson(userId: string): Promise<StewardPersonRow | null> {
    const [row] = await db
      .select({ id: schema.users.id, name: schema.users.name, intro: schema.users.intro, location: schema.users.location, timezone: schema.users.timezone })
      .from(schema.users)
      .where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)))
      .limit(1);
    return row ?? null;
  }
}

export const stewardDatabaseAdapter = new StewardDatabaseAdapter();
