import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

/**
 * Normalize an email address for same-person deduplication: lowercase, trim,
 * strip `+tag` subaddressing, and fold Gmail dots / `googlemail.com`.
 */
export function canonicalEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.indexOf('@');
  if (at === -1) return normalized;
  const local = normalized.slice(0, at).split('+')[0]!;
  const domain = normalized.slice(at + 1);
  if (GMAIL_DOMAINS.has(domain)) return `${local.replace(/\./g, '')}@gmail.com`;
  return `${local}@${domain}`;
}

export function sameCanonicalEmail(a: string, b: string): boolean {
  return canonicalEmail(a) === canonicalEmail(b);
}

/** Postgres SQL equivalent of {@link canonicalEmail}. */
export function canonicalEmailSql(emailCol: SQLWrapper): SQL {
  return sql`(case
    when position('@' in btrim(${emailCol})) = 0 then lower(btrim(${emailCol}))
    when split_part(lower(btrim(${emailCol})), '@', 2) in ('gmail.com', 'googlemail.com')
      then replace(split_part(split_part(lower(btrim(${emailCol})), '@', 1), '+', 1), '.', '') || '@gmail.com'
    else split_part(split_part(lower(btrim(${emailCol})), '@', 1), '+', 1) || '@' || split_part(lower(btrim(${emailCol})), '@', 2)
  end)`;
}
