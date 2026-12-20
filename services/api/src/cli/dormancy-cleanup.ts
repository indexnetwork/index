#!/usr/bin/env node
/**
 * One-time cleanup for dormancy: close the open negotiations that involve a
 * quiet member, so the active side's agent gets its slot back now instead of
 * waiting out the idle expiry. Run once, right after DORMANCY_ENABLED goes on.
 *
 * Only negotiations nobody has decided on are touched: an opportunity with a
 * yes, a no or a report from either side is left alone, and so is anything
 * already agreed (those expire on their own clock).
 *
 *   plan     (default) count and write the snapshot; changes nothing
 *   apply    close what the snapshot lists; needs --confirm and DORMANCY_ENABLED=true
 *   restore  reopen what apply closed, from the same snapshot
 *
 * Usage: bun src/cli/dormancy-cleanup.ts [plan|apply|restore] [--snapshot path] [--confirm]
 */
import dotenv from 'dotenv';
import path from 'path';
import { existsSync, readFileSync, writeFileSync } from 'fs';

const envFile = process.env.NODE_ENV === 'development' ? '.env.development' : '.env.production';
dotenv.config({ path: path.resolve(import.meta.dir, '../../../..', envFile) });

import { sql } from 'drizzle-orm';

import db, { closeDb } from '../lib/drizzle/drizzle';
import { activeCutoff, dormancyEnabled, dormantDays } from '../adapters/dormancy.database.adapter';
import { applyOpportunityEvent } from '../lib/opportunity/opportunity.command';

interface Picked {
  opportunityId: string;
  negotiationId: string;
  awaitingUserId: string | null;
}

interface Snapshot {
  takenAt: string;
  cutoff: string;
  dormantDays: number;
  quietMembers: number;
  picked: Picked[];
}

const HUMAN_EVENTS = sql`('agreed', 'committed', 'declined', 'report')`;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

async function plan(file: string): Promise<void> {
  const now = new Date();
  const cutoff = activeCutoff(now).toISOString();
  const quiet = sql`(
    select id from users
    where deleted_at is null and email_verified and (last_active_at is null or last_active_at <= ${cutoff}::timestamptz)
  )`;
  const [{ members }] = await db.execute(sql`select count(*)::int as members from ${quiet} q`) as unknown as [{ members: number }];
  const rows = await db.execute(sql`
    select o.id as "opportunityId", n.id as "negotiationId", n.awaiting_user_id as "awaitingUserId"
    from negotiations n
    join opportunities o on o.id = n.opportunity_id
    where o.status = 'negotiating' and n.settled_at is null
      and (n.initiator_user_id in ${quiet} or n.responder_user_id in ${quiet})
      and not exists (select 1 from opportunity_events e where e.opportunity_id = o.id and e.type in ${HUMAN_EVENTS})
  `) as unknown as Picked[];
  const snapshot: Snapshot = { takenAt: now.toISOString(), cutoff, dormantDays: dormantDays(), quietMembers: members, picked: rows };
  writeFileSync(file, JSON.stringify(snapshot, null, 1));
  console.log(JSON.stringify({ quietMembers: members, cutoff, negotiationsToClose: rows.length, snapshot: file }));
}

async function apply(file: string): Promise<void> {
  if (!process.argv.includes('--confirm')) throw new Error('apply needs --confirm');
  if (!dormancyEnabled()) throw new Error('apply needs DORMANCY_ENABLED=true, or the closed pairs would be matched again');
  const { picked, cutoff } = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  let closed = 0;
  const refused: Record<string, number> = {};
  for (const row of picked) {
    const why = await db.transaction(async (tx) => {
      const [current] = await tx.execute(sql`select status from opportunities where id = ${row.opportunityId} for update`) as unknown as { status: string }[];
      if (current?.status !== 'negotiating') return `now ${current?.status ?? 'missing'}`;
      const [still] = await tx.execute(sql`
        select 1 as quiet from negotiations n join users u on u.id in (n.initiator_user_id, n.responder_user_id)
        where n.id = ${row.negotiationId} and n.settled_at is null and u.email_verified
          and (u.last_active_at is null or u.last_active_at <= ${cutoff}::timestamptz)
        limit 1
      `) as unknown as { quiet: number }[];
      if (!still) return 'member came back or settled';
      const decided = await tx.execute(sql`select 1 from opportunity_events where opportunity_id = ${row.opportunityId} and type in ${HUMAN_EVENTS} limit 1`);
      if ((decided as unknown[]).length) return 'decided since plan';
      const applied = await applyOpportunityEvent(tx as never, row.opportunityId, { type: 'expired', actorUserId: null });
      if (!applied.ok) return 'error' in applied ? applied.error : 'refused';
      await tx.execute(sql`
        update negotiations set outcome = 'closed', settled_at = now(), awaiting_user_id = null, updated_at = now()
        where id = ${row.negotiationId} and settled_at is null
      `);
      return null;
    });
    if (why) refused[why] = (refused[why] ?? 0) + 1;
    else closed++;
    if ((closed + Object.values(refused).reduce((a, b) => a + b, 0)) % 500 === 0) console.log(`…${closed} closed`);
  }
  console.log(JSON.stringify({ closed, refused }));
}

async function restore(file: string): Promise<void> {
  const { picked, takenAt } = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  let restored = 0;
  for (const row of picked) {
    await db.transaction(async (tx) => {
      const removed = await tx.execute(sql`
        delete from opportunity_events where opportunity_id = ${row.opportunityId} and type = 'expired' and at > ${takenAt}::timestamptz returning id
      `);
      if (!(removed as unknown[]).length) return;
      await tx.execute(sql`update opportunities set status = 'negotiating', updated_at = now() where id = ${row.opportunityId} and status = 'expired'`);
      await tx.execute(sql`
        update negotiations set outcome = null, settled_at = null, awaiting_user_id = ${row.awaitingUserId}, updated_at = now()
        where id = ${row.negotiationId}
      `);
      restored++;
    });
  }
  console.log(JSON.stringify({ restored }));
}

async function main() {
  const mode = ['plan', 'apply', 'restore'].find((m) => process.argv.includes(m)) ?? 'plan';
  const file = arg('--snapshot') ?? `dormancy-cleanup-${new Date().toISOString().slice(0, 10)}.json`;
  if (mode !== 'plan' && !existsSync(file)) throw new Error(`No snapshot at ${file}; run plan first`);
  if (mode === 'plan') await plan(file);
  else if (mode === 'apply') await apply(file);
  else await restore(file);
  await closeDb();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('[dormancy-cleanup]', err instanceof Error ? err.message : err);
  await closeDb().catch(() => undefined);
  process.exit(1);
});
