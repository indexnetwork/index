#!/usr/bin/env bun
/**
 * One-time repair for introductions agreed while the creation-time deadline
 * was the only clock (2026-12-25 onward). Negotiation time came out of the
 * people's window, so many introductions had hours instead of days to answer.
 *
 * Gives every waiting introduction (status `pending`) a deadline of at least
 * 72 hours after its agreement, the same rule new agreements now follow.
 * Only moves deadlines later; never reopens anything already expired.
 *
 *   plan     (default) list what would change and write the snapshot; changes nothing
 *   apply    apply the snapshot; needs --confirm
 *   restore  put back the snapshot's previous deadlines
 *
 * Usage: bun src/cli/intro-expiry-repair.ts [plan|apply|restore] [--snapshot path] [--confirm]
 */
import '../startup.env';
import '../bootstrap';

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { sql } from 'drizzle-orm';

import db, { closeDb } from '../lib/drizzle/drizzle';
import { INTRODUCTION_MIN_HOURS } from '../adapters/opportunity-expiration';

interface Row {
  id: string;
  agreedAt: string;
  oldExpiresAt: string | null;
  newExpiresAt: string;
}

interface Snapshot {
  takenAt: string;
  rows: Row[];
}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const iso = (value: unknown) => (value == null ? null : new Date(value as string).toISOString());

async function plan(path: string) {
  const result = await db.execute(sql`
    select o.id, a.at as agreed_at, o.expires_at as old_expires_at,
      greatest(o.expires_at, a.at + make_interval(hours => ${INTRODUCTION_MIN_HOURS})) as new_expires_at
    from opportunities o
    join (select opportunity_id, min(at) as at from opportunity_events where type = 'agreed' group by 1) a
      on a.opportunity_id = o.id
    where o.status = 'pending'
      and (o.expires_at is null or o.expires_at < a.at + make_interval(hours => ${INTRODUCTION_MIN_HOURS}))
    order by o.expires_at nulls first`);
  const rows: Row[] = (result as unknown as Record<string, unknown>[]).map((row) => ({
    id: row.id as string,
    agreedAt: iso(row.agreed_at)!,
    oldExpiresAt: iso(row.old_expires_at),
    newExpiresAt: iso(row.new_expires_at)!,
  }));
  const snapshot: Snapshot = { takenAt: new Date().toISOString(), rows };
  writeFileSync(path, JSON.stringify(snapshot, null, 2));
  const now = Date.now();
  const soon = rows.filter((row) => row.oldExpiresAt && new Date(row.oldExpiresAt).getTime() - now < 24 * 3_600_000).length;
  const gained = rows.map((row) => (new Date(row.newExpiresAt).getTime() - new Date(row.oldExpiresAt ?? row.newExpiresAt).getTime()) / 3_600_000).sort((a, b) => a - b);
  console.log(JSON.stringify({
    snapshot: path,
    introductions: rows.length,
    expiringWithin24hNow: soon,
    hoursGainedMedian: gained.length ? Math.round(gained[Math.floor(gained.length / 2)]) : 0,
    alreadyPastNewDeadline: rows.filter((row) => new Date(row.newExpiresAt).getTime() <= now).length,
  }));
}

function load(path: string): Snapshot {
  if (!existsSync(path)) throw new Error(`No snapshot at ${path}; run plan first`);
  return JSON.parse(readFileSync(path, 'utf8')) as Snapshot;
}

async function apply(path: string) {
  if (!process.argv.includes('--confirm')) throw new Error('apply needs --confirm');
  const { rows } = load(path);
  let changed = 0;
  await db.transaction(async (tx) => {
    for (const row of rows) {
      // Only still-waiting rows, and only ever later.
      const result = await tx.execute(sql`
        update opportunities set expires_at = ${row.newExpiresAt}::timestamptz, updated_at = now()
        where id = ${row.id} and status = 'pending'
          and (expires_at is null or expires_at < ${row.newExpiresAt}::timestamptz)
        returning id`);
      changed += (result as unknown as unknown[]).length;
    }
  });
  console.log(JSON.stringify({ planned: rows.length, changed }));
}

async function restore(path: string) {
  const { rows } = load(path);
  let restored = 0;
  await db.transaction(async (tx) => {
    for (const row of rows) {
      // Leave rows a later write moved again.
      const result = await tx.execute(sql`
        update opportunities set expires_at = ${row.oldExpiresAt}::timestamptz, updated_at = now()
        where id = ${row.id} and expires_at = ${row.newExpiresAt}::timestamptz
        returning id`);
      restored += (result as unknown as unknown[]).length;
    }
  });
  console.log(JSON.stringify({ inSnapshot: rows.length, restored }));
}

async function main() {
  const mode = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'plan';
  const path = arg('--snapshot') ?? '/tmp/intro-expiry-repair.json';
  if (mode === 'plan') await plan(path);
  else if (mode === 'apply') await apply(path);
  else if (mode === 'restore') await restore(path);
  else throw new Error(`Unknown mode ${mode}`);
  await closeDb();
  process.exit(0);
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await closeDb().catch(() => undefined);
  process.exit(1);
});
