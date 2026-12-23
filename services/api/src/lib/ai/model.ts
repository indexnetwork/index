import { normalizeContext } from '@earendil-works/pi-ai';
import { answerWith, createModel, logCall, streamFor, toPiModel, type CallTags, type Model } from '@indexnetwork/agent';

// The model for the API's one-off calls (personal agent, introducer, wrapped).
// It is the hosted negotiator's: pi-ai through `@indexnetwork/agent`, so every
// call writes the same `[llm]` line and reaches `onModelCall` listeners.

export { createModel };
export type { Model, ModelClientOptions } from '@indexnetwork/agent';

/** Room for a structured answer and the reasoning before it, where a caller set no limit. */
const ANSWER_MAX_TOKENS = 8192;

/**
 * One structured answer: the model fills the JSON Schema through a single
 * forced tool call. The arguments come back as the model wrote them; the
 * caller checks what it reads.
 *
 * @param model - Which models to ask.
 * @param input - The prompt, the answer's JSON Schema, and optional limits.
 * @returns The answer's fields.
 * @throws When the model call fails or it never answers.
 */
export function answer<T>(model: Model, input: { prompt: string; schema: Record<string, unknown>; instructions?: string; tags?: CallTags; maxTokens?: number; signal?: AbortSignal }): Promise<T> {
  return answerWith<T>(model, {
    ...(input.instructions ? { instructions: input.instructions } : {}),
    prompt: input.prompt,
    answer: { name: 'answer', description: 'Give your answer.', parameters: input.schema },
    ...(input.tags ? { tags: input.tags } : {}),
    maxTokens: input.maxTokens ?? ANSWER_MAX_TOKENS,
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

/**
 * One plain text answer, no tools.
 *
 * @param model - Which models to ask.
 * @param input - Instructions, prompt, and limits.
 * @returns The answer's text, untrimmed; empty when the model wrote none.
 * @throws When the model call fails or is cancelled.
 */
export async function writeText(model: Model, input: { instructions?: string; prompt: string; maxTokens?: number; maxRetries?: number; signal?: AbortSignal; tags?: CallTags }): Promise<string> {
  const stream = streamFor(model, input.tags ? { tags: input.tags } : {});
  const context = normalizeContext({
    ...(input.instructions ? { systemPrompt: input.instructions } : {}),
    messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
  });
  const started = Date.now();
  const message = await stream(toPiModel(model), context, {
    ...(input.maxTokens ? { maxTokens: input.maxTokens } : {}),
    maxRetries: input.maxRetries ?? 0,
    ...(input.signal ? { signal: input.signal } : {}),
  }).result();
  logCall(model, input.tags, started, message);
  if (message.stopReason === 'aborted') throw input.signal?.reason ?? new Error('The request was cancelled.');
  if (message.stopReason === 'error') throw new Error(message.errorMessage ?? 'The model call failed.');
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}
