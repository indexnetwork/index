/**
 * The API's background passes: timed sweeps, and the introducer's event-driven steps. They run as durable sweeps in the API's own pi
 * schema (see `lib/api-durable.ts`), in whichever replica owns it.
 */
import { OpportunityDatabaseAdapter } from '../adapters/opportunity.database.adapter';
import type { Step } from '../lib/agent/durable/steps';
import type { Sweep } from '../lib/agent/durable/sweeps';
import { pruneModelCalls } from '../lib/llm-calls';
import { log } from '../lib/log';
import { introducerService } from '../services/introducer.service';

const logger = log.job.from('ApiSweeps');

/**
 * Each sweep, and why it runs as often as it does. The introducer has no
 * sweep: its steps wake on the events that make work for them (see
 * `introducerSteps` below).
 *
 * - expire: check fixed opportunity deadlines every 15 minutes. Status changes
 *   can lag the displayed deadline until the next sweep.
 * - prune-llm-calls: model call rows are kept 90 days; a day either way is nothing.
 */
export const apiSweeps: Record<string, Sweep> = {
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

const MINUTE = 60_000;

/**
 * The introducer's steps. Each sleeps until `kickIntroducer` wakes it (see
 * `lib/introducer-kicks.ts`) and runs once when the API's store opens. A
 * step only sets a timer while work is left that time frees:
 *
 * - match: woken when an intent is written. Retries in 10 minutes when a
 *   scoring failed.
 * - research: woken when checking pairs are made. Retries in 30 minutes
 *   while pairs are left checking, since a contact tried lately waits that long.
 * - emails: woken when an opportunity moves. Retries in 30 minutes when a
 *   send failed or an invitation waits out its one-a-day cap.
 */
export const introducerSteps: Record<string, Step> = {
  match: {
    run: async ({ state, save }) => {
      const since = typeof state.cursor === 'string' ? new Date(state.cursor) : undefined;
      const pass = await introducerService.matchStep(since);
      save({ cursor: pass.cursor.toISOString() });
      return pass.more ? { again: true } : pass.failed ? { retryInMs: 10 * MINUTE } : {};
    },
  },
  research: {
    run: async () => {
      const pass = await introducerService.researchPass();
      return pass.more ? { again: true } : pass.waiting ? { retryInMs: 30 * MINUTE } : {};
    },
  },
  emails: {
    run: async () => {
      const pass = await introducerService.emailsStep();
      return pass.more ? { again: true } : pass.waiting ? { retryInMs: 30 * MINUTE } : {};
    },
  },
};
