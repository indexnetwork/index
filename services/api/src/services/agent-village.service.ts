import { AgentVillageDatabaseAdapter, agentVillageDatabaseAdapter } from '../adapters/agent-village.database.adapter';
import { getRedisClient } from '../adapters/cache.adapter';
import { chatDatabaseAdapter } from '../adapters/database.adapter';
import { collectiveNames } from '../lib/agent-village/collectives';
import { type AgentVillageEvent, eventVerifier } from '../lib/agent-village/events';
import { log } from '../lib/log';
import { isRedisConfigured } from '../lib/redis-env';
import { API_URL } from '../lib/betterauth/betterauth';
import { publishStewardEvent, publishUserDeletedToStewards } from '../lib/steward/steward-events';

const logger = log.service.from('agent-village');

/** An accepted event's id is remembered this long: the service retries for seven days. */
const EVENT_SEEN_S = 8 * 24 * 60 * 60;

export type EventOutcome = 'accepted' | 'repeat' | 'unknown_subject' | 'left_not_member' | 'erased' | 'detached';

/**
 * Agent Village collectives on Index: one invite-only network per collective,
 * people added at sign-in and by `collective-joined`, taken out by
 * `collective-left`, and erased by `account-deleted`.
 */
export class AgentVillageService {
  private verify: ((token: string) => Promise<AgentVillageEvent>) | null = null;

  constructor(private readonly db: AgentVillageDatabaseAdapter = agentVillageDatabaseAdapter) {}

  /** The account service's address, or null while Agent Village is not configured. */
  issuer(): string | null {
    return process.env.AGENT_VILLAGE_ISSUER?.trim().replace(/\/+$/, '') || null;
  }

  /**
   * After an Agent Village sign-in: add the person to the network of each
   * collective their token lists, making any network that does not exist yet.
   * Removes nothing and imports none of their other intents.
   */
  async onSignIn(userId: string, collectiveIds: string[]): Promise<void> {
    await this.join(userId, collectiveIds);
  }

  /** Verify an event token, then act on it once. Throws EventRefused for a token that does not verify. */
  async handleEvent(token: string): Promise<{ event: AgentVillageEvent; outcome: EventOutcome }> {
    const issuer = this.issuer();
    if (!issuer) throw new Error('Agent Village is not configured');
    if (!this.verify) {
      this.verify = eventVerifier({ issuer, jwksUrl: process.env.AGENT_VILLAGE_JWKS_URL, audience: API_URL });
    }
    const event = await this.verify(token);

    const seenKey = `agent-village:event:${event.jti}`;
    const redis = isRedisConfigured() ? getRedisClient() : null;
    if (redis && (await redis.get(seenKey))) return { event, outcome: 'repeat' };
    const outcome = await this.apply(event);
    if (redis) await redis.setex(seenKey, EVENT_SEEN_S, outcome);
    return { event, outcome };
  }

  private async apply(event: AgentVillageEvent): Promise<EventOutcome> {
    const userId = await this.db.userIdForSubject(event.sub);
    if (!userId) return 'unknown_subject';

    switch (event.kind) {
      case 'collective-joined':
        await this.join(userId, [event.collective]);
        return 'accepted';
      case 'collective-left': {
        const network = (await this.db.collectiveNetworks([event.collective])).get(event.collective);
        if (!network) return 'left_not_member';
        const result = await chatDatabaseAdapter.removeMemberFromNetwork(network.networkId, userId);
        return result.success ? 'accepted' : 'left_not_member';
      }
      case 'account-deleted': {
        // Stewards forget the person first; they read nothing once the rows are gone.
        await publishUserDeletedToStewards(userId);
        const result = await this.db.erase(userId);
        await clearSessions(userId, result.sessionTokens);
        if (result.kind === 'detached') {
          for (const networkId of result.networkIds) void publishStewardEvent(networkId, 'network.member_left', { userId });
        }
        logger.info('Agent Village erase', { kind: result.kind });
        return result.kind;
      }
      default: {
        const unknown: never = event;
        throw new Error(`event kind ${(unknown as { kind: string }).kind}`);
      }
    }
  }

  private async join(userId: string, collectiveIds: string[]): Promise<void> {
    const ids = [...new Set(collectiveIds)];
    if (ids.length === 0) return;
    const issuer = this.issuer();
    const names = issuer ? await collectiveNames(issuer, ids) : null;
    await this.db.ensureCollectiveNetworks(ids.map((id) => ({ id, name: names?.get(id) ?? null })));
    await chatDatabaseAdapter.joinCollectiveNetworks(userId, ids);
  }
}

/**
 * Sessions are cached in Redis as well as Postgres, and the auth guard reads the
 * cache: an erased person's cached sessions must go too.
 */
async function clearSessions(userId: string, tokens: string[]): Promise<void> {
  if (!isRedisConfigured()) return;
  const redis = getRedisClient();
  const keys = [`better-auth:active-sessions-${userId}`, ...tokens.map((token) => `better-auth:${token}`)];
  await redis.del(...keys);
}

export const agentVillageService = new AgentVillageService();
