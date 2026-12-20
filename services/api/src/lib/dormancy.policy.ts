/**
 * The rules of dormancy, free of storage so they can be tested alone. See
 * dormancy.database.adapter.ts for where they are applied.
 */

/** A click this soon after delivery is a link scanner, not the person. */
export const SCANNER_CLICK_MS = 2 * 60 * 1000;

const DAY_MS = 86_400_000;

/** @returns Days without activity after which a member is quiet: DORMANT_DAYS, else 30. */
export function dormantDays(env: Record<string, string | undefined> = process.env): number {
  const days = Number(env.DORMANT_DAYS);
  return Number.isFinite(days) && days > 0 ? days : 30;
}

/** @returns The instant at or before which a member's last activity makes them quiet. */
export function activeCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * @param member - Whether the account's email is verified, and its last activity.
 * @returns Whether the member is quiet. An unverified account (an introduced
 * ghost) never is: it is reached through its introducer, not its own activity.
 */
export function isQuiet(member: { verified: boolean; lastActiveAt: Date | null }, now: Date, days: number): boolean {
  if (!member.verified) return false;
  return !member.lastActiveAt || member.lastActiveAt <= activeCutoff(now, days);
}

/**
 * @returns Whether an email click was the person: it came well after delivery.
 * A click whose delivery was never recorded is not counted.
 */
export function isPersonClick(deliveredAt: Date | null, clickedAt: Date): boolean {
  if (!deliveredAt) return false;
  return clickedAt.getTime() - deliveredAt.getTime() > SCANNER_CLICK_MS;
}
