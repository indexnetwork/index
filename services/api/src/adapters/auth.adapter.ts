import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { sql } from 'drizzle-orm';

import db from '../lib/drizzle/drizzle';
import * as schema from '../schemas/database.schema';

/**
 * Database adapter for Better Auth integration.
 */
export class AuthDatabaseAdapter {
  /**
   * Google proved mailbox ownership. Claim only a domain-only user: never
   * bless an existing password, provider, session, API key, or OAuth grant.
   * Lock the parent first so concurrent FK-backed auth inserts cannot race
   * the eligibility check. Password signup for this email is disabled by the
   * caller's production-only policy; Better Auth's linking guard stays on.
   */
  async verifyUnclaimedGoogleEmail(email: string): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        select id from users
        where email = ${email} and email_verified = false and deleted_at is null
        for update
      `);
      await tx.execute(sql`
        update users u set email_verified = true, updated_at = now()
        where u.email = ${email} and u.email_verified = false and u.deleted_at is null
          and not exists (select 1 from accounts a where a.user_id = u.id)
          and not exists (select 1 from sessions s where s.user_id = u.id)
          and not exists (select 1 from apikey k where k.reference_id = u.id)
          and not exists (select 1 from oauth_access_token t where t.user_id = u.id)
          and not exists (select 1 from oauth_application a where a.user_id = u.id)
          and not exists (select 1 from oauth_consent c where c.user_id = u.id)
          and not exists (select 1 from device_code d where d.user_id = u.id)
      `);
    });
  }

  /**
   * Returns a configured drizzle adapter for Better Auth's `database` option.
   * Wraps the default adapter to intercept user creation so that an email
   * collision with an existing account surfaces as a duplicate signup rather
   * than a silent overwrite.
   */
  createDrizzleAdapter() {
    const baseAdapterFactory = drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        ...schema,
        user: schema.users,
        session: schema.sessions,
        account: schema.accounts,
        verification: schema.verifications,
        jwks: schema.jwks,
        apikey: schema.apikeys,
        deviceCode: schema.deviceCodes,
        oauthApplication: schema.oauthApplications,
        oauthAccessToken: schema.oauthAccessTokens,
        oauthConsent: schema.oauthConsents,
      },
    });

    // The drizzle adapter is a factory function: (options) => adapterObject
    return (options: unknown) => {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
      const resolved = (baseAdapterFactory as Function)(options);

      return {
        ...resolved,
        create: async (params: { model: string; data: Record<string, unknown>; [key: string]: unknown }) => {
          if (params.model === 'user') {
            // Normalize email to lowercase to prevent case-variant duplicates (IND-166).
            const data = { ...params.data } as typeof schema.users.$inferInsert;
            if (typeof data.email === 'string') {
              data.email = data.email.toLowerCase().trim();
            }
            // Use ON CONFLICT so a duplicate email is detected atomically.
            // Any email collision is an existing real account: RETURNING comes
            // back empty and we throw to intent a duplicate signup.
            const result = await db
              .insert(schema.users)
              .values(data)
              .onConflictDoNothing({ target: [schema.users.email] })
              .returning();

            if (!result[0]) {
              // Conflict with an existing account — nothing was inserted
              // so neither INSERT nor UPDATE happened. Surface as a constraint error.
              throw new Error(`User with this email already exists`);
            }

            return result[0];
          }
          return resolved.create(params);
        },
      };
    };
  }
}
