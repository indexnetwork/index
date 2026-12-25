import { sql, type SQLWrapper } from 'drizzle-orm';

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
  return sql<string | null>`case when ${status} in ('negotiating', 'pending')
    then ${expiresAt} else null end`;
}
