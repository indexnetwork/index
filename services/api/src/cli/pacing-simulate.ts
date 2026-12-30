#!/usr/bin/env bun
/**
 * Pacing simulation, for a test deployment on a copy of prod data ONLY.
 *
 * Each `day` step pretends a day passed:
 * 1. Every clock the pacing reads moves back 24 hours: charges, opportunity
 *    events, the people's 72h windows, sign-up dates, the agent's own log.
 * 2. Introductions whose window ran out expire, through the real sweep.
 * 3. Simulated people answer what is in front of them, each at their own
 *    historical rate, through the same service call the app makes.
 * 4. Every owner's personal agent is woken to look at what waits.
 *
 * The agents then react in real time; the next step's snapshot reads what they did.
 *
 * Usage (inside the deployment): bun src/cli/pacing-simulate.ts rates|day|snapshot
 * Refuses to run unless PACING_SIMULATION=true.
 */
import '../bootstrap';

import { randomUUID } from 'crypto';

import { db, sql } from '../adapters/database.shared';
import { closeDb } from '../lib/drizzle/drizzle';
import { publishUserEvent } from '../lib/user-events';
import { opportunityService } from '../services/opportunity.service';

/** History the answer rates are read from: before the copy started changing anything. */
const RATES_FROM = '2026-11-30T00:00:00Z';
const RATES_UNTIL = '2026-12-30T01:40:00Z';
/** A person needs this many introductions shown before their own rate is trusted over everyone's. */
const MIN_SHOWN = 3;

type Rows<T> = T[];
const rows = async <T>(query: ReturnType<typeof sql>): Promise<Rows<T>> => (await db.execute(query)) as unknown as T[];

async function setup(): Promise<void> {
  await db.execute(sql`create table if not exists pacing_sim_rates (user_id text primary key, daily double precision not null, yes double precision not null, shown int not null)`);
  await db.execute(sql`create table if not exists pacing_sim_days (day int primary key, at timestamptz not null default now(), metrics jsonb not null)`);
}

/** Each person's chance to answer an introduction on a given day, and to say yes when they do. */
async function rates(): Promise<void> {
  await setup();
  const people = await rows<{ uid: string; shown: number; yes: number; pass: number; verified: boolean }>(sql`
    with shown as (
      select o.id, a->>'userId' as uid,
        exists(select 1 from opportunity_events c where c.opportunity_id = o.id and c.type = 'committed' and c.actor_user_id = a->>'userId') as mine,
        exists(select 1 from opportunity_events c where c.opportunity_id = o.id and c.type = 'committed' and c.actor_user_id <> a->>'userId') as theirs,
        exists(select 1 from opportunity_events d where d.opportunity_id = o.id and d.type = 'declined' and d.at < ${RATES_UNTIL}::timestamptz) as declined
      from opportunities o cross join jsonb_array_elements(o.actors) a
      where a->>'role' = 'party'
        and exists(select 1 from opportunity_events g where g.opportunity_id = o.id and g.type = 'agreed' and g.at >= ${RATES_FROM}::timestamptz and g.at < ${RATES_UNTIL}::timestamptz)
    )
    select s.uid, count(*)::int as shown,
      count(*) filter (where mine)::int as yes,
      -- A decline names no one: it is this person's pass when the other side said yes, half of one when neither did.
      (count(*) filter (where declined and not mine and theirs) + 0.5 * count(*) filter (where declined and not mine and not theirs))::float as pass,
      coalesce(u.email_verified, false) as verified
    from shown s left join users u on u.id = s.uid group by s.uid, u.email_verified`);
  const verified = people.filter((p) => p.verified);
  const total = verified.reduce((acc, p) => ({ shown: acc.shown + p.shown, yes: acc.yes + p.yes, pass: acc.pass + p.pass }), { shown: 0, yes: 0, pass: 0 });
  const everyone = { answer: (total.yes + total.pass) / Math.max(1, total.shown), yes: total.yes / Math.max(1, total.yes + total.pass) };
  // The window is 72h: a chance `a` to answer within it is a chance `1-(1-a)^(1/3)` on each day.
  const daily = (answer: number) => 1 - Math.pow(1 - Math.min(0.95, answer), 1 / 3);
  await db.execute(sql`delete from pacing_sim_rates`);
  for (const p of people) {
    const own = p.shown >= MIN_SHOWN;
    const answer = !p.verified ? 0 : own ? (p.yes + p.pass) / p.shown : everyone.answer;
    const yes = own && p.yes + p.pass > 0 ? p.yes / (p.yes + p.pass) : everyone.yes;
    await db.execute(sql`insert into pacing_sim_rates values (${p.uid}, ${daily(answer)}, ${yes}, ${p.shown})`);
  }
  console.log(JSON.stringify({ people: people.length, verified: verified.length, everyone }));
}

/** The counters a day's change is read from. All-time totals, since every clock moves. */
async function snapshot(): Promise<Record<string, unknown>> {
  const [counts] = await rows<Record<string, number>>(sql`
    select
      (select count(*) from opportunity_events where type = 'agreed')::int as agreed,
      (select count(*) from opportunity_events where type = 'committed')::int as yes_taps,
      (select count(*) from opportunity_events x where type = 'declined' and exists(select 1 from opportunity_events a where a.opportunity_id = x.opportunity_id and a.type = 'agreed'))::int as passes,
      (select count(*) from opportunity_events x where type = 'expired' and exists(select 1 from opportunity_events a where a.opportunity_id = x.opportunity_id and a.type = 'agreed'))::int as expired_unanswered,
      (select count(*) from opportunities where status = 'pending')::int as pending,
      (select count(*) from opportunities where status = 'accepted')::int as accepted,
      (select count(*) from opportunities where status = 'negotiating')::int as negotiating,
      (select coalesce(sum(amount_cents), 0) from agent_spend)::int as spend_cents,
      (select count(*) from personal_agent_decisions where choice = 'now' and submitted)::int as agent_now,
      (select count(*) from personal_agent_decisions where choice = 'wait' and decided_by = 'agent')::int as agent_wait,
      (select count(*) from personal_agent_decisions where choice = 'wait' and decided_by = 'code')::int as code_wait,
      (select count(distinct user_id) from personal_agent_decisions)::int as people_paced`);
  const [waiting] = await rows<{ owners: number; turns: number }>(sql`
    with latest as (
      select distinct on (r.document_id) r.content from pi_durable.document_revisions r
      join pi_durable.documents d on d.id = r.document_id where d.kind = '"index.hosted.waiting"'
      order by r.document_id, r.seq desc)
    select count(*) filter (where n > 0)::int as owners, coalesce(sum(n), 0)::int as turns
    from (select (select count(*) from jsonb_object_keys(coalesce(content::jsonb->'turns', '{}'::jsonb))) as n from latest) x`);
  const paces = await rows<{ pace: string | null }>(sql`
    select distinct on (user_id) seen->>'suggestedPacePerDay' as pace from personal_agent_decisions where seen is not null order by user_id, created_at desc`);
  const spread: Record<string, number> = {};
  for (const { pace } of paces) spread[pace ?? 'new'] = (spread[pace ?? 'new'] ?? 0) + 1;
  return { ...counts, waitingOwners: waiting.owners, waitingTurns: waiting.turns, paceSpread: spread };
}

async function day(): Promise<void> {
  await setup();
  const [{ n }] = await rows<{ n: number }>(sql`select coalesce(max(day), 0)::int as n from pacing_sim_days`);
  const before = await snapshot();

  // 1. A day passes for everything pacing reads.
  await db.transaction(async (tx) => {
    await tx.execute(sql`update agent_spend set created_at = created_at - interval '24 hours'`);
    await tx.execute(sql`update opportunity_events set at = at - interval '24 hours'`);
    await tx.execute(sql`update opportunities set expires_at = expires_at - interval '24 hours' where status = 'pending' and expires_at is not null`);
    await tx.execute(sql`update users set created_at = created_at - interval '24 hours'`);
    await tx.execute(sql`update personal_agent_decisions set created_at = created_at - interval '24 hours'`);
    await tx.execute(sql`update personal_agent_memory set created_at = created_at - interval '24 hours'`);
  });

  // 2. Windows that ran out expire, through the real sweep (which tells both people's agents).
  const { OpportunityDatabaseAdapter } = await import('../adapters/opportunity.database.adapter');
  let expired = 0;
  for (let batch = await new OpportunityDatabaseAdapter().expireStaleOpportunities(); batch > 0; batch = await new OpportunityDatabaseAdapter().expireStaleOpportunities()) expired += batch;

  // 3. People answer what is in front of them, at their own rate.
  const open = await rows<{ id: string; uid: string; daily: number | null; yes: number | null }>(sql`
    select o.id, a->>'userId' as uid, r.daily, r.yes
    from opportunities o cross join jsonb_array_elements(o.actors) a
    left join pacing_sim_rates r on r.user_id = a->>'userId'
    join users u on u.id = a->>'userId'
    -- Nobody has claimed a ghost's seat, so nobody answers for it.
    where o.status = 'pending' and a->>'role' = 'party' and u.email_verified
      and not exists(select 1 from opportunity_events c where c.opportunity_id = o.id and c.type = 'committed' and c.actor_user_id = a->>'userId')
    order by random()`);
  const [fallback] = await rows<{ daily: number; yes: number }>(sql`select coalesce(avg(daily), 0.05)::float as daily, coalesce(avg(yes), 0.6)::float as yes from pacing_sim_rates where shown >= ${MIN_SHOWN} and daily > 0`);
  let yes = 0, pass = 0, refused = 0;
  for (const item of open) {
    if (Math.random() >= (item.daily ?? fallback.daily)) continue;
    const answer = Math.random() < (item.yes ?? fallback.yes) ? 'accepted' : 'rejected';
    const result = await opportunityService.updateOpportunityStatus(item.id, answer, item.uid);
    if ('error' in result) refused++;
    else if (answer === 'accepted') yes++;
    else pass++;
  }

  // 4. A new day: every owner with accepts waiting has their personal agent look again.
  const owners = await rows<{ uid: string }>(sql`
    with latest as (
      select distinct on (r.document_id) d.key_value, r.content from pi_durable.document_revisions r
      join pi_durable.documents d on d.id = r.document_id where d.kind = '"index.hosted.waiting"'
      order by r.document_id, r.seq desc)
    select trim(both '"' from key_value) as uid from latest where content::jsonb->'turns' <> '{}'::jsonb`);
  for (const { uid } of owners) await publishUserEvent(uid, { type: 'pace.wake', id: randomUUID(), title: '', body: '' });

  const metrics = { before, step: { expired, yes, pass, refused, candidates: open.length, woken: owners.length } };
  await db.execute(sql`insert into pacing_sim_days (day, metrics) values (${n + 1}, ${JSON.stringify(metrics)}::jsonb)`);
  console.log(JSON.stringify({ day: n + 1, ...metrics }));
}

async function main(): Promise<void> {
  if (process.env.PACING_SIMULATION !== 'true') throw new Error('PACING_SIMULATION is not true here: this rewrites timestamps and must only run on a test copy.');
  const command = process.argv[2];
  if (command === 'rates') await rates();
  else if (command === 'day') await day();
  else if (command === 'snapshot') console.log(JSON.stringify(await snapshot()));
  else throw new Error('Usage: pacing-simulate.ts rates|day|snapshot');
  await closeDb();
  process.exit(0);
}

main().catch(async (error: unknown) => {
  console.error(error);
  process.exit(1);
});
