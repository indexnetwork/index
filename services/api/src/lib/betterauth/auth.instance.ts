import { AuthDatabaseAdapter } from '../../adapters/auth.adapter';
import { getRedisClient } from '../../adapters/cache.adapter';
import { ChatDatabaseAdapter } from '../../adapters/chat.database.adapter';
import { UserDatabaseAdapter } from '../../adapters/user.database.adapter';
import { agentVillageService } from '../../services/agent-village.service';
import { getTrustedOrigins } from '../cors';
import { sendVerificationEmail } from '../email/verification.handler';
import { sendMagicLinkEmail } from '../email/magic-link.handler';
import { isRedisConfigured } from '../redis-env';
import { log } from '../log';

import { createAuth, type AuthSecondaryStorage } from './betterauth';

const authDb = new AuthDatabaseAdapter();

/**
 * Shared Redis secondary storage. Only constructed when Redis is actually
 * configured; otherwise Better Auth uses its built-in in-memory store.
 */
const secondaryStorage: AuthSecondaryStorage | undefined = isRedisConfigured()
  ? {
      async get(key) {
        const redis = getRedisClient();
        return redis.get(`better-auth:${key}`);
      },
      async set(key, value, ttl) {
        const redis = getRedisClient();
        if (ttl != null && ttl > 0) {
          await redis.setex(`better-auth:${key}`, ttl, value);
        } else {
          // Better Auth occasionally writes keys without a TTL; cap at 30 days
          // to prevent unbounded Redis growth.
          await redis.setex(`better-auth:${key}`, 60 * 60 * 24 * 30, value);
        }
      },
      async delete(key) {
        const redis = getRedisClient();
        await redis.del(`better-auth:${key}`);
      },
    }
  : undefined;

const edgeCityNetworkId = process.env.EDGE_CITY_NETWORK_ID;
const bonfiresNetworkId = process.env.BONFIRES_NETWORK_ID?.trim();
const networkDb = new ChatDatabaseAdapter();
const userDb = new UserDatabaseAdapter();
const logger = log.lib.from('auth.instance');

export const auth = createAuth({
  authDb,
  verifyUnclaimedGoogleEmail: (email) => authDb.verifyUnclaimedGoogleEmail(email),
  getTrustedOrigins,
  sendMagicLinkEmail,
  sendVerificationEmail,
  secondaryStorage,
  onEdgeCitySignIn: edgeCityNetworkId
    ? async (userId) => {
        await networkDb.addMemberToNetwork(edgeCityNetworkId, userId, 'member');
      }
    : undefined,
  onBonfiresSignIn: bonfiresNetworkId
    ? async (userId) => {
        await networkDb.addMemberToNetwork(bonfiresNetworkId, userId, 'member');
      }
    : undefined,
  onAgentVillageSignIn: async (userId, collectiveIds) => {
    await agentVillageService.onSignIn(userId, collectiveIds);
  },
  // A ghost signing in gets the notifications a new sign-up has.
  onVerifiedUserUpdated: async (userId) => {
    try {
      if (await userDb.restoreClaimedNotificationDefaults(userId)) {
        logger.info('Claimed profile: notification defaults restored', { userId });
      }
    } catch (error) {
      logger.warn('Restoring notification defaults failed', { userId, error: String(error) });
    }
  },
});
