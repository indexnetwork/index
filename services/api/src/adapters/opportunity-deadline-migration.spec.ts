import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const pg = new PGlite();
const migration = readFileSync(new URL('../../drizzle/0045_opportunity_deadlines.sql', import.meta.url), 'utf8');
beforeAll(async () => {
  await pg.exec(`
    create table opportunities (id text primary key, status text, expires_at timestamptz);
    create table negotiations (id text, opportunity_id text, created_at timestamptz, updated_at timestamptz, settled_at timestamptz, awaiting_user_id text);
    create table negotiation_turns (negotiation_id text, created_at timestamptz);
    create table opportunity_events (opportunity_id text, type text, at timestamptz);
    insert into opportunities values ('pending','pending',null), ('active','negotiating',null),
      ('paused','negotiating',null), ('resumed','negotiating',null), ('explicit','pending','2027-01-01Z'),
      ('settled','accepted',null), ('unknown','pending',null);
    insert into negotiations values
      ('active','active','2026-12-01Z','2026-12-02Z',null,'user'),
      ('paused','paused','2026-12-01Z','2026-12-02Z',null,null),
      ('resumed','resumed','2026-12-01Z','2026-12-10Z',null,'user');
    insert into negotiation_turns values ('active','2026-12-03Z'), ('resumed','2026-12-03Z');
    insert into opportunity_events values ('pending','agreed','2026-12-24T01:08:12.510714Z'),
      ('pending','committed','2026-12-25Z'), ('explicit','agreed','2026-12-01Z'), ('settled','agreed','2026-12-01Z');
  `);
});
afterAll(() => pg.close());

test('backfill preserves original deadlines, explicit choices and paused/terminal rows; reruns do not extend them', async () => {
  await pg.exec(`begin; ${migration} commit;`);
  const read = async () => (await pg.query<{ id: string; expires_at: Date | null }>('select * from opportunities order by id')).rows
    .map(row => [row.id, row.expires_at?.toISOString() ?? null]);
  const first = await read();
  expect(Object.fromEntries(first)).toEqual({
    active: '2026-12-07T00:00:00.000Z',
    explicit: '2027-01-01T00:00:00.000Z',
    paused: null,
    pending: '2026-12-27T01:08:12.510Z',
    resumed: '2026-12-14T00:00:00.000Z',
    settled: null,
    unknown: null,
  });
  await pg.exec("insert into negotiation_turns values ('active','2026-12-20Z')");
  await pg.exec(`begin; ${migration} commit;`);
  expect(await read()).toEqual(first);
});
