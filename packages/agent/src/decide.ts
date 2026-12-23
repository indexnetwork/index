import type { ClassifierModel, ClassifierApi, JsonObject } from "@earendil-works/pi-ai";

import { answerWith, catalog, type Model } from "./model.ts";

/**
 * A decision model: picks the one option that fits a state best. It classifies
 * and writes nothing, so any backend can supply it.
 */
export type Decide = (input: {
  state: unknown;
  question: string;
  /** Each option's key, with what choosing it means. */
  options: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<{ choice: string; /** Each option's probability, when the backend reports it. */ probabilities?: Record<string, number> }>;

export interface DecideClientOptions {
  apiKey?: string;
  /** A decision model on OpenRouter. Pinned, so it cannot change under the caller. */
  model?: string;
  /** Sent on every request, e.g. `HTTP-Referer` and `X-Title` so OpenRouter attributes spend to this caller. */
  headers?: Record<string, string>;
}

const DEFAULT_MODEL = "typesafe/jev-1.14";
/** A decision is one short call; a slow one is a failed one, and callers have a fallback. */
const TIMEOUT_MS = 15_000;

/** @returns The signal that ends a decision: the caller's, or the timeout. */
const timeout = (signal?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]);

/** @returns The state as the decision API takes it: a JSON object. */
function asState(state: unknown): JsonObject {
  return state && typeof state === "object" && !Array.isArray(state) ? state as JsonObject : { value: state as JsonObject[string] };
}

/**
 * OpenRouter's decision models, through pi-ai: a dedicated decision model at a
 * fraction of a chat model's cost.
 *
 * @param options - Credential, model and headers. Env fills the key.
 * @returns The decision model.
 * @throws When no API key is available, or pi-ai does not know the model.
 */
export function createDecide(options: DecideClientOptions = {}): Decide {
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OpenRouter API key missing. Pass `apiKey` or set OPENROUTER_API_KEY.");
  const id = options.model ?? DEFAULT_MODEL;
  const model = catalog.getModelOfType("classifier", "openrouter", id) as ClassifierModel<ClassifierApi> | undefined;
  if (!model) throw new Error(`pi-ai has no OpenRouter decision model ${id}.`);
  return async ({ state, question, options: criteria, signal }) => {
    let failure = "";
    // One retry, as before: a decision is cheap and callers fall back on failure.
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await catalog.classify(model, {
        state: asState(state),
        questions: { choice: { type: "choice", instructions: question, criteria } },
      }, { apiKey, ...(options.headers ? { headers: options.headers } : {}), signal: timeout(signal) });
      const answer = result.answers.choice;
      if (result.stopReason === "stop" && answer?.type === "choice") {
        return { choice: answer.choice, probabilities: answer.probabilities };
      }
      if (result.stopReason === "aborted") throw signal?.reason ?? new Error("The decision timed out.");
      failure = result.errorMessage ?? "The decision model gave no choice.";
    }
    throw new Error(failure);
  };
}

/**
 * Any chat model as the decision model, for providers with no decision endpoint.
 *
 * @param model - The chat model that picks the option.
 * @returns The decision model.
 */
export function decideWith(model: Model): Decide {
  return async ({ state, question, options, signal }) => {
    const choices = Object.entries(options).map(([key, meaning]) => `- ${key}: ${meaning}`).join("\n");
    const { choice } = await answerWith<{ choice: string }>(model, {
      prompt: `${question}\n\nOptions:\n${choices}\n\nState:\n${JSON.stringify(state)}`,
      answer: {
        name: "choose",
        description: "Pick the one option that fits best.",
        parameters: { type: "object", properties: { choice: { type: "string", enum: Object.keys(options) } }, required: ["choice"], additionalProperties: false },
      },
      tags: { op: "decide" },
      signal: timeout(signal),
    });
    if (!(choice in options)) throw new Error(`The model chose ${choice}, which is not an option.`);
    return { choice };
  };
}
