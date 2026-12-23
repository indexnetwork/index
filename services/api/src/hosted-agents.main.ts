import './startup.env';
import './bootstrap';

import * as Sentry from '@sentry/bun';
import cron from 'node-cron';

import { createDecide, createModel } from '@indexnetwork/agent';

import { IntentAgent } from './lib/agent/intent.agent';
import { startMorningBrief } from './lib/agent/morning.job';
import { log } from './lib/log';
import { McpEventDispatcher } from './lib/mcp/mcp-events.dispatcher';

const logger = log.agent.from('hosted-agents.main');

// Attributes this process's OpenRouter spend apart from the API's protocol agents.
const headers = { 'HTTP-Referer': 'https://index.network/hosted-agent', 'X-Title': 'Index Hosted Agent' };

// The default seat for owners without an external negotiator.
const apiKey = process.env.OPENROUTER_API_KEY!;
const morningDisabled = process.env.DISABLE_MORNING_BRIEF === 'true';
const intentAgent = new IntentAgent(createModel({ apiKey, headers }), createDecide({ apiKey, headers }), {
  // pi holds a session lock on its connection, which a transaction pooler would break.
  databaseUrl: process.env.PI_DURABLE_DATABASE_URL || process.env.DATABASE_URL!,
  environment: process.env.RAILWAY_ENVIRONMENT_NAME || 'local',
  morningBrief: !morningDisabled,
});
// Opening waits for the process this deploy replaces to release the durable store.
await intentAgent.start();
const morning = morningDisabled
  ? { stop() {} }
  : startMorningBrief({
      wake: (userId, intent, since) => intentAgent.morningWake(userId, intent, since),
    });
if (morningDisabled) logger.info('Morning brief disabled (DISABLE_MORNING_BRIEF)');
// With no morning brief, queued paid turns go out at 08:00 UTC from their own durable task.
const questionSweep = cron.schedule('*/15 * * * *', () => {
  void intentAgent.expireQuestions().catch((error: unknown) => {
    logger.error('Question sweep failed', { error: error instanceof Error ? error.message : String(error) });
  });
});
// Free proposal slots go to held openings; a slot can free with time, which no event announces.
const refillSweep = cron.schedule('*/10 * * * *', () => {
  void intentAgent.refillAll().catch((error: unknown) => {
    logger.error('Refill sweep failed', { error: error instanceof Error ? error.message : String(error) });
  });
});
const mcpEventDispatcher = new McpEventDispatcher();
mcpEventDispatcher.start();
logger.info('Hosted agents running');

const shutdown = async () => {
  logger.info('Shutting down...');
  await intentAgent.stop();
  morning.stop();
  questionSweep.stop();
  refillSweep.stop();
  await mcpEventDispatcher.stop();
  // Running tasks stop where they are; the next process resumes them.
  await intentAgent.close();
  await Sentry.close(2000);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
