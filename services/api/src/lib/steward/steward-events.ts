import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { conversationParticipants } from '../../schemas/conversation.schema';

import db from '../drizzle/drizzle';
import { log } from '../log';
import * as schema from '../../schemas/database.schema';
import { publishUserEvent, type UserEventType } from '../user-events';

const logger = log.lib.from('steward-events');

/** The events a network's steward hears on its owner's stream. */
export type StewardEventType = Extract<
  UserEventType,
  | 'network.join_requested'
  | 'network.member_joined'
  | 'network.member_left'
  | 'network.intent_added'
  | 'network.steward_message'
  | 'user.deleted'
>;

type StewardWiring = NonNullable<schema.NetworkPermissionsState['steward']>;

/**
 * The steward wiring of a network, only while it is switched on.
 * @param networkId - The network to read.
 * @returns The wiring, or null when the network has no enabled steward.
 */
async function enabledSteward(networkId: string): Promise<StewardWiring | null> {
  const [row] = await db
    .select({ permissions: schema.networks.permissions })
    .from(schema.networks)
    .where(and(eq(schema.networks.id, networkId), isNull(schema.networks.deletedAt)))
    .limit(1);
  const steward = (row?.permissions as schema.NetworkPermissionsState | null)?.steward;
  return steward?.enabled ? steward : null;
}

/**
 * Tell a network's steward that something happened in it, on its owner's
 * stream. Does nothing unless the network has an enabled steward. Never
 * throws: a failed event is logged, and the request that caused it goes on.
 * @param networkId - The network the event is about.
 * @param type - What happened.
 * @param data - Pointers to the record that moved; `networkId` is added.
 */
export async function publishStewardEvent(
  networkId: string,
  type: StewardEventType,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const steward = await enabledSteward(networkId);
    if (!steward) return;
    await publishUserEvent(steward.ownerUserId, {
      type,
      id: crypto.randomUUID(),
      title: '',
      body: '',
      data: { networkId, ...data },
    });
  } catch (error: unknown) {
    logger.error('Failed to publish steward event', { networkId, type, error: String(error) });
  }
}

/**
 * Publish `network.intent_added` for intents just linked into a network.
 * The steward config is read once for the whole batch and the events are
 * published directly from it.
 * @param networkId - The network the intents joined.
 * @param intentIds - The intents newly linked.
 * @param userId - Their owner, when the caller knows it; otherwise it is read.
 */
export async function publishIntentsAddedToNetwork(
  networkId: string,
  intentIds: readonly string[],
  userId?: string,
): Promise<void> {
  if (intentIds.length === 0) return;
  try {
    const steward = await enabledSteward(networkId);
    if (!steward) return;
    const owners = new Map<string, string>();
    if (!userId) {
      const rows = await db
        .select({ id: schema.intents.id, userId: schema.intents.userId })
        .from(schema.intents)
        .where(inArray(schema.intents.id, [...intentIds]));
      for (const row of rows) owners.set(row.id, row.userId);
    }
    for (const intentId of intentIds) {
      const owner = userId ?? owners.get(intentId);
      if (!owner) continue;
      await publishUserEvent(steward.ownerUserId, {
        type: 'network.intent_added',
        id: crypto.randomUUID(),
        title: '',
        body: '',
        data: { networkId, intentId, userId: owner },
      });
    }
  } catch (error: unknown) {
    logger.error('Failed to publish intent_added', { networkId, error: String(error) });
  }
}

/**
 * A person the steward has waitlisted wrote or changed an intent. They are not
 * in the network, so the intent is not linked; the steward still reads it to
 * decide. Gated on the user holding a waitlisted request at all; each such
 * network's steward is then checked by {@link publishStewardEvent}. Never throws.
 * @param userId - The applicant who wrote the intent.
 * @param intentId - The intent created or updated.
 */
export async function publishWaitlistedApplicantIntent(userId: string, intentId: string): Promise<void> {
  try {
    // Gate: one small read of the user's waitlisted requests. Most people have none, and stop here.
    const waiting = await db
      .select({ networkId: schema.networkJoinRequests.networkId })
      .from(schema.networkJoinRequests)
      .where(and(eq(schema.networkJoinRequests.userId, userId), eq(schema.networkJoinRequests.status, 'waitlisted')));
    if (waiting.length === 0) return;
    for (const { networkId } of waiting) {
      await publishStewardEvent(networkId, 'network.intent_added', { intentId, applicantId: userId });
    }
  } catch (error: unknown) {
    logger.error('Failed to publish waitlisted applicant intent', { userId, intentId, error: String(error) });
  }
}

/**
 * Tell every steward whose network this person asked to join, or belongs to,
 * that their account is going away. Call before the account's rows are removed.
 * Never throws.
 * @param userId - The user being deleted.
 */
export async function publishUserDeletedToStewards(userId: string): Promise<void> {
  try {
    const stewarded = sql`${schema.networks.permissions}->'steward'->>'enabled' = 'true'`;
    const [requested, joined] = await Promise.all([
      db
        .select({ networkId: schema.networkJoinRequests.networkId })
        .from(schema.networkJoinRequests)
        .innerJoin(schema.networks, eq(schema.networks.id, schema.networkJoinRequests.networkId))
        .where(and(eq(schema.networkJoinRequests.userId, userId), isNull(schema.networks.deletedAt), stewarded)),
      db
        .select({ networkId: schema.networkMembers.networkId })
        .from(schema.networkMembers)
        .innerJoin(schema.networks, eq(schema.networks.id, schema.networkMembers.networkId))
        .where(and(eq(schema.networkMembers.userId, userId), isNull(schema.networkMembers.deletedAt), isNull(schema.networks.deletedAt), stewarded)),
    ]);
    const networkIds = new Set([...requested, ...joined].map((row) => row.networkId));
    for (const networkId of networkIds) await publishStewardEvent(networkId, 'user.deleted', { userId });
  } catch (error: unknown) {
    logger.error('Failed to publish user.deleted to stewards', { userId, error: String(error) });
  }
}

/**
 * The network whose steward owns this conversation, if any. Conversations carry
 * no metadata of their own, so the link is the other way round: the network's
 * `permissions.steward.conversationId`.
 * @param conversationId - The conversation a message was posted into.
 * @returns The network id, or null for any other conversation.
 */
export async function stewardNetworkIdForConversation(conversationId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: schema.networks.id })
    .from(schema.networks)
    .where(and(
      isNull(schema.networks.deletedAt),
      sql`${schema.networks.permissions}->'steward'->>'conversationId' = ${conversationId}`,
    ))
    .limit(1);
  return row?.id ?? null;
}

/**
 * A message was posted into a conversation; if it is a steward's conversation,
 * the steward hears about it. Never throws.
 * @param conversationId - Where the message was posted.
 * @param messageId - The message.
 */
export async function publishStewardMessage(conversationId: string, messageId: string): Promise<void> {
  try {
    // Ordinary DMs have no agent seat; skip the networks scan for them.
    const [agentSeat] = await db
      .select({ id: conversationParticipants.participantId })
      .from(conversationParticipants)
      .where(and(eq(conversationParticipants.conversationId, conversationId), eq(conversationParticipants.participantType, 'agent')))
      .limit(1);
    if (!agentSeat) return;
    const networkId = await stewardNetworkIdForConversation(conversationId);
    if (!networkId) return;
    await publishStewardEvent(networkId, 'network.steward_message', { conversationId, messageId });
  } catch (error: unknown) {
    logger.error('Failed to publish steward message', { conversationId, messageId, error: String(error) });
  }
}
