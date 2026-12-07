import { AuthDatabaseAdapter } from '../../adapters/auth.adapter';
import { getRedisClient } from '../../adapters/cache.adapter';
import { ChatDatabaseAdapter } from '../../adapters/chat.database.adapter';
import { getTrustedOrigins } from '../cors';
import { sendVerificationEmail } from '../email/verification.handler';
import { sendMagicLinkEmail } from '../email/magic-link.handler';
import { isRedisConfigured } from '../redis-env';

import { createAuth, WEB_APP_URL, type AuthSecondaryStorage } from './betterauth';
import { isInviteLanding } from './invite-landing';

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
const indexEarlyNetworkId = process.env.INDEX_EARLY_NETWORK_ID?.trim();
const networkDb = new ChatDatabaseAdapter();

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
  onIndexSignIn: indexEarlyNetworkId
    ? async (userId, callbackURL) => {
        // Index Early is for people who arrive at Index on their own. A
        // sign-in on an invite landing, or an existing tie to another network
        // (invited by link or email earlier), keeps them out of it.
        if (isInviteLanding(callbackURL, WEB_APP_URL)) return;
        const invited = await networkDb
          .hasNetworkTieOutside(userId, indexEarlyNetworkId)
          .catch(() => true);
        if (invited) return;
        await networkDb.addMemberToNetwork(indexEarlyNetworkId, userId, 'member').catch(() => {});
      }
    : undefined,
});
