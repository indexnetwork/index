import { agentDatabaseAdapter, type AgentRegistryStore } from '../adapters/agent.database.adapter';
import { conversationDatabaseAdapter, type ConversationDatabaseAdapter } from '../adapters/database.adapter';
import { StewardAlreadyOnError, stewardDatabaseAdapter, type StewardDatabaseAdapter, type StewardWiring } from '../adapters/steward.database.adapter';
import { log } from '../lib/log';
import { createStewardKey, revokeStewardKey, revokeStewardKeysForNetwork } from '../lib/steward/steward-key';
import { callStewardService, unregisterSteward } from '../lib/steward/steward-service-client';

const logger = log.service.from('StewardService');

/** A refused steward change, carrying the HTTP status the controller answers with. */
export class StewardError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'StewardError';
  }
}

/**
 * StewardService
 *
 * Switches a network's steward on and off, and keeps it attached to an owner
 * as roles change. The steward acts for one owner with a key scoped to this
 * one network; its chat with the owners is a conversation whose id is kept in
 * `networks.permissions.steward`.
 */
export class StewardService {
  constructor(
    private readonly db: StewardDatabaseAdapter = stewardDatabaseAdapter,
    private readonly agents: AgentRegistryStore = agentDatabaseAdapter,
    private readonly conversations: ConversationDatabaseAdapter = conversationDatabaseAdapter,
  ) {}

  /**
   * Switch the steward on for an invite-only network, acting for the caller.
   * Re-enabling reuses the steward conversation. If anything fails, including
   * registration with the steward service, everything made here is undone and
   * the network's steward settings go back to what they were.
   * @param networkId - The network.
   * @param userId - The caller; must be an owner.
   * @returns The steward conversation.
   * @throws StewardError when the caller is not an owner, the network is not
   *   invite-only, the steward is already on, or the steward service fails.
   */
  async enable(networkId: string, userId: string): Promise<{ conversationId: string }> {
    const network = await this.db.getNetwork(networkId);
    if (!network) throw new StewardError('Network not found', 404);
    const owners = await this.db.listOwnerIds(networkId);
    if (!owners.includes(userId)) {
      throw new StewardError('Only an owner of this network can switch its steward on', 403);
    }
    if (network.permissions.joinPolicy !== 'invite_only') {
      throw new StewardError('The steward works only in invite-only networks', 400);
    }
    const previous = network.permissions.steward;
    if (previous?.enabled) throw new StewardError('The steward is already on for this network', 409);
    const previousApproval = network.permissions.requireAdminApproval === true;

    const undo: Array<() => Promise<unknown>> = [];
    try {
      // The steward's agent belongs to the owner it acts for.
      const reusable = previous?.agentId ? await this.agents.getAgent(previous.agentId) : null;
      let agentId: string;
      if (reusable && reusable.ownerId === userId) {
        agentId = reusable.id;
      } else {
        const agent = await this.agents.createAgent({
          ownerId: userId,
          name: 'Steward',
          type: 'system',
          metadata: { stewardNetworkId: networkId },
        });
        agentId = agent.id;
        undo.push(() => this.agents.deleteAgent(agent.id));
      }

      const participants = [
        ...owners.map((id) => ({ participantId: id, participantType: 'user' as const })),
        { participantId: agentId, participantType: 'agent' as const },
      ];
      let conversationId: string;
      if (previous?.conversationId && await this.db.conversationExists(previous.conversationId)) {
        conversationId = previous.conversationId;
        await this.db.addParticipants(conversationId, participants);
        if (agentId !== previous.agentId) {
          undo.push(() => this.db.removeParticipants(conversationId, [agentId]));
        }
      } else {
        const conversation = await this.conversations.createConversation(participants);
        conversationId = conversation.id;
        undo.push(() => this.conversations.deleteConversation(conversation.id));
      }

      const key = await createStewardKey(userId, networkId);
      undo.push(() => revokeStewardKey(key.id));

      const steward: StewardWiring = { enabled: true, agentId, ownerUserId: userId, conversationId, apiKeyId: key.id };
      try {
        await this.db.writeSteward(networkId, steward, true, { onlyIfOff: true });
      } catch (error: unknown) {
        if (error instanceof StewardAlreadyOnError) throw new StewardError(error.message, 409);
        throw error;
      }
      undo.push(() => this.db.writeSteward(networkId, previous ?? null, previousApproval));

      try {
        await callStewardService('POST', '/stewards', {
          networkId,
          ownerUserId: userId,
          agentId,
          apiKey: key.key,
          conversationId,
        });
      } catch (error: unknown) {
        // A timed-out call may still have registered; take it back.
        if (error instanceof Error && error.name === 'TimeoutError') undo.push(() => unregisterSteward(networkId));
        logger.error('Steward registration failed', { networkId, error: error instanceof Error ? error.message : String(error) });
        throw new StewardError('The steward could not be started. It stays off; try again later.', 502);
      }
      undo.push(() => unregisterSteward(networkId));

      // An earlier steward agent of another owner is retired now that this one is live.
      if (previous?.agentId && previous.agentId !== agentId) {
        await this.db.removeParticipants(conversationId, [previous.agentId]);
        await this.agents.deleteAgent(previous.agentId);
      }

      logger.info('Steward enabled', { networkId, agentId, conversationId });
      return { conversationId };
    } catch (error: unknown) {
      for (const step of undo.reverse()) {
        try {
          await step();
        } catch (undoError: unknown) {
          logger.error('Steward enable rollback step failed', { networkId, error: String(undoError) });
        }
      }
      throw error;
    }
  }

  /**
   * Switch the steward off. Its key stops working at once. The ids are kept
   * so switching it back on reuses the conversation. Pending and waitlisted
   * requests stay as they are, for the owners to review.
   * @param networkId - The network.
   * @param userId - The caller; must be an owner.
   * @throws StewardError when the network is missing or the caller is not an owner.
   */
  async disable(networkId: string, userId: string): Promise<void> {
    const network = await this.db.getNetwork(networkId);
    if (!network) throw new StewardError('Network not found', 404);
    const owners = await this.db.listOwnerIds(networkId);
    if (!owners.includes(userId)) {
      throw new StewardError('Only an owner of this network can switch its steward off', 403);
    }
    await this.switchOff(networkId, network.permissions.steward);
  }

  /**
   * A member just became an owner: let them into the steward conversation.
   * Never throws; the role change it follows has already happened.
   * @param networkId - The network.
   * @param userId - The new owner.
   */
  async onOwnerAdded(networkId: string, userId: string): Promise<void> {
    try {
      const steward = (await this.db.getNetwork(networkId))?.permissions.steward;
      if (!steward?.conversationId) return;
      await this.db.addParticipants(steward.conversationId, [{ participantId: userId, participantType: 'user' }]);
    } catch (error: unknown) {
      logger.error('Failed to add owner to steward conversation', { networkId, userId, error: String(error) });
    }
  }

  /**
   * Someone stopped being an owner (demoted or removed). They leave the
   * steward conversation. If the steward acted for them, it moves to another
   * owner, with a new key and registration in the same conversation; with no
   * other owner it switches off. Never throws.
   * @param networkId - The network.
   * @param userId - The former owner.
   */
  async onOwnerLost(networkId: string, userId: string): Promise<void> {
    try {
      const steward = (await this.db.getNetwork(networkId))?.permissions.steward;
      if (!steward) return;
      await this.db.removeParticipants(steward.conversationId, [userId]);
      if (!steward.enabled || steward.ownerUserId !== userId) return;

      await this.switchOff(networkId, steward);
      const [nextOwner] = await this.db.listOwnerIds(networkId);
      if (nextOwner) await this.enable(networkId, nextOwner);
    } catch (error: unknown) {
      logger.error('Failed to move the steward after an owner change', { networkId, userId, error: String(error) });
    }
  }

  /**
   * Revoke the steward's keys, mark it off, and tell the steward service. The
   * service call is best effort: with the keys gone the steward can do nothing.
   */
  private async switchOff(networkId: string, steward: StewardWiring | undefined): Promise<void> {
    if (!steward?.enabled) return;
    await revokeStewardKey(steward.apiKeyId);
    // Also any key a concurrent or interrupted enable left behind.
    await revokeStewardKeysForNetwork(networkId);
    await this.db.writeSteward(networkId, { ...steward, enabled: false });
    await unregisterSteward(networkId);
    logger.info('Steward disabled', { networkId });
  }

  /**
   * Whether a steward key is still its network's live key. An open event
   * stream asks this on every keepalive and closes once it is false.
   * @param networkId - The steward's network.
   * @param apiKeyId - The key the stream was opened with.
   */
  async isKeyLive(networkId: string, apiKeyId: string): Promise<boolean> {
    return this.db.isStewardKeyLive(networkId, apiKeyId);
  }
}

export const stewardService = new StewardService();
