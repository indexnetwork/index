/**
 * The API's timed passes. They run as durable sweeps in the API's own pi
 * schema (see `lib/api-durable.ts`), in whichever replica owns it.
 */
import { OpportunityDatabaseAdapter } from '../adapters/opportunity.database.adapter';
import type { Sweep } from '../lib/agent/durable/sweeps';
import { pruneModelCalls } from '../lib/llm-calls';
import { log } from '../lib/log';
import { introducerService } from '../services/introducer.service';

const logger = log.job.from('ApiSweeps');

/**
 * Each sweep, and why it runs as often as it does.
 *
 * - introducer: polls for new public intents and the steps after them
 *   (outreach once both agents agreed, a contact who joined). Nothing pushes
 *   those to it, so this is how long such a step can wait.
 * - expire: the deadlines are days (96 hours idle, 3 days pending), so a
 *   quarter of an hour late is nothing anyone sees.
 * - prune-llm-calls: model call rows are kept 90 days; a day either way is nothing.
 */
export const apiSweeps: Record<string, Sweep> = {
  introducer: {
    everyMs: 2 * 60_000,
    run: async ({ state, save }) => {
      const since = typeof state.cursor === 'string' ? new Date(state.cursor) : undefined;
      const cursor = await introducerService.sweep(since);
      save({ cursor: cursor.toISOString() });
    },
  },
  expire: {
    everyMs: 15 * 60_000,
    run: async () => {
      const count = await new OpportunityDatabaseAdapter().expireStaleOpportunities();
      if (count > 0) logger.info('Expired opportunities', { count });
    },
  },
  'prune-llm-calls': {
    everyMs: 24 * 3600_000,
    run: async () => {
      const count = await pruneModelCalls();
      if (count > 0) logger.info('Pruned model calls', { count });
    },
  },
};
