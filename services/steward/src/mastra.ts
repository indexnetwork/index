import { Mastra } from '@mastra/core/mastra';
import { PostgresStore } from '@mastra/pg';

import { env } from './env';

/**
 * Mastra's storage (threads, messages, workflow runs) lives in the steward's
 * own `steward` schema, next to `steward_registrations`. The tables are
 * created by the store on first use.
 */
export const storage = new PostgresStore({
  id: 'steward',
  connectionString: env.DATABASE_URL,
  schemaName: 'steward',
});

/** The steward's Mastra instance. Tasks 7–10 register workflows, memory and the chat agent here. */
export const mastra = new Mastra({
  storage,
});

/**
 * Forget everything the steward holds about a network. Task 9 fills this in
 * with the network's memory; today there is nothing to forget.
 */
export async function forgetNetwork(_networkId: string): Promise<void> {}
