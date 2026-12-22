/**
 * Profile hold: a member with no intro is matched with nobody, their own
 * intents search for no one, and Index takes no negotiation turns for them,
 * until they write one. Other people's agents read the intro to decide whether
 * a meeting makes sense, so searching before it exists spends both sides'
 * attention on a blank. Their intents are kept; saving an intro wakes their
 * agent to search at once.
 *
 * An unverified account (an introduced ghost) is never held: its introducer
 * vouches for it, and it is reached through them.
 *
 * Nobody else is told that a member is held. They just don't appear yet.
 */
import { db, eq, schema, sql } from './database.shared';
import { log } from '../lib/log';
import { publishUserEvent } from '../lib/user-events';

const logger = log.lib.from('profile-hold');

type Executor = Pick<typeof db, 'select'>;

/** @returns Whether members without an intro are held. Off unless PROFILE_HOLD_ENABLED is "true". */
export function profileHoldEnabled(): boolean {
  return process.env.PROFILE_HOLD_ENABLED === 'true';
}

/** @returns Whether an intro counts as written. */
export function hasIntro(intro: string | null | undefined): boolean {
  return Boolean(intro?.trim());
}

/**
 * The SQL condition that a joined `users` row is not held. Always true while
 * the hold is off.
 */
export function notProfileHeldSql() {
  if (!profileHoldEnabled()) return sql`true`;
  return sql`(${schema.users.emailVerified} = false or coalesce(btrim(${schema.users.intro}), '') <> '')`;
}

/**
 * @param userId - The member.
 * @param executor - A transaction, when the answer must hold inside one.
 * @returns Whether the member is held for want of an intro. Always false while the hold is off.
 */
export async function isProfileHeld(userId: string, executor: Executor = db): Promise<boolean> {
  if (!profileHoldEnabled()) return false;
  const [row] = await executor.select({ verified: schema.users.emailVerified, intro: schema.users.intro })
    .from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  return Boolean(row && row.verified && !hasIntro(row.intro));
}

/**
 * A held member just wrote their first intro: wake their agent so their
 * intents search now. Never throws.
 *
 * @param userId - The member.
 * @param before - Their intro before the save.
 * @param after - Their intro after it.
 */
export async function noteIntroWritten(userId: string, before: string | null | undefined, after: string | null | undefined): Promise<void> {
  if (!profileHoldEnabled() || hasIntro(before) || !hasIntro(after)) return;
  try {
    logger.info('Member wrote an intro; releasing their intents', { userId });
    await publishUserEvent(userId, {
      type: 'owner.returned', id: `${userId}:intro:${Date.now()}`, title: '', body: '', data: {},
    });
  } catch (error) {
    logger.warn('Waking after intro failed', { userId, error: error instanceof Error ? error.message : String(error) });
  }
}
