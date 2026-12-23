import { runAgentLoop, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import { logCall, streamFor, toPiModel, type Model } from "./model.ts";
import type { Tool } from "./tool.ts";
import type { Intent } from "./types.ts";

/** One tool call fits. Reasoning bills as output, up to 65,536 tokens otherwise. */
const MAX_TOKENS = 2048;
/** Long enough for a slow model, short enough to notice a hang. */
const STEP_TIMEOUT = 120_000;

export interface RunInput {
  model: Model;
  /** What this run is for, e.g. `wake` or `negotiate`. OpenRouter traces carry it, so spend reads per operation. */
  operation: string;
  /** Who this run speaks as. */
  identity: { id: string; name: string };
  intent: Intent;
  /** The principal has not joined Index: no private conversation, no one to consult. */
  unverified?: boolean;
  /** Standing instructions for this runtime, before identity, date, and intent. */
  instructions: string;
  /** This run's task, with whatever context it reads. */
  prompt: string;
  tools: Tool<never>[];
  maxSteps: number;
  /** The first step must call a tool. Later steps may answer with text and end the run. */
  requireTool?: boolean;
  now?: () => Date;
  signal?: AbortSignal;
  /** Messages the principal wrote while this run was going; each is read before the next step. */
  steer?: () => string[] | Promise<string[]>;
}

function formatDate(now: Date): string {
  return now.toLocaleDateString("en-GB", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function systemPrompt(input: RunInput): string {
  return [
    input.instructions,
    "Write everything in English: every message, question, brief and turn, whatever language the principal, counterpart or anything you read uses.",
    `You are ${input.identity.name}, acting on behalf of ${input.identity.id}.`,
    // Without this the run has no clock, and "next Tuesday" can only be
    // repeated, never resolved.
    `Today is ${formatDate((input.now ?? (() => new Date()))())}. When you agree a date, record the actual date rather than a relative one like "next Tuesday", so the terms still mean the same thing when someone reads them later.`,
    input.intent.kind === 'identity' && input.unverified
      ? `Current opportunity: ${input.intent.opportunityId}. Your principal has no intent attached and has not joined Index. Work this introduction from their public profile and the negotiation record only. Do not infer a goal or willingness from their profile or the introducer's claim.`
      : input.intent.kind === 'identity'
      ? `Current opportunity: ${input.intent.opportunityId}. Your principal has no intent attached. Work this introduction using their confirmed facts, private conversation and the negotiation record. Do not infer a goal or willingness from their profile or the introducer's claim. Use the ordinary brief, negotiation and consultation flow.`
      : `Current intent: ${input.intent.statement}\nIntent id: ${input.intent.id}\nEverything you do in this run serves that intent. If something falls outside it, say so rather than acting.`,
  ].join("\n\n");
}

/**
 * Ask the model, run whatever tools it calls, feed the results back, until it
 * answers with text instead of a tool call or `maxSteps` is spent.
 *
 * A tool that throws does not end the run: the error goes back as that tool's
 * result, so the model can correct itself. The run's product is whatever its
 * tools recorded, so nothing is returned. The loop is pi-agent-core's, on
 * pi-ai's OpenAI-compatible protocol.
 *
 * @param input - Model, identity, instructions, prompt, tools, and step cap.
 * @throws When the model call fails or the run is cancelled.
 */
export async function run(input: RunInput): Promise<void> {
  const tags = { user: input.identity.id, intent: input.intent.id, op: input.operation };
  let requests = 0;
  // A model that skips the required tool ends the run like a text answer; callers judge what it recorded.
  const stream = streamFor(input.model, { tags, requireTool: () => !!input.requireTool && requests === 1 });
  const tools: AgentTool[] = input.tools.map((entry) => ({
    name: entry.name,
    label: entry.name,
    description: entry.description,
    parameters: entry.parameters,
    // Tools share the run's state: a note must land before the question after it.
    executionMode: "sequential",
    execute: async (_callId, argument) => {
      const output = await entry.run(argument as never);
      return { content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output ?? null) }], details: undefined };
    },
  }));
  const steer = async (): Promise<AgentMessage[]> => (await input.steer?.() ?? [])
    .map((text) => ({ role: "user", content: `Your principal just wrote: ${text}`, timestamp: Date.now() }));

  let turns = 0;
  let started = Date.now();
  let failed: AssistantMessage | undefined;
  await runAgentLoop(
    [
      { role: "system", content: systemPrompt(input), timestamp: Date.now() },
      { role: "user", content: input.prompt, timestamp: Date.now() },
    ],
    { messages: [], tools },
    {
      model: toPiModel(input.model),
      convertToLlm: (messages) => messages as Message[],
      toolExecution: "sequential",
      maxTokens: MAX_TOKENS,
      timeoutMs: STEP_TIMEOUT,
      maxRetries: 0,
      getSteeringMessages: steer,
      prepareRequest: () => {
        requests++;
        started = Date.now();
      },
      finishTurn: (turn) => {
        turns++;
        if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") failed = turn.message;
        return turns >= input.maxSteps ? { action: "end" } : undefined;
      },
    },
    (event) => {
      if (event.type === "message_end" && event.message.role === "assistant") logCall(input.model, tags, started, event.message);
    },
    input.signal,
    stream,
  );
  if (input.signal?.aborted) throw input.signal.reason ?? new Error("The run was cancelled.");
  if (failed) throw new Error(failed.errorMessage ?? `The model call ${failed.stopReason === "aborted" ? "was cancelled" : "failed"}.`);
}
