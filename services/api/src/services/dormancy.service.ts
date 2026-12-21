/**
 * Dormancy for the layers that may not reach adapters: recording that a member
 * acted, from the paths where the person shows up without a session. See
 * dormancy.database.adapter.ts for what quiet means.
 */
import { isClickByPerson, noteActivity } from '../adapters/dormancy.database.adapter';

export { dormancyEnabled } from '../adapters/dormancy.database.adapter';

/** @param userId - The member who acted just now, e.g. from a signed email link. */
export function recordActivity(userId: string): void {
  noteActivity(userId);
}

/**
 * Count an email click as the member acting, unless it came so soon after
 * delivery that a link scanner made it. Never throws.
 *
 * @param userId - The member the email was sent to.
 * @param emailId - The Resend email clicked.
 * @param clickedAt - When the click happened.
 */
export async function recordEmailClick(userId: string, emailId: string, clickedAt: Date): Promise<void> {
  if (process.env.NODE_ENV === 'test') return;
  try {
    if (await isClickByPerson(emailId, clickedAt)) noteActivity(userId, clickedAt);
  } catch {
    // Activity is best-effort.
  }
}
