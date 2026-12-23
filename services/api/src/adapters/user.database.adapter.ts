import { publishUserInvalidation } from '../lib/user-events';

import { BasicUserInfo, NewsletterUserData, NotificationPreferences, OnboardingState, User, UserWithGraph, and, db, desc, eq, gt, inArray, sessions, sql, userNotificationSettings, userSocials, users } from './database.shared';

/** A live session presented as a device: metadata only, never the token. */
export interface DeviceSession {
  id: string;
  userAgent: string | null;
  createdAt: Date;
  expiresAt: Date;
}

import { EnrichmentDatabaseAdapter } from './enrichment.database.adapter';
import { isUUID } from '../lib/keys';

export class UserDatabaseAdapter {
  /**
   * Find user by ID
   */
  async findById(userId: string): Promise<typeof users.$inferSelect | null> {
    const result = await db.select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    return result[0] ?? null;
  }

  /**
   * Find multiple users by IDs. Returns public profile fields only (same shape as single-user API).
   */
  async findByIds(userIds: string[]): Promise<Array<{ id: string; name: string; username: string | null; intro: string | null; avatar: string | null; location: string | null; socials: Array<{ id: string; userId: string; label: string; value: string }>; createdAt: Date; updatedAt: Date }>> {
    if (userIds.length === 0) return [];
    const userRows = await db.select({
      id: users.id,
      name: users.name,
      username: users.username,
      intro: users.intro,
      avatar: users.avatar,
      location: users.location,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    })
      .from(users)
      .where(inArray(users.id, userIds));

    const socialRows = await db.select()
      .from(userSocials)
      .where(inArray(userSocials.userId, userIds));

    const socialsByUser = new Map<string, Array<{ id: string; userId: string; label: string; value: string }>>();
    for (const s of socialRows) {
      const arr = socialsByUser.get(s.userId) ?? [];
      arr.push({ id: s.id, userId: s.userId, label: s.label, value: s.value });
      socialsByUser.set(s.userId, arr);
    }

    return userRows.map(u => ({
      ...u,
      socials: socialsByUser.get(u.id) ?? [],
    }));
  }

  /** Of these users, the ones who have not verified their email. */
  async findUnverifiedIds(userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await db.select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, userIds), eq(users.emailVerified, false)));
    return new Set(rows.map(r => r.id));
  }

  /**
   * Find user by email.
   */
  async findByEmail(email: string): Promise<typeof users.$inferSelect | null> {
    const result = await db.select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    return result[0] ?? null;
  }

  /**
   * Create a domain user.
   */
  async create(data: {
    email: string;
    name?: string;
    intro?: string;
    location?: string;
  }): Promise<typeof users.$inferSelect> {
    const [row] = await db.insert(users)
      .values({
        email: data.email,
        name: data.name ?? data.email.split('@')[0],
        intro: data.intro ?? null,
        location: data.location ?? null,
      })
      .returning();
    if (!row) throw new Error('User insert did not return a row');
    return row;
  }

  /**
   * Delete user by ID (for test teardown). Does not delete related rows; call other adapters first if needed.
   */
  async deleteById(userId: string): Promise<void> {
    await db.delete(users).where(eq(users.id, userId));
  }

  /**
   * Delete user by email (for test teardown). Finds by email then deletes.
   */
  async deleteByEmail(email: string): Promise<void> {
    const u = await this.findByEmail(email);
    if (u) await this.deleteById(u.id);
  }

  /**
   * Find user by username.
   * @param username - The user's username, already lowercased
   * @returns User record or null
   */
  async findByUsername(username: string): Promise<typeof users.$inferSelect | null> {
    const result = await db.select()
      .from(users)
      .where(eq(users.username, username))
      .limit(1);
    return result[0] ?? null;
  }

  /**
   * Find user by ID or username. Detects UUID format to decide which column to query.
   * @param idOrUsername - UUID or username
   * @returns User record or null
   */
  async findByIdOrUsername(idOrUsername: string): Promise<typeof users.$inferSelect | null> {
    if (isUUID(idOrUsername)) {
      return this.findById(idOrUsername);
    }
    return this.findByUsername(idOrUsername.toLowerCase());
  }

  /**
   * Find user with joined profile and notification settings
   */
  async findWithGraph(userId: string): Promise<UserWithGraph | null> {
    const userResult = await db.select({
      user: users,
      settings: userNotificationSettings,
    })
      .from(users)
      .leftJoin(userNotificationSettings, eq(users.id, userNotificationSettings.userId))
      .where(eq(users.id, userId))
      .limit(1);

    if (userResult.length === 0) {
      return null;
    }

    const { user, settings } = userResult[0];

    const socialRows = await db.select()
      .from(userSocials)
      .where(eq(userSocials.userId, userId));

    const hasProfile = Boolean(user.intro?.trim() || user.name?.trim());

    return {
      ...user,
      socials: socialRows.map(s => ({ id: s.id, userId: s.userId, label: s.label, value: s.value })),
      hasProfile,
      notificationPreferences: (settings?.preferences as NotificationPreferences | undefined) ?? {},
    };
  }

  async getSocials(userId: string): Promise<Array<{ id: string; userId: string; label: string; value: string }>> {
    const rows = await db.select()
      .from(userSocials)
      .where(eq(userSocials.userId, userId));
    return rows.map(s => ({ id: s.id, userId: s.userId, label: s.label, value: s.value }));
  }

  async setSocials(userId: string, socials: { label: string; value: string }[]): Promise<void> {
    const profileAdapter = new EnrichmentDatabaseAdapter();
    return profileAdapter.setUserSocials(userId, socials);
  }

  /**
   * Update user
   */
  async update(userId: string, data: Partial<User>): Promise<typeof users.$inferSelect | null> {
    const { socials: _socials, ...rest } = data as Partial<User> & { socials?: unknown };
    const result = await db.update(users)
      .set({
        ...rest,
        updatedAt: new Date()
      })
      .where(eq(users.id, userId))
      .returning();

    if (result[0] && ['name', 'intro', 'location', 'onboarding'].some((key) => key in rest)) {
      await publishUserInvalidation(userId, 'agent.configuration');
    }
    return result[0] || null;
  }

  /**
   * Deletes all sessions for a user (used before soft-delete to invalidate auth).
   * @param userId - The user whose sessions should be removed
   */
  async deleteUserSessions(userId: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.userId, userId));
  }

  /**
   * Lists a user's live sessions as device metadata. The session token is
   * deliberately not selected: this feeds a settings list, and the native shell
   * discards any response carrying credential material.
   * @param userId - The user whose devices should be listed
   * @returns One row per unexpired session, newest first
   */
  async listUserDevices(userId: string): Promise<DeviceSession[]> {
    return db.select({
      id: sessions.id,
      userAgent: sessions.userAgent,
      createdAt: sessions.createdAt,
      expiresAt: sessions.expiresAt,
    })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
      .orderBy(desc(sessions.createdAt));
  }

  /**
   * Deletes one of a user's sessions, signing that device out.
   * @param userId - Owner of the session, scoping the delete
   * @param sessionId - The session to remove
   * @returns Whether a session was removed
   */
  async deleteUserSession(userId: string, sessionId: string): Promise<boolean> {
    const removed = await db.delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
      .returning({ id: sessions.id });

    return removed.length > 0;
  }

  /**
   * Soft delete user
   */
  async softDelete(userId: string): Promise<void> {
    await db.update(users)
      .set({ deletedAt: new Date() })
      .where(eq(users.id, userId));
  }

  /**
   * Get user details for newsletter
   */
  async getUserForNewsletter(userId: string): Promise<NewsletterUserData | null> {
    const userRes = await db.select({
      id: users.id,
      email: users.email,
      name: users.name,
      intro: users.intro,
      timezone: users.timezone,
      lastSent: users.lastWeeklyEmailSentAt,
      prefs: userNotificationSettings.preferences,
      unsubscribeToken: userNotificationSettings.unsubscribeToken,
      onboarding: users.onboarding
    })
      .from(users)
      .leftJoin(userNotificationSettings, eq(users.id, userNotificationSettings.userId))
      .where(eq(users.id, userId))
      .limit(1);

    return userRes[0] || null;
  }

  /**
   * Get basic info for multiple users
   */
  async getUsersBasicInfo(userIds: string[]): Promise<BasicUserInfo[]> {
    if (userIds.length === 0) return [];

    return db.select({
      id: users.id,
      name: users.name,
      intro: users.intro
    })
      .from(users)
      .where(inArray(users.id, userIds));
  }

  /**
   * Update last weekly email sent timestamp
   */
  async updateLastWeeklyEmailSent(userId: string): Promise<void> {
    await db.update(users)
      .set({ lastWeeklyEmailSentAt: new Date() })
      .where(eq(users.id, userId));
  }

  /**
   * Whether the user's MCP onboarding already ran.
   */
  async isMcpOnboarded(userId: string): Promise<boolean> {
    const result = await db.select({ onboarding: users.onboarding })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return Boolean(result[0]?.onboarding?.mcpOnboardedAt);
  }

  /**
   * Stamp the end of MCP onboarding once. Leaves the rest of onboarding alone
   * and publishes no invalidation, since no agent configuration changed.
   */
  async markMcpOnboarded(userId: string): Promise<void> {
    await db.update(users)
      .set({ onboarding: sql`(coalesce(${users.onboarding}::jsonb, '{}'::jsonb) || jsonb_build_object('mcpOnboardedAt', ${new Date().toISOString()}::text))::json` })
      .where(and(eq(users.id, userId), sql`${users.onboarding}->>'mcpOnboardedAt' is null`));
  }

  /**
   * Someone made a profile for before they signed in (an imported ghost, an
   * introduced contact) has signed in: give them what a new sign-up gets. Their
   * morning brief was switched off while nobody could read it; a missing key
   * means on. Only before they finish first run, so a member's own choice in
   * settings is never undone.
   *
   * @returns Whether anything changed.
   */
  async restoreClaimedNotificationDefaults(userId: string): Promise<boolean> {
    const result = await db.execute(sql`
      update user_notification_settings s
      set preferences = (coalesce(s.preferences::jsonb, '{}'::jsonb) - 'morningBrief' - 'connectionUpdates' - 'weeklyNewsletter')::json,
          updated_at = now()
      from users u
      where u.id = s.user_id
        and s.user_id = ${userId}
        and u.email_verified
        and u.onboarding->>'completedAt' is null
        and s.preferences->>'morningBrief' = 'false'
      returning s.user_id
    `);
    const rows = (result as unknown as { rows?: unknown[] }).rows ?? (Array.isArray(result) ? result : []);
    return rows.length > 0;
  }

  /** Intro, location, link count and onboarding state, for the MCP profile check. */
  async getProfileCompleteness(userId: string): Promise<{
    intro: string | null;
    location: string | null;
    socialCount: number;
    onboarding: OnboardingState | null;
  } | null> {
    const [row] = await db.select({
      intro: users.intro,
      location: users.location,
      onboarding: users.onboarding,
      socialCount: sql<number>`(select count(*)::int from ${userSocials} where ${userSocials.userId} = ${users.id})`,
    })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row ? { ...row, onboarding: (row.onboarding as OnboardingState | null) ?? null } : null;
  }

  /**
   * Stamp an onboarding timestamp unless a recent one exists. True only for
   * the caller whose update set it, so concurrent requests act once.
   */
  async claimOnboardingStamp(
    userId: string,
    key: 'profileResearchAt' | 'profileNudgedAt',
    olderThanHours?: number,
  ): Promise<boolean> {
    const stale = olderThanHours === undefined
      ? sql`${users.onboarding}->>${key} is null`
      : sql`(${users.onboarding}->>${key} is null or (${users.onboarding}->>${key})::timestamptz < now() - make_interval(hours => ${olderThanHours}))`;
    const rows = await db.update(users)
      .set({ onboarding: sql`(coalesce(${users.onboarding}::jsonb, '{}'::jsonb) || jsonb_build_object(${key}::text, ${new Date().toISOString()}::text))::json` })
      .where(and(eq(users.id, userId), stale))
      .returning({ id: users.id });
    return rows.length > 0;
  }

  /** Merge keys into the onboarding state, leaving the rest alone. */
  async mergeOnboarding(userId: string, patch: Partial<OnboardingState>): Promise<void> {
    await db.update(users)
      .set({ onboarding: sql`(coalesce(${users.onboarding}::jsonb, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)::json` })
      .where(eq(users.id, userId));
  }

  /**
   * Initialize default notification settings for a new user.
   * Idempotent - safe to call multiple times (does nothing if settings exist).
   */
  async setupDefaultNotificationSettings(userId: string): Promise<void> {
    await db.insert(userNotificationSettings)
      .values({
        userId,
        preferences: {},
      })
      .onConflictDoNothing();
  }

  /**
   * Ensure notification settings exist for a user
   */
  async ensureNotificationSettings(userId: string): Promise<{ unsubscribeToken: string | null }> {
    const [upsertedSettings] = await db.insert(userNotificationSettings)
      .values({
        userId,
        preferences: {},
      })
      .onConflictDoUpdate({
        target: userNotificationSettings.userId,
        set: {
          updatedAt: new Date()
        }
      })
      .returning({
        unsubscribeToken: userNotificationSettings.unsubscribeToken
      });

    return upsertedSettings;
  }

  /**
   * Upsert notification preferences for a user
   */
  async updateNotificationPreferences(userId: string, preferences: Partial<NotificationPreferences>): Promise<void> {
    const [existing] = await db.select().from(userNotificationSettings).where(eq(userNotificationSettings.userId, userId)).limit(1);
    const current = (existing?.preferences ?? {}) as NotificationPreferences;
    const next = { ...current, ...preferences };
    if (existing) {
      await db.update(userNotificationSettings)
        .set({ preferences: next, updatedAt: new Date() })
        .where(eq(userNotificationSettings.userId, userId));
    } else {
      await db.insert(userNotificationSettings)
        .values({ userId, preferences: next });
    }
  }

}

// ═══════════════════════════════════════════════════════════════════════════════
// File Database Adapter
// ═══════════════════════════════════════════════════════════════════════════════

