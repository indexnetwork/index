/**
 * The API's timed passes, as durable sweeps in their own pi schema.
 *
 * Every API replica opens the schema, and the one that gets it runs the
 * sweeps while the others stand by: when it stops (a deploy, a crash) the
 * next one takes over and runs what fell due meanwhile. The hosted agents
 * keep their own schema, so neither process waits on the other.
 */
import { createRegistry, defineExtension } from '@earendil-works/pi-durable';
import * as Sentry from '@sentry/bun';

import { OpportunityDatabaseAdapter } from '../adapters/opportunity.database.adapter';
import { DurableStore } from '../lib/agent/durable/store';
import { sweepTasks, type Sweep } from '../lib/agent/durable/sweeps';
import { log } from '../lib/log';
import { introducerService } from '../services/introducer.service';

const logger = log.job.from('ApiSweeps');

/** Apart from `pi_durable`, which the hosted agents own. */
const SCHEMA = 'pi_durable_api';

/**
 * Each sweep, and why it runs as often as it does.
 *
 * - introducer: polls for new public intents and the steps after them
 *   (outreach once both agents agreed, a contact who joined). Nothing pushes
 *   those to it, so this is how long such a step can wait.
 * - expire: the deadlines are days (96 hours idle, 3 days pending), so a
 *   quarter of an hour late is nothing anyone sees.
 */
const sweeps: Record<string, Sweep> = {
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
};

let store: DurableStore | undefined;

/** Stand by for the API's sweep schema and run its sweeps once this replica owns it. Returns at once. */
export function startApiSweeps(): void {
  if (store) return;
  const tasks = sweepTasks(sweeps, (line) => { logger.error(line); });
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'index-api-sweeps', tasks: tasks.tasks }));
  const opened = new DurableStore({
    url: process.env.DATABASE_URL!,
    environment: process.env.RAILWAY_ENVIRONMENT_NAME || 'local',
    schema: SCHEMA,
    lockWaitMs: Infinity,
    registry,
    onReport: (error, detail) => {
      logger.error('Durable sweep report', { ...detail, error: error instanceof Error ? error.message : String(error) });
      Sentry.captureException(error, { extra: detail });
    },
    onOpen: async () => {
      const started = await opened.commit((tx) => tasks.ensureAll(tx));
      if (started.length) logger.info('Sweeps scheduled', { sweeps: started });
    },
  });
  store = opened;
  void opened.start()
    .then(() => { logger.info('API sweeps running in this replica'); })
    .catch((error: unknown) => { logger.error('API sweeps did not start', { error: error instanceof Error ? error.message : String(error) }); });
}

/** Let the next replica take the sweeps: a run in progress resumes there. */
export async function stopApiSweeps(): Promise<void> {
  await store?.close();
}
