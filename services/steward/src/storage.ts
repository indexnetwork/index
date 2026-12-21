import { PostgresStore } from '@mastra/pg';

import { env } from './env';

/**
 * Mastra's storage (threads, messages, resources, workflow runs) lives in the
 * steward's own `steward` schema, next to `steward_registrations`. The tables
 * are created by the store on first use.
 */
export const storage = new PostgresStore({
  id: 'steward',
  connectionString: env.DATABASE_URL,
  schemaName: 'steward',
});
