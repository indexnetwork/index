import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import { contactInviteEmail, creditInvitesSql, invitedRecently, markShownSql, recordInviteSql, rotate, wantedContacts } from './invite';

import type { ProposalRow } from '../../adapters/introducer.database.adapter';
import type { OpportunityProposalView } from '../../services/introducer.service';

// ─── the list: contacts people are looking for ──────────────────────────────

const row = (id: string, email: string, memberId: string, confidence: number, extra: Partial<ProposalRow> = {}): ProposalRow => ({
  id, status: 'proposed', failure: null, confidence, score: 0, detection: {}, actors: [], interpretation: {}, context: {},
  card: { member: `wants ${id}`, contact: 'fits' }, draft: '', networkId: 'n', networkTitle: 'A network', opportunityId: null, invitedAt: null, shownAt: null,
  member: { userId: memberId, name: `Member ${memberId}`, avatar: null, intentId: `i-${id}`, intentText: '', intentFull: '' },
  contact: { id: `c-${email}`, name: email.split('@')[0]!, email, avatar: null, ghostUserId: null } as ProposalRow['contact'],
  createdAt: new Date('2026-12-01T00:00:00Z'),
  ...extra,
});
const view = (r: ProposalRow) => ({ id: r.id, contact: { id: r.contact.id, name: r.contact.name } }) as unknown as OpportunityProposalView;

test('contacts come most wanted first, each person once, and none with nobody left waiting', () => {
  const list = wantedContacts([
    row('a1', 'ann@example.com', 'm1', 0.9),
    row('b1', 'bo@example.com', 'm1', 0.5),
    row('b2', 'bo@example.com', 'm2', 0.5),
    row('b3', 'bo@example.com', 'm2', 0.4), // the same person again: only their best pair counts
    row('c1', 'cy@example.com', 'm3', 0.9, { status: 'opening' }), // nobody left to invite for
  ], view);
  expect(list.map((w) => w.contact.id)).toEqual(['c-bo@example.com', 'c-ann@example.com']);
  expect(list[0]!.pairs.map((p) => p.id)).toEqual(['b1', 'b2']);
  expect(list[0]!.contact.email).toBe('bo@example.com');
});

test('a contact keeps at most eight people and carries when it was invited', () => {
  const rows = Array.from({ length: 10 }, (_, n) => row(`p${n}`, 'dee@example.com', `m${n}`, 0.5, n === 3 ? { invitedAt: '2026-12-20T10:00:00Z' } : {}));
  const [dee] = wantedContacts(rows, view);
  expect(dee!.pairs).toHaveLength(8);
  expect(dee!.invitedAt).toBe('2026-12-20T10:00:00Z');
});

test('a contact invited within the last day must wait', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  expect(invitedRecently(null, now)).toBe(false);
  expect(invitedRecently('2026-12-25T00:00:00Z', now)).toBe(true);
  expect(invitedRecently('2026-12-24T11:59:00Z', now)).toBe(false);
});

// ─── not the same people every time ─────────────────────────────────────────

const NOW = Date.parse('2026-12-25T12:00:00Z');

test('what was shown on an earlier visit goes behind what was not, longest ago first', () => {
  const items = [
    { id: 'a', at: '2026-12-24T09:00:00Z' }, // shown yesterday
    { id: 'b', at: '2026-12-25T11:30:00Z' }, // shown this visit: stays
    { id: 'c', at: null },                   // never shown
    { id: 'd', at: '2026-12-22T09:00:00Z' }, // shown longest ago: first of the turned ones
  ];
  expect(rotate(items, (item) => item.at, NOW).map((item) => item.id)).toEqual(['b', 'c', 'd', 'a']);
  // Nothing shown yet: the order is untouched.
  expect(rotate([{ id: 'x', at: null }, { id: 'y', at: null }], (item) => item.at, NOW).map((item) => item.id)).toEqual(['x', 'y']);
});

test('contacts shown before give way to others, and ones already invited come last', () => {
  const rows = [
    row('a1', 'ann@example.com', 'm1', 0.9, { shownAt: '2026-12-24T09:00:00Z' }),
    row('b1', 'bo@example.com', 'm1', 0.8, { invitedAt: '2026-12-20T09:00:00Z' }),
    row('c1', 'cy@example.com', 'm1', 0.5),
    row('d1', 'dee@example.com', 'm1', 0.4, { shownAt: '2026-12-23T09:00:00Z' }),
    row('d2', 'dee@example.com', 'm2', 0.4, { shownAt: '2026-12-24T10:00:00Z' }), // a contact's latest showing counts
  ];
  expect(wantedContacts(rows, view, NOW).map((w) => w.contact.id)).toEqual(['c-cy@example.com', 'c-ann@example.com', 'c-dee@example.com', 'c-bo@example.com']);
  // Shown within the last hour is the same visit: the best still leads.
  const same = rows.map((r) => (r.shownAt ? { ...r, shownAt: '2026-12-25T11:45:00Z' } : r));
  expect(wantedContacts(same, view, NOW).map((w) => w.contact.id)).toEqual(['c-ann@example.com', 'c-dee@example.com', 'c-cy@example.com', 'c-bo@example.com']);
});

// ─── the email Index sends ──────────────────────────────────────────────────

const email = (over: Partial<Parameters<typeof contactInviteEmail>[0]> = {}) => contactInviteEmail({
  webAppUrl: 'https://index.example', introducerName: 'Sam Example', contactName: 'Jonas Meyer',
  people: [{ name: 'Ada Kaya', line: 'is raising a seed round.' }, { name: 'Tomas Ruiz', line: 'wants infra investors' }],
  ...over,
}, 'https://index.example/off');

test('the invite is from an Index agent, names the people chosen, and says how to stop', () => {
  const sent = email();
  expect(sent.subject).toBe('Sam Example invited you to Index');
  expect(sent.text).toContain('Hi Jonas,');
  expect(sent.text).toContain("I'm an agent on Index. Sam Example thinks you should be here: a few people on Index are looking for someone like you:");
  expect(sent.text).toContain('- Ada is raising a seed round\n- Tomas wants infra investors');
  expect(sent.text).toContain('Join Index with this email: https://index.example/login');
  expect(sent.text).toContain('Stop these emails: https://index.example/off');
  expect(sent.text).not.toContain('From Sam:');
  expect(sent.html).toContain('<li>Ada is raising a seed round</li>');
});

test('the sentence follows how many people are named', () => {
  expect(email({ people: [{ name: 'Ada Kaya', line: 'is raising' }] }).text).toContain('someone on Index is looking for someone like you:');
  const nobody = email({ people: [] });
  expect(nobody.text).toContain('people on Index are looking for someone like you.');
  expect(nobody.text).not.toContain('- ');
  expect(nobody.html).not.toContain('<ul>');
});

test("the introducer's rewritten opening and close go as written, escaped and capped, with the join link kept", () => {
  const sent = email({ opening: '  Hey Jonas,\n\nYou\'d like <b>these</b> two.  ', closing: 'Sign up, it takes a minute.' });
  expect(sent.text.startsWith("Hey Jonas,\n\nYou'd like <b>these</b> two.")).toBe(true);
  expect(sent.text).not.toContain("I'm an agent on Index.");
  expect(sent.text).toContain('Sign up, it takes a minute.\n\nJoin Index with this email: https://index.example/login');
  expect(sent.html).toContain('&lt;b&gt;these&lt;/b&gt;');
  expect(sent.html).not.toContain('<b>these</b>');
  expect(sent.html).toContain('<a href="https://index.example/login">Join Index with this email</a>');
  expect(email({ opening: 'x'.repeat(5000) }).text).toContain(`${'x'.repeat(1000)}\n`);
  expect(email({ opening: 'x'.repeat(5000) }).text).not.toContain('x'.repeat(1001));
});

test('names and lines from profiles cannot inject markup or break the layout', () => {
  const sent = email({ introducerName: '', contactName: null, people: [{ name: '<i>Eve</i> Ng', line: 'wants\n<script>x</script>' }] });
  expect(sent.subject).toBe('Someone you know invited you to Index');
  expect(sent.text).toContain('Hi,');
  expect(sent.html).not.toContain('<script>');
  expect(sent.html).not.toContain('<i>');
  expect(sent.text).toContain('- <i>Eve</i> wants <script>x</script>');
});

// ─── the record and the credit, on a real Postgres ──────────────────────────

const pg = new PGlite();
const run = async <T>(query: SQL) => {
  const built = new PgDialect().sqlToQuery(query);
  return (await pg.query<T>(built.sql, built.params)).rows;
};
beforeAll(async () => {
  await pg.exec(`
    create table users (id text primary key, name text not null, email text not null, email_verified boolean not null default false, deleted_at timestamptz);
    create table contacts (id text primary key, email text not null, name text);
    create table intents (id text primary key, user_id text not null);
    create table opportunity_proposals (id text primary key, introducer_user_id text not null, intent_id text not null, contact_id text not null,
      status text not null default 'proposed', metadata jsonb not null default '{}', updated_at timestamptz not null default now());
    create table opportunities (id text primary key, status text not null, actors jsonb not null, metadata jsonb,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now());
  `);
});
beforeEach(async () => {
  await pg.exec(`
    truncate users, contacts, intents, opportunity_proposals, opportunities;
    insert into users values ('sam','Sam Example','sam@example.com',true,null), ('ada','Ada Kaya','ada@example.com',true,null),
      ('tom','Tomas Ruiz','tom@example.com',true,null), ('zed','Zed Other','zed@example.com',true,null);
    insert into contacts values ('c-jon','jonas@example.com','Jonas Meyer'), ('c-kim','kim@example.com','Kim Lee');
    insert into intents values ('i-ada','ada'), ('i-tom','tom');
    insert into opportunity_proposals (id, introducer_user_id, intent_id, contact_id, status, metadata) values
      ('p-ada','sam','i-ada','c-jon','proposed','{"card":{}}'), ('p-tom','sam','i-tom','c-jon','proposed','{}'),
      ('p-done','sam','i-tom','c-jon','opened','{}'), ('p-kim','sam','i-ada','c-kim','proposed','{}'),
      ('p-zed','zed','i-ada','c-jon','proposed','{}');
  `);
});
afterAll(() => pg.close());

const invites = async () => Object.fromEntries((await pg.query<{ id: string; invite: { at: string; named: boolean } | null }>(
  "select id, metadata->'invite' as invite from opportunity_proposals order by id")).rows.map((r) => [r.id, r.invite]));
const opportunity = (id: string, a: string, b: string, more = '') => pg.exec(`
  insert into opportunities (id, status, actors, metadata, created_at) values
    ('${id}', 'negotiating', '[{"userId":"${a}"},{"userId":"${b}"}]', null, now() + interval '1 minute') ${more};`);
const introducer = async (id: string) => (await pg.query<{ introducer: Record<string, unknown> | null }>(
  "select metadata->'introducer' as introducer from opportunities where id = $1", [id])).rows[0]!.introducer;

test("recording an invite stamps only this introducer's waiting pairs for that contact, and who was named", async () => {
  const stamped = await run<{ id: string }>(recordInviteSql('sam', 'c-jon', ['p-ada']));
  expect(stamped.map((r) => r.id).sort()).toEqual(['p-ada', 'p-tom']);
  const all = await invites();
  expect(all['p-ada']!.named).toBe(true);
  expect(all['p-tom']!.named).toBe(false);
  expect(Number.isNaN(Date.parse(all['p-ada']!.at))).toBe(false);
  // Not the pair already opened, another contact's, or another introducer's.
  expect([all['p-done'], all['p-kim'], all['p-zed']]).toEqual([null, null, null]);
  // What the pair already carried is kept.
  expect((await pg.query<{ card: unknown }>("select metadata->'card' as card from opportunity_proposals where id = 'p-ada'")).rows[0]!.card).toEqual({});
});

test('an invite that names nobody is still recorded, and nothing matches a contact with no waiting pairs', async () => {
  expect(await run(recordInviteSql('sam', 'c-jon', []))).toHaveLength(2);
  const all = await invites();
  expect([all['p-ada']!.named, all['p-tom']!.named]).toEqual([false, false]);
  expect(await run(recordInviteSql('sam', 'c-nobody', ['p-ada']))).toHaveLength(0);
});

const shown = async () => Object.fromEntries((await pg.query<{ id: string; at: string | null }>(
  "select id, metadata->'shown'->>'at' as at from opportunity_proposals order by id")).rows.map((r) => [r.id, r.at]));

test("marking pairs shown stamps only the introducer's own, and keeps a stamp from the same visit", async () => {
  await pg.exec(`update opportunity_proposals set metadata = metadata || '{"shown":{"at":"2020-01-01T00:00:00Z"}}' where id = 'p-tom'`);
  expect((await run<{ id: string }>(markShownSql('sam', ['p-ada', 'p-tom', 'p-zed']))).map((r) => r.id).sort()).toEqual(['p-ada', 'p-tom']);
  const first = await shown();
  expect(first['p-zed']).toBeNull(); // another introducer's pair
  expect(first['p-kim']).toBeNull(); // not shown
  expect(first['p-tom']).not.toBe('2020-01-01T00:00:00Z'); // an old stamp is renewed
  expect(Math.abs(Date.parse(first['p-ada']!) - Date.now())).toBeLessThan(60_000);
  // Shown again within the hour: the time of the first showing stands.
  await pg.exec(`update opportunity_proposals set metadata = metadata || jsonb_build_object('shown', jsonb_build_object('at', to_char((now() - interval '20 minutes') at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where id = 'p-ada'`);
  const before = (await shown())['p-ada'];
  expect(await run(markShownSql('sam', ['p-ada']))).toHaveLength(0);
  expect((await shown())['p-ada']).toBe(before);
  // The invite stamp and the rest of the pair's data are untouched.
  await run(recordInviteSql('sam', 'c-jon', ['p-ada']));
  expect((await invites())['p-ada']!.named).toBe(true);
  expect((await shown())['p-ada']).toBe(before);
});

test('when the invited contact joins and meets someone who was looking for them, the introducer is credited', async () => {
  await run(recordInviteSql('sam', 'c-jon', ['p-ada']));
  await pg.exec("insert into users values ('jon','Jonas Meyer','Jonas@Example.com',true,null)");
  await opportunity('o-named', 'jon', 'ada');
  await opportunity('o-unnamed', 'tom', 'jon');
  await opportunity('o-stranger', 'jon', 'zed');
  expect((await run<{ id: string }>(creditInvitesSql())).map((r) => r.id).sort()).toEqual(['o-named', 'o-unnamed']);
  expect(await introducer('o-named')).toEqual({ userId: 'sam', notify: true, invited: true, context: 'I invited Jonas to Index so you two could meet.' });
  // Named in the invite or not, someone who was looking for them counts; a stranger does not.
  expect((await introducer('o-unnamed'))!.userId).toBe('sam');
  expect(await introducer('o-stranger')).toBeNull();
  // Running it again credits nothing twice.
  expect(await run(creditInvitesSql())).toHaveLength(0);
});

test('no credit without an invite, before the contact verifies, or for a match from before the invite', async () => {
  await pg.exec("insert into users values ('jon','Jonas Meyer','jonas@example.com',false,null)");
  await opportunity('o-early', 'jon', 'ada');
  expect(await run(creditInvitesSql())).toHaveLength(0); // never invited
  await pg.exec("update opportunities set created_at = now() - interval '2 days' where id = 'o-early'");
  await run(recordInviteSql('sam', 'c-jon', []));
  await opportunity('o-after', 'jon', 'tom');
  expect(await run(creditInvitesSql())).toHaveLength(0); // address not verified yet
  await pg.exec("update users set email_verified = true where id = 'jon'");
  expect((await run<{ id: string }>(creditInvitesSql())).map((r) => r.id)).toEqual(['o-after']);
  expect(await introducer('o-early')).toBeNull();
});

test('an opportunity someone already introduced, or one that is settled, is left alone', async () => {
  await run(recordInviteSql('sam', 'c-jon', []));
  await pg.exec("insert into users values ('jon','Jonas Meyer','jonas@example.com',true,null)");
  await opportunity('o-theirs', 'jon', 'ada');
  await pg.exec(`update opportunities set metadata = '{"introducer":{"userId":"zed"}}' where id = 'o-theirs'`);
  await opportunity('o-done', 'jon', 'tom');
  await pg.exec("update opportunities set status = 'accepted' where id = 'o-done'");
  expect(await run(creditInvitesSql())).toHaveLength(0);
  expect((await introducer('o-theirs'))!.userId).toBe('zed');
});
