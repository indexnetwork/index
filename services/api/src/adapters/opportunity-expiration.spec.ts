import { afterAll, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { creationDeadline, opportunityExpiration } from './opportunity-expiration';
import { expirationInput } from '../lib/opportunity/expiration-input';

const pg = new PGlite();
afterAll(() => pg.close());

async function deadline(status: string, explicit: string | null = null) {
  const expression = opportunityExpiration(sql`${status}::text`, sql`${explicit}::timestamptz`);
  const query = new PgDialect().sqlToQuery(sql`select ${expression} as deadline`);
  const result = await pg.query<{ deadline: Date | null }>(query.sql, query.params);
  return result.rows[0].deadline?.toISOString() ?? null;
}

test('agent deadline takes precedence, even when later than the fallback', async () => {
  for (const status of ['negotiating', 'pending']) {
    expect(await deadline(status, '2026-12-20Z')).toBe('2026-12-20T00:00:00.000Z');
    expect(await deadline(status, '2026-12-02Z')).toBe('2026-12-02T00:00:00.000Z');
  }
});
test('unset deadlines stay unset; reads never calculate legacy timeouts', async () => {
  expect(await deadline('negotiating')).toBeNull();
  expect(await deadline('pending')).toBeNull();
});
test('new creations still get a fixed default when no agent deadline is supplied', () => {
  expect(creationDeadline(undefined, new Date('2026-12-01T00:00:00Z')).toISOString()).toBe('2026-12-05T00:00:00.000Z');
});
test('creation preserves explicit deadline and rejects invalid or past values', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const chosen = new Date('2026-12-20T00:00:00Z');
  expect(creationDeadline(chosen, now)).toEqual(chosen);
  expect(() => creationDeadline(now, now)).toThrow();
  expect(() => creationDeadline(new Date('invalid'), now)).toThrow();
  expect(expirationInput.safeParse('invalid').success).toBe(false);
  expect(expirationInput.safeParse('2020-01-01T00:00:00Z').success).toBe(false);
  expect(expirationInput.safeParse(new Date(Date.now() + 86400000).toISOString()).success).toBe(true);
});
test('settled opportunities have no upcoming expiration', async () => {
  for (const status of ['accepted', 'rejected', 'expired']) {
    expect(await deadline(status, '2026-12-20Z')).toBeNull();
  }
});
