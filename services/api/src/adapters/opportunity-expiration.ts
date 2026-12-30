import { sql, type SQLWrapper } from 'drizzle-orm';

import { pacingEnabled } from './agent-pacing.flag';

const DEFAULT_EXPIRATION_HOURS = 96;

/** Older callers get four days from creation; agent-supplied deadlines take precedence. */
export function creationDeadline(expiresAt?: Date, now = new Date()): Date {
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= now)) {
    throw new Error('expiresAt must be a future timestamp');
  }
  return expiresAt ?? new Date(now.getTime() + DEFAULT_EXPIRATION_HOURS * 60 * 60 * 1000);
}

/** The saved deadline is the only authority after the one-time legacy migration. */
export function opportunityExpiration(status: SQLWrapper, expiresAt: SQLWrapper) {
  // Under pacing, agents negotiate without a deadline: only the people's window, once both agents agree, runs out.
  if (pacingEnabled()) return sql<string | null>`case when ${status} = 'pending' then ${expiresAt} else null end`;
  return sql<string | null>`case when ${status} in ('negotiating', 'pending')
    then ${expiresAt} else null end`;
}

/** People always get at least this long to answer once the agents agree. */
export const INTRODUCTION_MIN_HOURS = 72;

/**
 * Deadline once the agents agree: the saved deadline, or {@link INTRODUCTION_MIN_HOURS}
 * from now if that is later. Never shortens an agent's deadline; negotiation time
 * no longer eats the people's window.
 */
export function introductionDeadline(expiresAt: SQLWrapper) {
  // Under pacing there was no negotiation deadline to keep: the people get exactly their window.
  if (pacingEnabled()) return sql<Date>`now() + make_interval(hours => ${INTRODUCTION_MIN_HOURS})`;
  return sql<Date>`greatest(${expiresAt}, now() + make_interval(hours => ${INTRODUCTION_MIN_HOURS}))`;
}
