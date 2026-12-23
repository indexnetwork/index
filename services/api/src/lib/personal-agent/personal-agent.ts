import { runAgentLoop, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { logCall, streamFor, toPiModel } from '@indexnetwork/agent';

import { createModel, type Model } from '../ai/model';

import { log } from '../log';
import { PERSONAL_INSTRUCTIONS } from './personal-agent.instructions';
import { personalAgentTools } from './personal-agent.tools';

const logger = log.lib.from('personal-agent/personal-agent');

/** Enough steps to look things up, act, and confirm; a runaway loop stops here. */
const MAX_STEPS = 10;
const MAX_TOKENS = 2048;
const STEP_TIMEOUT_MS = 90_000;
/** How much of the chat the model rereads each turn. */
export const HISTORY_TURNS = 24;


/** Message text from stored message parts. */
export function messageText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => (part && typeof part === 'object' && (part as { kind?: unknown }).kind === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
    .filter(Boolean)
    .join('\n');
}

let model: Model | null = null;
/** The model the personal agent speaks with. */
export function personalModel(): Model {
  model ??= createModel({
    apiKey: process.env.OPENROUTER_API_KEY,
    headers: { 'HTTP-Referer': 'https://index.network/personal-agent', 'X-Title': 'Index Personal Agent' },
  });
  return model;
}

export interface PersonalAgentTurn {
  role: 'user' | 'agent';
  text: string;
}

export interface PersonalAgentReply {
  text: string;
  /** Tools that changed something, so the client knows to refresh. */
  changed: string[];
}

/**
 * Run one turn of the personal agent: read the conversation so far, act with the
 * Index MCP tools for this owner, and answer. The loop is pi-agent-core's, as
 * the hosted negotiator runs it.
 *
 * @param input - The owner, their name, the conversation ending with their new message, and a signal to cancel the run.
 * @returns The agent's answer and what it changed.
 * @throws When the model call fails or the run is cancelled.
 */
export async function runPersonalAgent(input: { userId: string; userName?: string | null; turns: PersonalAgentTurn[]; signal?: AbortSignal }): Promise<PersonalAgentReply> {
  const { tools, changed } = personalAgentTools(input.userId);
  const model = personalModel();
  const piModel = toPiModel(model);
  const tags = { user: input.userId, op: 'turn' };
  // Earlier agent turns go back as plain assistant text; they cost nothing now.
  const history: Message[] = input.turns
    .filter((turn) => turn.text.trim())
    .map((turn): Message => (turn.role === 'user'
      ? { role: 'user', content: turn.text, timestamp: Date.now() }
      : {
        role: 'assistant',
        content: [{ type: 'text', text: turn.text }],
        api: piModel.api,
        provider: piModel.provider,
        model: piModel.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now(),
      }));
  const replayed = new Set<AgentMessage>(history);

  const today = new Date().toISOString().slice(0, 10);
  const who = input.userName ? `You act for ${input.userName}. ` : '';
  let steps = 0;
  let started = Date.now();
  let failed: AssistantMessage | undefined;
  let last: AssistantMessage | undefined;
  await runAgentLoop(
    [{ role: 'system', content: `${PERSONAL_INSTRUCTIONS}\n\n${who}Today is ${today}.`, timestamp: Date.now() }, ...history],
    { messages: [], tools },
    {
      model: piModel,
      convertToLlm: (messages) => messages as Message[],
      toolExecution: 'sequential',
      maxTokens: MAX_TOKENS,
      timeoutMs: STEP_TIMEOUT_MS,
      maxRetries: 1,
      prepareRequest: () => {
        started = Date.now();
      },
      finishTurn: (turn) => {
        steps++;
        if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') failed = turn.message;
        return steps >= MAX_STEPS ? { action: 'end' } : undefined;
      },
    },
    (event) => {
      if (event.type !== 'message_end' || event.message.role !== 'assistant' || replayed.has(event.message)) return;
      last = event.message;
      logCall(model, tags, started, event.message);
    },
    input.signal,
    streamFor(model, { tags, service: 'personal-agent' }),
  );
  if (input.signal?.aborted) throw input.signal.reason ?? new Error('The run was cancelled.');
  if (failed) throw new Error(failed.errorMessage ?? `The model call ${failed.stopReason === 'aborted' ? 'was cancelled' : 'failed'}.`);

  // The last step's text is the answer.
  const text = (last?.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('').trim();
  if (!text) logger.warn('personal agent ended without text', { userId: input.userId, steps, changed });
  return {
    text: text || (changed.length ? 'done.' : "i couldn't work that out. can you say it another way?"),
    changed,
  };
}
