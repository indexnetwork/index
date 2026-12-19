import { and, db, eq, inArray, isNull, schema, sql } from './database.shared';

/** A network's steward wiring as stored in `networks.permissions.steward`. */
export type StewardWiring = NonNullable<schema.NetworkPermissionsState['steward']>;

/** Thrown by {@link StewardDatabaseAdapter.writeSteward} when an enable finds the steward already on. */
export class StewardAlreadyOnError extends Error {
  constructor() {
    super('The steward is already on for this network');
    this.name = 'StewardAlreadyOnError';
  }
}

/** What enable and disable read about a network. */
export interface StewardNetworkRow {
  id: string;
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
      .select({ id: schema.networks.id, permissions: schema.networks.permissions })
      .from(schema.networks)
      .where(and(eq(schema.networks.id, networkId), isNull(schema.networks.deletedAt)))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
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
}

export const stewardDatabaseAdapter = new StewardDatabaseAdapter();
