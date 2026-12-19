import { agentDatabaseAdapter, type AgentRegistryStore } from '../adapters/agent.database.adapter';
import { conversationDatabaseAdapter, type ConversationDatabaseAdapter } from '../adapters/database.adapter';
import { stewardDatabaseAdapter, type StewardDatabaseAdapter, type StewardWiring } from '../adapters/steward.database.adapter';
import { log } from '../lib/log';
import { createStewardKey, revokeStewardKey } from '../lib/steward/steward-key';

const logger = log.service.from('StewardService');

/** How long a call to the steward service may take before it counts as failed. */
const STEWARD_SERVICE_TIMEOUT_MS = 10_000;

/** A refused steward change, carrying the HTTP status the controller answers with. */
export class StewardError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'StewardError';
  }
}

/**
 * Call the steward service. A missing URL or secret, a timeout, a network
 * error and any non-2xx answer all throw, so a caller can treat every one
 * of them as "the service did not take it".
 * @param method - HTTP method.
 * @param path - Path under `STEWARD_SERVICE_URL`.
 * @param body - JSON body, when there is one.
 */
async function callStewardService(method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<void> {
  const base = process.env.STEWARD_SERVICE_URL?.trim();
  const secret = process.env.STEWARD_SERVICE_SECRET;
  if (!base) throw new Error('STEWARD_SERVICE_URL is not set');
  if (!secret) throw new Error('STEWARD_SERVICE_SECRET is not set');
  const response = await fetch(`${base.replace(/\/+$/, '')}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-steward-secret': secret },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(STEWARD_SERVICE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Steward service answered ${response.status}`);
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
      await this.db.writeSteward(networkId, steward, true);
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
        logger.error('Steward registration failed', { networkId, error: error instanceof Error ? error.message : String(error) });
        throw new StewardError('The steward could not be started. It stays off; try again later.', 502);
      }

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
   * Revoke the key, mark the steward off, and tell the steward service. The
   * service call is best effort: with the key gone the steward can do nothing.
   */
  private async switchOff(networkId: string, steward: StewardWiring | undefined): Promise<void> {
    if (!steward?.enabled) return;
    await revokeStewardKey(steward.apiKeyId);
    await this.db.writeSteward(networkId, { ...steward, enabled: false });
    try {
      await callStewardService('DELETE', `/stewards/${encodeURIComponent(networkId)}`);
    } catch (error: unknown) {
      logger.warn('Steward service did not take the switch-off', { networkId, error: error instanceof Error ? error.message : String(error) });
    }
    logger.info('Steward disabled', { networkId });
  }
}

export const stewardService = new StewardService();
