import { normalizeContext, type AssistantMessage, type Model as PiModel } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { z } from "zod";

import { resolveCanonicalAllAgentModels } from "./model.resolver.js";
import { emitModelCall } from "./model.calls.js";
import { zodToJsonSchema } from "./zod-json-schema.js";

const GEMINI_3_7_FLASH_MODEL = "google/gemini-3.7-flash";

/** Settings that can be configured per agent. */
export interface ModelSettings {
  model: string;
  temperature?: number;
  maxTokens?: number;
  reasoning?: { effort?: 'low' | 'medium' | 'high'; exclude?: boolean };
}

/**
 * Runtime configuration for the protocol package.
 * When passed explicitly, all fields (`apiKey`, `baseURL`, `chatModel`,
 * `chatReasoningEffort`) are honored by `ChatAgent` when the chat graph runs.
 * Other protocol agents may accept an explicit `ModelConfig`
 * as a direct parameter to `createModel()`.
 * All fields fall back to environment variables if not provided.
 */
export interface ModelConfig {
  /** OpenRouter API key. Falls back to OPENROUTER_API_KEY env var. */
  apiKey?: string;
  /** OpenRouter base URL. Defaults to {@link OPENROUTER_BASE_URL}. */
  baseURL?: string;
  /** Override the chat agent model. Falls back to CHAT_MODEL env var. */
  chatModel?: string;
  /** Override the chat reasoning effort. Falls back to CHAT_REASONING_EFFORT env var. */
  chatReasoningEffort?: 'low' | 'medium' | 'high';
}

/** Per-agent model settings before canonical assignments are applied. */
function getBaseModelConfig(config?: ModelConfig) {
  const settings = {
    intentInferrer:       { model: "google/gemini-3.7-flash" },
    intentVerifier:       { model: "google/gemini-3.7-flash" },
    intentMutuality:      { model: "google/gemini-3.7-flash", temperature: 0, maxTokens: 32 },
    intentClarifier:      { model: "google/gemini-3.7-flash" },
    profileGenerator:     { model: "google/gemini-3.7-flash" },
    opportunityPresenter: { model: "google/gemini-3.7-flash" },
    negotiator:           { model: "google/gemini-3.7-flash" },
    negotiationReflector: { model: "google/gemini-3.7-flash", temperature: 0.3, maxTokens: 2048 },
    homeCategorizer:      { model: "google/gemini-3.7-flash" },
    suggestionGenerator:  { model: "google/gemini-3.7-flash", temperature: 0.4, maxTokens: 512 },
    chatTitleGenerator:   { model: "google/gemini-3.7-flash", temperature: 0.3, maxTokens: 32 },
    negotiationInsights:  { model: "google/gemini-3.7-flash", temperature: 0.4, maxTokens: 512 },
    chatContextSummarizer: { model: "google/gemini-3.7-flash", temperature: 0.2, maxTokens: 512 },
    negotiationSummarizer:      { model: "google/gemini-3.7-flash", temperature: 0.2, maxTokens: 256 },
    inviteGenerator:      { model: "google/gemini-3.7-flash", temperature: 0.3, maxTokens: 512 },
    userContextGenerator: { model: "google/gemini-3.7-flash", temperature: 0.3, maxTokens: 512 },
    networkRecommender:   { model: "google/gemini-3.7-flash", temperature: 0.2, maxTokens: 512 },
    networkPulseSummarizer: { model: "google/gemini-3.7-flash", temperature: 0.7, maxTokens: 400 },
    networkThemeLabeler:  { model: "google/gemini-3.7-flash", temperature: 0.2, maxTokens: 600 },
    interruptClassifier:  { model: "google/gemini-3.7-flash", temperature: 0.0, maxTokens: 16 },
    chat: {
      model: "google/gemini-3.7-flash",
      maxTokens: 8192,
      reasoning: {
        effort: (config?.chatReasoningEffort ?? process.env.CHAT_REASONING_EFFORT ?? "low") as NonNullable<ModelSettings["reasoning"]>["effort"],
        exclude: true,
      },
    },
  } as const;
  const assignments = resolveCanonicalAllAgentModels({
    CHAT_MODEL: config?.chatModel ?? process.env.CHAT_MODEL,
    EVAL_MODEL_OVERRIDES: process.env.EVAL_MODEL_OVERRIDES,
  }, { applyEvalOverrides: process.env.NODE_ENV !== "production" });
  return Object.fromEntries(
    Object.entries(settings).map(([agent, value]) => {
      const model = assignments[agent as keyof typeof assignments];
      return [agent, {
        ...value,
        model,
        reasoning: model === GEMINI_3_7_FLASH_MODEL
          ? ("reasoning" in value ? value.reasoning : { effort: "low" })
          : undefined,
      }];
    }),
  ) as unknown as { [Agent in keyof typeof settings]: Omit<(typeof settings)[Agent], "model"> & { model: string } };
}

/** Canonical assignments preserve sampling, token, and reasoning settings. */
function getModelConfig(config?: ModelConfig): ReturnType<typeof getBaseModelConfig> {
  return getBaseModelConfig(config);
}

/** Key identifying one of the per-agent model configurations. */
export type ModelAgent = keyof ReturnType<typeof getBaseModelConfig>;

/**
 * Returns the model name string for the given agent key.
 * @param agent - Key from MODEL_CONFIG identifying which agent's settings to use.
 * @param config - Optional runtime config overrides.
 */
export function getModelName(agent: ModelAgent, config?: ModelConfig): string {
  return getModelConfig(config)[agent].model;
}

/** One message a protocol agent sends. The system message carries the instructions. */
export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

/** Per-call options. The signal cancels the call; the rest is accepted for older callers and ignored. */
export interface InvokeOptions {
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
  tags?: string[];
}

/** A model that answers in plain text. */
export interface TextModel {
  invoke(messages: ChatMessage[], options?: InvokeOptions): Promise<{ content: string }>;
}

/** A model whose answer is checked against a schema. */
export interface StructuredModel<T> {
  invoke(messages: ChatMessage[], options?: InvokeOptions): Promise<T>;
}

/** OpenRouter API root. */
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** Everything one request needs: which model, how to reach it, and its sampling settings. */
interface Endpoint {
  agent: string;
  settings: ModelSettings;
  apiKey: string;
  baseURL: string;
}

function endpointFor(agent: string, settings: ModelSettings, config?: ModelConfig): Endpoint {
  const apiKey = config?.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey?.trim()) {
    throw new Error(`createModel(${agent}): OPENROUTER_API_KEY is required. Pass via the config argument or set the OPENROUTER_API_KEY environment variable.`);
  }
  return { agent, settings, apiKey, baseURL: config?.baseURL ?? OPENROUTER_BASE_URL };
}

// Hard upper bound on a single LLM call. Without this, a hung upstream keeps
// the request open until it cuts the socket (~3 minutes via OpenRouter),
// blocking the entire chat response. 60 s is generous enough for slow
// providers but bounds the worst case.
const CALL_TIMEOUT_MS = 60_000;

// One HTTP-level retry for a transient provider error, inside the call's own
// time limit, so a hung provider still fails within the bound above.
const HTTP_MAX_RETRIES = 1;

/** The model as pi-ai describes it, on the OpenAI-compatible chat protocol. */
function piModelFor(endpoint: Endpoint): PiModel<"openai-completions"> {
  const viaOpenRouter = endpoint.baseURL.includes("openrouter.ai");
  return {
    id: endpoint.settings.model,
    name: endpoint.settings.model,
    api: "openai-completions",
    provider: viaOpenRouter ? "openrouter" : "custom",
    baseUrl: endpoint.baseURL,
    // Reasoning is set on the wire below, as the agent's settings say.
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  };
}

/**
 * OpenRouter's fields on one request. `trace` and `metadata` name each call by
 * its agent, so OpenRouter reads spend per agent; `usage` asks for the billed
 * cost; reasoning follows the agent's settings.
 */
function shapePayload(endpoint: Endpoint, payload: unknown, forceTool: boolean): unknown {
  const body = { ...(payload as Record<string, unknown>) };
  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.store;
  // pi-ai fills the token cap from the model's limit; only an agent's own cap is sent.
  delete body.max_completion_tokens;
  delete body.max_tokens;
  if (forceTool && Array.isArray(body.tools) && body.tools.length) body.tool_choice = "required";
  return {
    ...body,
    ...(endpoint.settings.maxTokens !== undefined && { max_tokens: endpoint.settings.maxTokens }),
    usage: { include: true },
    trace: { trace_name: "protocol", generation_name: endpoint.agent },
    metadata: { service: "protocol", operation: endpoint.agent },
    ...(endpoint.settings.reasoning && { reasoning: endpoint.settings.reasoning }),
  };
}

/** Log one call and tell every listener. */
function logCall(endpoint: Endpoint, started: number, message: AssistantMessage | undefined, error?: unknown): void {
  const failure = error ?? (message?.stopReason === "error" ? message.errorMessage ?? "The model call failed." : undefined);
  emitModelCall({
    caller: `protocol/${endpoint.agent}`,
    op: endpoint.agent,
    model: message?.responseModel ?? message?.model,
    in: message?.usage.input,
    cached: message?.usage.cacheRead,
    out: message?.usage.output,
    cost: message?.usage.cost.total,
    ms: Date.now() - started,
    ...(failure ? { error: (failure instanceof Error ? failure.message : String(failure)).slice(0, 200) } : {}),
  });
}

/** The error a cancelled call throws. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" ? reason : "The request was cancelled.");
  error.name = "AbortError";
  return error;
}

/** A tool the model must call: its arguments are the structured answer. */
interface AnswerTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * One request to one model, bounded by {@link CALL_TIMEOUT_MS}. A caller abort
 * throws an `AbortError`; every other failure throws an ordinary error.
 *
 * @returns The model's answer.
 */
async function request(endpoint: Endpoint, messages: ChatMessage[], options: InvokeOptions | undefined, tool?: AnswerTool): Promise<AssistantMessage> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw abortError(callerSignal);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), CALL_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout.signal]) : timeout.signal;
  const systemPrompt = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  const context = normalizeContext({
    ...(systemPrompt ? { systemPrompt } : {}),
    messages: messages
      .filter((message) => message.role === "user")
      .map((message) => ({ role: "user" as const, content: message.content, timestamp: Date.now() })),
    ...(tool ? { tools: [tool] } : {}),
  });
  const started = Date.now();
  let message: AssistantMessage | undefined;
  try {
    message = await streamSimple(piModelFor(endpoint), context, {
      apiKey: endpoint.apiKey,
      // Attributes protocol spend on OpenRouter apart from the hosted agent's.
      headers: { "HTTP-Referer": "https://index.network/protocol", "X-Title": "Index Protocol" },
      ...(endpoint.settings.temperature !== undefined ? { temperature: endpoint.settings.temperature } : {}),
      ...(endpoint.settings.maxTokens !== undefined ? { maxTokens: endpoint.settings.maxTokens } : {}),
      maxRetries: HTTP_MAX_RETRIES,
      signal,
      onPayload: (payload) => shapePayload(endpoint, payload, !!tool),
    }).result();
  } catch (error) {
    logCall(endpoint, started, undefined, error);
    throw callerSignal?.aborted ? abortError(callerSignal) : error;
  } finally {
    clearTimeout(timer);
  }
  if (message.stopReason === "aborted") {
    logCall(endpoint, started, message, callerSignal?.aborted ? "The request was cancelled." : `LLM call timed out after ${CALL_TIMEOUT_MS}ms`);
    if (callerSignal?.aborted) throw abortError(callerSignal);
    throw new Error(`LLM call timed out after ${CALL_TIMEOUT_MS}ms`);
  }
  logCall(endpoint, started, message);
  if (message.stopReason === "error") throw new Error(message.errorMessage ?? "The model call failed.");
  return message;
}

/** The text of an answer. */
function textOf(message: AssistantMessage): string {
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * Creates a plain-text model configured for OpenRouter.
 * @param agent - Key identifying which agent's model settings to use.
 * @param config - Optional runtime config overrides.
 */
export function createModel(agent: ModelAgent, config?: ModelConfig): TextModel {
  const cfg = getModelConfig(config)[agent] as ModelSettings;
  return textModel(endpointFor(agent, cfg, config));
}

function textModel(endpoint: Endpoint): TextModel {
  return {
    invoke: async (messages, options) => ({ content: textOf(await request(endpoint, messages, options)) }),
  };
}

/**
 * Same-tier, previous-generation fallback: a "pro" primary falls back to the
 * previous pro model, a "flash" primary to the previous flash model — the
 * fallback is meant to survive a provider-side outage or rate limit on the
 * exact primary, not to trade away the tier's capability. Every current
 * primary is a flash model, but this stays tier-aware for when a pro model
 * is added.
 */
const FALLBACK_MODEL_BY_TIER: Record<"pro" | "flash", string> = {
  pro: "google/gemini-3.1-pro-preview",
  flash: "google/gemini-3.6-flash",
};

function fallbackModelFor(primaryModel: string): string {
  return primaryModel.includes("pro") ? FALLBACK_MODEL_BY_TIER.pro : FALLBACK_MODEL_BY_TIER.flash;
}

/** The fallback settings for an agent, or undefined when the fallback would be the primary itself. Drops `reasoning`, which is primary-model specific. */
function fallbackEndpoint(agent: ModelAgent, config?: ModelConfig): Endpoint | undefined {
  const cfg = getModelConfig(config)[agent] as ModelSettings;
  const fallbackModel = fallbackModelFor(cfg.model);
  if (cfg.model === fallbackModel) return undefined;
  return endpointFor(agent, { ...cfg, model: fallbackModel, reasoning: undefined }, config);
}

/**
 * Creates the fallback model for an agent, or undefined when the fallback
 * would be the same model as the primary. Reuses the agent's sampling
 * settings but drops `reasoning`, which is primary-model specific.
 */
export function createFallbackModel(agent: ModelAgent, config?: ModelConfig): TextModel | undefined {
  const endpoint = fallbackEndpoint(agent, config);
  return endpoint ? textModel(endpoint) : undefined;
}

/**
 * Number of attempts (1 = no retry) on the primary model before the fallback
 * runs. Covers transient provider errors and answers that fail the schema.
 */
const MAX_ATTEMPTS = 2;

function isAbort(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name;
  return name === "AbortError" || name === "APIUserAbortError";
}

/**
 * Runs the primary up to {@link MAX_ATTEMPTS} times, then the fallback once.
 * Aborts are never retried and skip the fallback. When everything fails, the
 * primary's last error is thrown.
 */
async function withResilience<T>(
  primary: (options?: InvokeOptions) => Promise<T>,
  fallback: ((options?: InvokeOptions) => Promise<T>) | undefined,
  options?: InvokeOptions,
): Promise<T> {
  let primaryError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await primary(options);
    } catch (error) {
      if (isAbort(error) || options?.signal?.aborted) throw error;
      primaryError = error;
    }
  }
  if (!fallback) throw primaryError;
  try {
    return await fallback(options);
  } catch {
    throw primaryError;
  }
}

/**
 * Creates a structured-output model with retry and cross-model fallback.
 *
 * The answer comes back as one forced tool call whose parameters are the
 * schema's JSON Schema, and is then parsed with the zod schema itself, so
 * transforms apply. Retry covers transient provider errors *and* answers that
 * fail the schema; the fallback model (see FALLBACK_MODEL_BY_TIER) gets the
 * same schema, so a provider outage or rate limit degrades to the previous
 * generation of the same tier instead of failing the call. Abort signals
 * pass through: aborts are never retried and skip the fallback.
 *
 * @param agent - Key identifying which agent's model settings to use.
 * @param outputSchema - Zod schema of the answer.
 * @param options - `name` names the answer tool (default "extract").
 * @param config - Optional runtime model config overrides.
 */
export function createStructuredModel<T>(
  agent: ModelAgent,
  outputSchema: z.ZodType<T, z.ZodTypeDef, unknown>,
  options?: { name?: string },
  config?: ModelConfig,
): StructuredModel<T> {
  const parameters = zodToJsonSchema(outputSchema);
  const tool: AnswerTool = {
    name: options?.name ?? "extract",
    description: typeof parameters.description === "string" ? parameters.description : "",
    parameters,
  };
  const answer = (endpoint: Endpoint, messages: ChatMessage[]) => async (invokeOptions?: InvokeOptions): Promise<T> => {
    const message = await request(endpoint, messages, invokeOptions, tool);
    const call = message.content.find((part) => part.type === "toolCall" && part.name === tool.name);
    if (call?.type !== "toolCall") throw new Error(`The model answered without ${tool.name}.`);
    return outputSchema.parse(call.arguments);
  };
  const primary = endpointFor(agent, getModelConfig(config)[agent] as ModelSettings, config);
  const fallback = fallbackEndpoint(agent, config);
  return {
    invoke: (messages, invokeOptions) => withResilience(answer(primary, messages), fallback && answer(fallback, messages), invokeOptions),
  };
}

/**
 * Creates a plain-completion model with retry and cross-model fallback, for
 * call sites that want text back.
 *
 * @param agent - Key identifying which agent's model settings to use.
 * @param config - Optional runtime model config overrides.
 */
export function createResilientModel(agent: ModelAgent, config?: ModelConfig): TextModel {
  const primary = createModel(agent, config);
  const fallback = createFallbackModel(agent, config);
  return {
    invoke: (messages, options) => withResilience(
      (attemptOptions) => primary.invoke(messages, attemptOptions),
      fallback && ((attemptOptions) => fallback.invoke(messages, attemptOptions)),
      options,
    ),
  };
}
