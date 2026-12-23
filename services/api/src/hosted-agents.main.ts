import './startup.env';
import './bootstrap';

import * as Sentry from '@sentry/bun';
import { createDecide, createModel } from '@indexnetwork/agent';

import { IntentAgent } from './lib/agent/intent.agent';
import { morningSweep } from './lib/agent/morning.job';
import { recordModelCalls } from './lib/llm-calls';
import { log } from './lib/log';
import { McpEventDispatcher } from './lib/mcp/mcp-events.dispatcher';

const logger = log.agent.from('hosted-agents.main');

// Attributes this process's OpenRouter spend apart from the API's protocol agents.
const headers = { 'HTTP-Referer': 'https://index.network/hosted-agent', 'X-Title': 'Index Hosted Agent' };

// Every model call this process makes is stored with its cost.
const stopModelCalls = recordModelCalls();

// The default seat for owners without an external negotiator.
const apiKey = process.env.OPENROUTER_API_KEY!;
const morningDisabled = process.env.DISABLE_MORNING_BRIEF === 'true';
if (morningDisabled) logger.info('Morning brief disabled (DISABLE_MORNING_BRIEF)');
// With no morning brief, queued paid turns go out at 08:00 UTC from their own durable task.
const intentAgent: IntentAgent = new IntentAgent(createModel({ apiKey, headers }), createDecide({ apiKey, headers }), {
  // pi connects to the direct endpoint of this host itself; a pooler would break its session lock.
  databaseUrl: process.env.DATABASE_URL!,
  environment: process.env.RAILWAY_ENVIRONMENT_NAME || 'local',
  morningBrief: !morningDisabled,
  // The morning tick is a durable sweep beside the agent's own (questions, refill).
  sweeps: morningDisabled ? {} : {
    morning: morningSweep({ wake: (userId, intent, since) => intentAgent.morningWake(userId, intent, since) }),
  },
});
// Opening waits for the process this deploy replaces to release the durable store.
await intentAgent.start();
const mcpEventDispatcher = new McpEventDispatcher();
mcpEventDispatcher.start();
logger.info('Hosted agents running');

const shutdown = async () => {
  logger.info('Shutting down...');
  await intentAgent.stop();
  await mcpEventDispatcher.stop();
  // Running tasks stop where they are; the next process resumes them.
  await intentAgent.close();
  await stopModelCalls();
  await Sentry.close(2000);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
