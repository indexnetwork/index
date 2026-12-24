#!/usr/bin/env bun
/**
 * One-time repair for members whose matching went still: active, verified,
 * hosted by Index, nothing agreed waiting on them, and no negotiation started
 * in the last week, yet with negotiations still open. Those open ones are
 * almost all paused between rounds (the last round ended on a decline or a
 * full round). A paused negotiation never idles out, and while it stands the
 * intent never looks empty, so no wake searches for it again.
 *
 *   plan     (default) pick the members and the dead negotiations, write the snapshot; changes nothing
 *   close    expire the snapshot's dead negotiations; needs --confirm
 *   reach    search again for the snapshot's members, at most --per-intent new people per intent
 *            (default 5); needs --confirm. --from N skips the first N members, --limit N takes only N.
 *   restore  reopen what close expired, from the same snapshot
 *
 * Reach only creates the openings. The hosted agent's refill sweep starts
 * them as proposal slots free, so nobody gets more than the usual standing
 * proposals and the budget's pacing still governs every accept. Nobody already
 * met is met again: anyone who ever shared an opportunity with the member is left out.
 *
 * Usage: bun src/cli/stuck-members.ts [plan|close|reach|restore] [--snapshot path] [--confirm] [--from N] [--limit N] [--per-intent N]
 */
import '../startup.env';
import '../bootstrap';

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { sql } from 'drizzle-orm';

import { createDecide, readConversation, screens, type Intent } from '@indexnetwork/agent';

import db, { closeDb } from '../lib/drizzle/drizzle';
import { applyOpportunityEvent } from '../lib/opportunity/opportunity.command';
import { HostedIndex } from '../lib/agent/hosted.index';

/** A paused negotiation untouched this long is dead: nobody resumed it. */
const DEAD_DAYS = 14;
/** No negotiation started in this long means matching has gone still. */
const STILL_DAYS = 7;
/** How many people one discovery query asks for. */
const QUERY_LIMIT = 30;

interface Dead {
  opportunityId: string;
  negotiationId: string;
}

interface Snapshot {
  takenAt: string;
  members: string[];
  dead: Dead[];
}

const HUMAN_EVENTS = sql`('agreed', 'committed', 'report')`;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

/** Members whose matching went still, as described above. */
const STUCK = sql`(
  select u.id from users u
  where u.deleted_at is null and u.email_verified and u.last_active_at >= now() - interval '30 days'
    and exists (select 1 from intents i where i.user_id = u.id and i.archived_at is null and (i.status is null or i.status = 'active') and not i.is_private)
    and not exists (select 1 from agents g where g.owner_id = u.id and g.type = 'external' and g.handle_negotiations and g.deleted_at is null)
    and not exists (select 1 from opportunities o where o.status = 'pending' and o.actors @> jsonb_build_array(jsonb_build_object('userId', u.id)))
    and not exists (select 1 from negotiations n where (n.initiator_user_id = u.id or n.responder_user_id = u.id) and n.created_at >= now() - ${`${STILL_DAYS} days`}::interval)
    and exists (select 1 from negotiations n join opportunities o on o.id = n.opportunity_id
                where (n.initiator_user_id = u.id or n.responder_user_id = u.id) and n.settled_at is null and o.status = 'negotiating')
)`;

/** Open negotiations nobody holds the turn on, untouched for {@link DEAD_DAYS}, with no human decision on them. */
function deadOf(members: typeof STUCK) {
  return sql`
    select o.id as "opportunityId", n.id as "negotiationId"
    from negotiations n join opportunities o on o.id = n.opportunity_id
    where o.status = 'negotiating' and n.settled_at is null and n.awaiting_user_id is null
      and (n.initiator_user_id in ${members} or n.responder_user_id in ${members})
      and greatest(n.created_at, n.updated_at, coalesce((select max(t.created_at) from negotiation_turns t where t.negotiation_id = n.id), n.created_at))
          < now() - ${`${DEAD_DAYS} days`}::interval
      and not exists (select 1 from opportunity_events e where e.opportunity_id = o.id and e.type in ${HUMAN_EVENTS})`;
}

async function plan(file: string): Promise<void> {
  const members = (await db.execute(sql`select id from ${STUCK} s`) as unknown as { id: string }[]).map((row) => row.id);
  const dead = await db.execute(deadOf(STUCK)) as unknown as Dead[];
  const live = await db.execute(sql`
    select count(*)::int as n from negotiations n join opportunities o on o.id = n.opportunity_id
    where o.status = 'negotiating' and n.settled_at is null and (n.initiator_user_id in ${STUCK} or n.responder_user_id in ${STUCK})`) as unknown as { n: number }[];
  const snapshot: Snapshot = { takenAt: new Date().toISOString(), members, dead };
  writeFileSync(file, JSON.stringify(snapshot, null, 1));
  console.log(JSON.stringify({ members: members.length, openNegotiations: live[0]?.n ?? 0, deadToClose: dead.length, snapshot: file }));
}

async function close(file: string): Promise<void> {
  if (!process.argv.includes('--confirm')) throw new Error('close needs --confirm');
  const { dead } = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  let closed = 0;
  const refused: Record<string, number> = {};
  for (const row of dead) {
    const why = await db.transaction(async (tx) => {
      const [current] = await tx.execute(sql`select status from opportunities where id = ${row.opportunityId} for update`) as unknown as { status: string }[];
      if (current?.status !== 'negotiating') return `now ${current?.status ?? 'missing'}`;
      const [still] = await tx.execute(sql`
        select 1 as paused from negotiations where id = ${row.negotiationId} and settled_at is null and awaiting_user_id is null`) as unknown as { paused: number }[];
      if (!still) return 'resumed or settled since plan';
      const decided = await tx.execute(sql`select 1 from opportunity_events where opportunity_id = ${row.opportunityId} and type in ${HUMAN_EVENTS} limit 1`);
      if ((decided as unknown[]).length) return 'decided since plan';
      const applied = await applyOpportunityEvent(tx as never, row.opportunityId, { type: 'expired', actorUserId: null });
      if (!applied.ok) return 'error' in applied ? String(applied.error) : 'refused';
      await tx.execute(sql`
        update negotiations set outcome = 'closed', settled_at = now(), updated_at = now()
        where id = ${row.negotiationId} and settled_at is null`);
      return null;
    });
    if (why) refused[why] = (refused[why] ?? 0) + 1;
    else closed++;
    if (closed && closed % 500 === 0) console.log(`…${closed} closed`);
  }
  console.log(JSON.stringify({ closed, refused }));
}

async function restore(file: string): Promise<void> {
  const { dead, takenAt } = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  let restored = 0;
  for (const row of dead) {
    await db.transaction(async (tx) => {
      const removed = await tx.execute(sql`
        delete from opportunity_events where opportunity_id = ${row.opportunityId} and type = 'expired' and at > ${takenAt}::timestamptz returning id`);
      if (!(removed as unknown[]).length) return;
      await tx.execute(sql`update opportunities set status = 'negotiating', updated_at = now() where id = ${row.opportunityId} and status = 'expired'`);
      await tx.execute(sql`update negotiations set outcome = null, settled_at = null, updated_at = now() where id = ${row.negotiationId}`);
      restored++;
    });
  }
  console.log(JSON.stringify({ restored }));
}

/** @returns The queries of the intent's newest discovery, or the statement when it has none. */
function queriesOf(conversation: ReturnType<typeof readConversation>, statement: string): string[] {
  for (const entry of [...conversation].reverse()) {
    if (entry.kind !== 'progress') continue;
    try {
      const { queries } = JSON.parse(entry.text) as { queries?: unknown };
      if (Array.isArray(queries) && queries.length) return queries.filter((query): query is string => typeof query === 'string');
    } catch {
      // A plain progress line.
    }
  }
  return [statement];
}

async function reachAgain(file: string): Promise<void> {
  if (!process.argv.includes('--confirm')) throw new Error('reach needs --confirm');
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('reach needs OPENROUTER_API_KEY (run it in the hosted-agents service environment)');
  const decide = createDecide({ apiKey, headers: { 'HTTP-Referer': 'https://index.network/hosted-agent', 'X-Title': 'Index Hosted Agent' } });
  const perIntent = Number(arg('--per-intent') ?? 5);
  const limit = Number(arg('--limit') ?? Infinity);
  const from = Number(arg('--from') ?? 0);
  const { members } = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  const totals = { members: 0, intents: 0, found: 0, opened: 0, failed: 0 };

  for (const userId of members.slice(from, from + limit)) {
    totals.members++;
    const intents = await db.execute(sql`
      select id, payload from intents
      where user_id = ${userId} and archived_at is null and (status is null or status = 'active') and not is_private
      order by updated_at desc`) as unknown as { id: string; payload: string }[];
    const index = new HostedIndex(userId);
    // Anyone this member was ever matched with, on any intent and in any state, is never matched again.
    const met = new Set((await db.execute(sql`
      select distinct a->>'userId' as id from opportunities o, jsonb_array_elements(o.actors) a
      where o.actors @> jsonb_build_array(jsonb_build_object('userId', ${userId}::text)) and a->>'userId' is not null`) as unknown as { id: string }[]).map((row) => row.id));
    let opened = 0;
    for (const row of intents) {
      const intent: Intent = { id: row.id, statement: row.payload };
      try {
        const inbox = await index.principalInbox(intent.id);
        const conversation = readConversation(inbox.messages);
        const queries = queriesOf(conversation, intent.statement);
        const results = await Promise.all(queries.map((query) => index.discover(intent.id, query, QUERY_LIMIT)));
        const best = new Map<string, (typeof results)[number][number]>();
        for (const candidate of results.flat()) {
          const seen = best.get(candidate.userId);
          if (!seen || candidate.score > seen.score) best.set(candidate.userId, candidate);
        }
        const started = new Set((await index.listIntentNegotiations(intent.id)).map((negotiation) => negotiation.counterparty.intentId));
        const ranked = [...best.values()].filter((candidate) => !started.has(candidate.intentId) && !met.has(candidate.userId)).sort((a, b) => b.score - a.score);
        totals.found += ranked.length;
        const user = await index.me();
        const picks = [];
        for (const candidate of ranked) {
          if (picks.length >= perIntent) break;
          if (await screens({ user, intent, principalConversation: conversation, decide }, candidate) !== 'reach') continue;
          picks.push({ intentId: candidate.intentId, networkId: candidate.networkId });
        }
        if (picks.length) opened += (await index.createOpportunities(intent.id, picks)).length;
        for (const pick of picks) met.add(ranked.find((candidate) => candidate.intentId === pick.intentId)!.userId);
        totals.intents++;
      } catch (error) {
        totals.failed++;
        console.error(`intent ${intent.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    totals.opened += opened;
    console.log(JSON.stringify({ member: totals.members, intents: intents.length, opened }));
  }
  console.log(JSON.stringify(totals));
}

async function main() {
  const mode = ['plan', 'close', 'reach', 'restore'].find((m) => process.argv.includes(m)) ?? 'plan';
  const file = arg('--snapshot') ?? `stuck-members-${new Date().toISOString().slice(0, 10)}.json`;
  if (mode !== 'plan' && !existsSync(file)) throw new Error(`No snapshot at ${file}; run plan first`);
  if (mode === 'plan') await plan(file);
  else if (mode === 'close') await close(file);
  else if (mode === 'reach') await reachAgain(file);
  else await restore(file);
  await closeDb();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('[stuck-members]', err instanceof Error ? err.message : err);
  await closeDb().catch(() => undefined);
  process.exit(1);
});
