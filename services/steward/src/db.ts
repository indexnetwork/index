import { drizzle } from 'drizzle-orm/postgres-js';
import { pgSchema, text, timestamp } from 'drizzle-orm/pg-core';
import postgres from 'postgres';

import { env } from './env';

/** The steward's own schema; it never reads or writes Index's tables. */
export const stewardSchema = pgSchema('steward');

/** One row per network whose steward is on. */
export const stewardRegistrations = stewardSchema.table('steward_registrations', {
  networkId: text('network_id').primaryKey(),
  ownerUserId: text('owner_user_id').notNull(),
  agentId: text('agent_id').notNull(),
  /** The steward's API key, AES-GCM sealed with STEWARD_KEY_SECRET (see registrations.ts). */
  apiKeyEnc: text('api_key_enc').notNull(),
  conversationId: text('conversation_id').notNull(),
  /** Last event whose handler finished; intake replays `/events/log` after it on every connect. */
  lastEventId: text('last_event_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const sql = postgres(env.DATABASE_URL, { max: 5 });
export const db = drizzle(sql, { schema: { stewardRegistrations } });

/**
 * Create the schema and table when missing. Safe to run on every boot; there
 * is no migrations framework for this service.
 */
export async function bootstrapDb(): Promise<void> {
  await sql`CREATE SCHEMA IF NOT EXISTS steward`;
  await sql`
    CREATE TABLE IF NOT EXISTS steward.steward_registrations (
      network_id text PRIMARY KEY,
      owner_user_id text NOT NULL,
      agent_id text NOT NULL,
      api_key_enc text NOT NULL,
      conversation_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE steward.steward_registrations ADD COLUMN IF NOT EXISTS last_event_id text`;
  // Forgets that started but have not finished; retried until they do. user_id '*' is the whole network.
  await sql`
    CREATE TABLE IF NOT EXISTS steward.pending_forgets (
      network_id text NOT NULL,
      user_id text NOT NULL,
      reason text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (network_id, user_id)
    )
  `;
  // Deleted accounts: nothing is remembered about them again in that network.
  await sql`
    CREATE TABLE IF NOT EXISTS steward.forgotten_members (
      network_id text NOT NULL,
      user_id text NOT NULL,
      at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (network_id, user_id)
    )
  `;
  // The owner chat's open removal question, one per network: who, what, and the message that asked it.
  await sql`
    CREATE TABLE IF NOT EXISTS steward.pending_questions (
      network_id text PRIMARY KEY,
      member_id text NOT NULL,
      action text NOT NULL,
      asked_message_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  // When each applicant was last trial-matched: a recheck screens only counterparts linked since.
  await sql`
    CREATE TABLE IF NOT EXISTS steward.applicant_checks (
      network_id text NOT NULL,
      user_id text NOT NULL,
      checked_at timestamptz NOT NULL,
      PRIMARY KEY (network_id, user_id)
    )
  `;
}

/** Close the pool, on shutdown. */
export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}
