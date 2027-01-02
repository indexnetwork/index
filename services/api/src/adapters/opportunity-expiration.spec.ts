import { afterAll, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { creationDeadline, introductionDeadline, opportunityExpiration } from './opportunity-expiration';

const pg = new PGlite();
afterAll(() => pg.close());

async function deadline(status: string, explicit: string | null = null) {
  const expression = opportunityExpiration(sql`${status}::text`, sql`${explicit}::timestamptz`);
  const query = new PgDialect().sqlToQuery(sql`select ${expression} as deadline`);
  const result = await pg.query<{ deadline: Date | null }>(query.sql, query.params);
  return result.rows[0].deadline?.toISOString() ?? null;
}

test('only a pending introduction has a deadline', async () => {
  expect(await deadline('pending', '2026-12-20Z')).toBe('2026-12-20T00:00:00.000Z');
  for (const status of ['negotiating', 'accepted', 'rejected', 'expired']) {
    expect(await deadline(status, '2026-12-20Z')).toBeNull();
  }
});
test('unset deadlines stay unset', async () => {
  expect(await deadline('pending')).toBeNull();
});
test('a negotiation is born without a deadline; a pending introduction with the people\'s 72 hours', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  expect(creationDeadline('negotiating', now)).toBeNull();
  expect(creationDeadline('pending', now)?.toISOString()).toBe('2026-12-04T00:00:00.000Z');
});
test('agreement gives the people 72 hours from now', async () => {
  const query = new PgDialect().sqlToQuery(sql`select ${introductionDeadline()} as d, now() as now`);
  const { rows } = await pg.query<{ d: Date; now: Date }>(query.sql, query.params);
  expect((rows[0].d.getTime() - rows[0].now.getTime()) / 3_600_000).toBeCloseTo(72, 1);
});
