import { sql, type SQLWrapper } from 'drizzle-orm';

/** People get this long to answer once the agents agree. */
export const INTRODUCTION_MIN_HOURS = 72;

/**
 * The deadline an opportunity is born with. Agents negotiate without one;
 * only an introduction already in front of the people (`pending`) has a
 * window, and it is theirs: {@link INTRODUCTION_MIN_HOURS}.
 */
export function creationDeadline(status: string, now = new Date()): Date | null {
  return status === 'pending' ? new Date(now.getTime() + INTRODUCTION_MIN_HOURS * 3_600_000) : null;
}

/** Only the people's window runs out; a negotiation never expires on a clock. */
export function opportunityExpiration(status: SQLWrapper, expiresAt: SQLWrapper) {
  return sql<string | null>`case when ${status} = 'pending' then ${expiresAt} else null end`;
}

/** Deadline once the agents agree: {@link INTRODUCTION_MIN_HOURS} from now. */
export function introductionDeadline() {
  return sql<Date>`now() + make_interval(hours => ${INTRODUCTION_MIN_HOURS})`;
}
