/**
 * The API's durable store: its own pi schema, apart from the hosted agents'.
 *
 * Every API replica opens it, and the one that gets it does the durable work
 * while the others stand by: the timed sweeps, the introducer's steps
 * (which any process wakes through Redis), and personal agent turns
 * (which any replica takes in and hands over through Redis). When the owner
 * stops (a deploy, a crash) the next replica takes over, and work cut off
 * there resumes from its last saved step.
 */
import { createRegistry, defineExtension } from '@earendil-works/pi-durable';
import * as Sentry from '@sentry/bun';

import { apiSweeps, introducerSteps } from '../crons/sweeps';
import { ConversationService } from '../services/conversation.service';

import { stepTasks } from './agent/durable/steps';
import { DurableStore } from './agent/durable/store';
import { sweepTasks } from './agent/durable/sweeps';
import { emailAgentAnswer } from './email/email-reply';
import { followIntroducerKicks } from './introducer-kicks';
import { log } from './log';
import { followTurnInbox, personalTurnTasks } from './personal-agent/turn';

const logger = log.job.from('ApiDurable');

const ENVIRONMENT = process.env.RAILWAY_ENVIRONMENT_NAME || 'local';
/**
 * Apart from `pi_durable`, which the hosted agents own. A local API runs on
 * the dev database: its own schema keeps it from taking over (and wiping)
 * the dev deployment's.
 */
const SCHEMA = ENVIRONMENT === 'local' ? 'pi_durable_api_local' : 'pi_durable_api';

let store: DurableStore | undefined;
let followers: { stop: () => void }[] = [];

/** Stand by for the API's schema and do its durable work once this replica owns it. Returns at once. */
export function startApiDurable(): void {
  if (store) return;
  const sweeps = sweepTasks(apiSweeps, (line) => { logger.error(line); });
  const steps = stepTasks(introducerSteps, (line) => { logger.error(line); });
  const turns = personalTurnTasks(new ConversationService(), emailAgentAnswer);
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'index-api', tasks: [...sweeps.tasks, ...steps.tasks, ...turns.tasks] }));
  const opened: DurableStore = new DurableStore({
    url: process.env.DATABASE_URL!,
    environment: ENVIRONMENT,
    schema: SCHEMA,
    lockWaitMs: Infinity,
    registry,
    onReport: (error, detail) => {
      logger.error('Durable task report', { ...detail, error: error instanceof Error ? error.message : String(error) });
      Sentry.captureException(error, { extra: detail });
    },
    onOpen: async () => {
      const started = await opened.commit((tx) => sweeps.ensureAll(tx));
      if (started.length) logger.info('Sweeps scheduled', { sweeps: started });
      // Catch up on what came due while nobody owned the store: a new step task runs at once, a sleeping one is woken.
      const created = await opened.commit((tx) => steps.ensureAll(tx));
      for (const name of Object.keys(introducerSteps)) {
        if (!created.includes(name)) await opened.commit((tx) => steps.kick(tx, name));
      }
    },
  });
  store = opened;
  void opened.start()
    .then(() => {
      followers = [
        followTurnInbox(opened, turns.accept),
        followIntroducerKicks((name) => opened.commit((tx) => steps.kick(tx, name))),
      ];
      logger.info('API durable work runs in this replica');
    })
    .catch((error: unknown) => { logger.error('API durable store did not start', { error: error instanceof Error ? error.message : String(error) }); });
}

/** Let the next replica take over: work in progress resumes there. */
export async function stopApiDurable(): Promise<void> {
  for (const follower of followers) follower.stop();
  followers = [];
  await store?.close();
}
