#!/usr/bin/env node
/**
 * Create the Index network for an Agent Village collective, or tag an existing
 * network as one. Agent Village sign-in adds members to the network whose
 * metadata names their collective id; such a network takes only intents made
 * for it by name (see COLLECTIVE_ID_KEY).
 *
 * Usage:
 *   bun run agentvillage:network --collective col_8f3a2c --title "Chiba Tech" [--owner you@index.network]
 *   bun run agentvillage:network --collective col_8f3a2c --network <existing network id>
 *   bun run agentvillage:network --list
 *
 * Runs against .env.production unless NODE_ENV=development.
 */
import dotenv from 'dotenv';
import path from 'path';
import { parseArgs } from 'util';

const envFile = process.env.NODE_ENV === 'development' ? '.env.development' : '.env.production';
dotenv.config({ path: path.resolve(import.meta.dir, '../../../..', envFile) });

import { ChatDatabaseAdapter } from '../adapters/chat.database.adapter';
import { COLLECTIVE_ID_KEY, and, db, eq, isNull, networks, sql, users } from '../adapters/database.shared';
import { closeDb } from '../lib/drizzle/drizzle';

async function main() {
  const { values } = parseArgs({
    options: {
      collective: { type: 'string' },
      title: { type: 'string' },
      owner: { type: 'string' },
      network: { type: 'string' },
      list: { type: 'boolean' },
    },
  });

  if (values.list) {
    const rows = await db
      .select({ id: networks.id, title: networks.title, collective: sql<string>`${networks.metadata} ->> ${COLLECTIVE_ID_KEY}` })
      .from(networks)
      .where(and(isNull(networks.deletedAt), sql`${networks.metadata} ? ${COLLECTIVE_ID_KEY}`));
    for (const row of rows) console.log(`${row.collective}\t${row.id}\t${row.title}`);
    if (rows.length === 0) console.log('No collective networks yet.');
    return;
  }

  const collectiveId = values.collective?.trim();
  if (!collectiveId) throw new Error('--collective is required');

  const [taken] = await db
    .select({ id: networks.id, title: networks.title })
    .from(networks)
    .where(and(isNull(networks.deletedAt), sql`${networks.metadata} ->> ${COLLECTIVE_ID_KEY} = ${collectiveId}`))
    .limit(1);
  if (taken) throw new Error(`Collective ${collectiveId} already has network ${taken.id} (${taken.title})`);

  if (values.network) {
    const updated = await db
      .update(networks)
      .set({ metadata: sql`${networks.metadata} || ${JSON.stringify({ [COLLECTIVE_ID_KEY]: collectiveId })}::jsonb`, updatedAt: new Date() })
      .where(and(eq(networks.id, values.network), isNull(networks.deletedAt)))
      .returning({ id: networks.id, title: networks.title });
    if (updated.length === 0) throw new Error(`No network ${values.network}`);
    console.log(`Tagged ${updated[0].id} (${updated[0].title}) as collective ${collectiveId}.`);
    return;
  }

  const title = values.title?.trim();
  if (!title) throw new Error('--title is required when creating a network');
  const adapter = new ChatDatabaseAdapter();
  const network = await adapter.createNetwork({ title, joinPolicy: 'invite_only', metadata: { [COLLECTIVE_ID_KEY]: collectiveId } });
  console.log(`Created ${network.id} (${title}) for collective ${collectiveId}.`);

  if (values.owner) {
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, values.owner.trim().toLowerCase())).limit(1);
    if (!owner) throw new Error(`No user ${values.owner}; network created without an owner`);
    // Inserted directly, not via addMemberToNetwork, so the owner's other intents are not imported.
    await db.execute(sql`insert into network_members (network_id, user_id, permissions, auto_assign) values (${network.id}, ${owner.id}, ${'{owner}'}, true) on conflict do nothing`);
    console.log(`Owner: ${values.owner}.`);
  }
}

main()
  .then(async () => {
    await closeDb();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('[agentvillage-network]', err instanceof Error ? err.message : err);
    await closeDb();
    process.exit(1);
  });
