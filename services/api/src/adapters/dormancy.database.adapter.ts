/**
 * Dormancy: a member who has done nothing for {@link dormantDays} days is
 * quiet. Nobody is matched with a quiet member, their own intents search for
 * no one, and their hosted agent takes no turns. Any activity makes them
 * active again at once, and their agent gets a wake to find people that same
 * visit.
 *
 * Activity is the person, never an agent acting alone for them: a signed-in
 * request, a call from their own external agent (MCP), a yes or no from an
 * email link, an email reply, or a click in an email well after delivery
 * (scanners click within seconds). Email opens never count: mail clients
 * fetch images on their own.
 *
 * An unverified account (an introduced ghost) is never quiet: it is reached
 * through its introducer, not by its own activity.
 *
 * Nobody else is told that a member is quiet. They just stop appearing.
 */
import { db, eq, schema, sql } from './database.shared';
import { log } from '../lib/log';
import { activeCutoff as policyCutoff, dormantDays as policyDays, isPersonClick, isQuiet } from '../lib/dormancy.policy';
import { publishUserEvent } from '../lib/user-events';

const logger = log.lib.from('dormancy');

type Executor = Pick<typeof db, 'select' | 'execute'>;

/** @returns Whether quiet members are left out. Off by default, so merging this changes nothing until the platform opts in. */
export function dormancyEnabled(): boolean {
  return process.env.DORMANCY_ENABLED === 'true';
}

/** @returns Days without activity after which a member is quiet. */
export function dormantDays(): number {
  return policyDays();
}

/** @returns The instant at or before which a member's last activity makes them quiet. */
export function activeCutoff(now: Date = new Date()): Date {
  return policyCutoff(now, policyDays());
}

/**
 * The SQL condition that a joined `users` row is not quiet. Always true while
 * dormancy is off.
 *
 * @param now - The clock the cutoff is read against.
 */
export function notDormantSql(now: Date = new Date()) {
  if (!dormancyEnabled()) return sql`true`;
  return sql`(${schema.users.emailVerified} = false or ${schema.users.lastActiveAt} > ${activeCutoff(now).toISOString()}::timestamptz)`;
}

/**
 * @param userId - The member.
 * @param executor - A transaction, when the answer must hold inside one.
 * @returns Whether the member is quiet now. Always false while dormancy is off.
 */
export async function isDormant(userId: string, executor: Executor = db, now: Date = new Date()): Promise<boolean> {
  if (!dormancyEnabled()) return false;
  const [row] = await executor.select({ verified: schema.users.emailVerified, at: schema.users.lastActiveAt })
    .from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!row) return false;
  return isQuiet({ verified: row.verified, lastActiveAt: row.at }, now, policyDays());
}

/** A member's activity is written at most this often. */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;
/** In-process memory of the last write per member, so a busy session costs no query. */
const touched = new Map<string, number>();
const TOUCHED_MAX = 50_000;

/**
 * Record that the member did something. Cheap and safe to call on every
 * request: it writes at most once an hour per member and never throws.
 *
 * When this ends a quiet stretch, the member's agent is woken so their
 * intents search again now rather than at their next morning.
 *
 * @param userId - The member who acted.
 * @param at - When they acted; defaults to now.
 * @returns Whether the member was quiet until this call.
 */
export async function markActive(userId: string, at: Date = new Date()): Promise<boolean> {
  if (!userId) return false;
  const last = touched.get(userId);
  if (last !== undefined && at.getTime() - last < TOUCH_INTERVAL_MS) return false;
  if (touched.size >= TOUCHED_MAX) touched.clear();
  touched.set(userId, at.getTime());
  try {
    const rows = await db.execute(sql`
      WITH prev AS (
        SELECT id, last_active_at, email_verified FROM ${schema.users}
        WHERE id = ${userId}
          AND deleted_at IS NULL
          AND (last_active_at IS NULL OR last_active_at < ${new Date(at.getTime() - TOUCH_INTERVAL_MS).toISOString()}::timestamptz)
        FOR UPDATE
      )
      UPDATE ${schema.users} u SET last_active_at = ${at.toISOString()}::timestamptz
      FROM prev WHERE u.id = prev.id
      RETURNING prev.last_active_at AS previous, prev.email_verified AS verified
    `) as unknown as Array<{ previous: Date | string | null; verified: boolean }>;
    const [row] = rows;
    if (!row || !row.verified) return false;
    const previous = row.previous ? new Date(row.previous) : null;
    const wasDormant = isQuiet({ verified: true, lastActiveAt: previous }, at, policyDays());
    if (wasDormant && dormancyEnabled()) {
      logger.info('Member is back', { userId, quietSince: previous?.toISOString() ?? null });
      await publishUserEvent(userId, {
        type: 'owner.returned', id: `${userId}:${at.getTime()}`, title: '', body: '', data: {},
      });
    }
    return wasDormant;
  } catch (error) {
    touched.delete(userId);
    logger.warn('Recording activity failed', { userId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Fire-and-forget form of {@link markActive}, for request paths that must not wait. Skipped under test. */
export function noteActivity(userId: string, at?: Date): void {
  if (process.env.NODE_ENV === 'test') return;
  void markActive(userId, at);
}

/**
 * @param emailId - The Resend email the click came from.
 * @param clickedAt - When it was clicked.
 * @returns Whether a person made the click, judged against the email's delivery.
 */
export async function isClickByPerson(emailId: string, clickedAt: Date): Promise<boolean> {
  const [row] = await db.select({ at: sql<Date | string | null>`min(${schema.emailEvents.occurredAt})` })
    .from(schema.emailEvents)
    .where(sql`${schema.emailEvents.emailId} = ${emailId} and ${schema.emailEvents.type} = 'delivered'`);
  return isPersonClick(row?.at ? new Date(row.at) : null, clickedAt);
}
