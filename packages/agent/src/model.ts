import { normalizeContext, type Api, type AssistantMessage, type Model as PiModel, type SimpleStreamOptions, type StreamFunction, type TranscriptContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createModels } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

/**
 * Ordered defaults; OpenRouter handles provider and model failover. The last
 * fallback stays a flash model: Claude Haiku here once cost several times a
 * Gemini call and took the longest prompts whenever both Geminis failed.
 */
const DEFAULT_MODELS: readonly string[] = Object.freeze([
  "google/gemini-3.7-flash",
  "google/gemini-3.8-flash",
  "google/gemini-3.6-flash",
]);

/** Gemini 3 requires reasoning. Low matches the protocol agents, and the text stays out of the transcript. */
const REASONING = { effort: "low", exclude: true } as const;

const OPENROUTER_URL = "https://openrouter.ai/api/v1";

/**
 * The model capability the caller supplies: which models to ask and how to
 * reach them. Plain data, so a run can be described, logged and resumed
 * without holding a client. Requests go through pi-ai.
 */
export interface Model {
  /** One to three ordered model ids. On OpenRouter the rest are fallbacks the router tries in order. */
  models: readonly string[];
  apiKey: string;
  /** Any OpenAI-compatible chat endpoint. Default: OpenRouter. */
  baseUrl?: string;
  /** Sent on every request, e.g. `HTTP-Referer` and `X-Title` so OpenRouter attributes spend to this caller. */
  headers?: Record<string, string>;
  /**
   * Route only to providers that keep no prompts or answers and never train
   * on them (OpenRouter's zero data retention). Required wherever a prompt
   * carries Google user data.
   */
  zeroRetention?: boolean;
  /** Replaces `fetch` for this endpoint, e.g. to retry a local bridge. */
  fetch?: typeof globalThis.fetch;
  /** Replaces the transport altogether, e.g. pi-ai's faux provider (`createFauxCore().streamSimple`) in tests. */
  stream?: StreamFunction<string, SimpleStreamOptions>;
}

export interface ModelClientOptions {
  apiKey?: string;
  /** One to three ordered OpenRouter models. Replaces the defaults. */
  models?: readonly string[];
  headers?: Record<string, string>;
  zeroRetention?: boolean;
}

/**
 * An OpenRouter model with tool calling.
 *
 * @param options - Credential, model list and headers. Env fills the key.
 * @returns The model every run takes.
 * @throws When no API key is available or the model list is unusable.
 */
export function createModel(options: ModelClientOptions = {}): Model {
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OpenRouter API key missing. Pass `apiKey` or set OPENROUTER_API_KEY.");
  const models = [...(options.models ?? DEFAULT_MODELS)];
  if (!models.length || models.length > 3 || models.some((model) => !model.trim())) {
    throw new Error("Provide one to three nonempty OpenRouter model IDs.");
  }
  return {
    models,
    apiKey,
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.zeroRetention ? { zeroRetention: true } : {}),
  };
}

/** pi-ai's catalog: model limits, and the decision models OpenRouter serves. */
export const catalog = createModels();
catalog.setProvider(openrouterProvider());

/** @returns Whether this model is reached through OpenRouter, which takes the routing fields below. */
export function viaOpenRouter(model: Model): boolean {
  return !model.baseUrl || model.baseUrl.startsWith(OPENROUTER_URL);
}

/**
 * The first model as pi-ai describes it. The catalog supplies its limits when
 * it knows the model; any other id still works, on the plain chat protocol.
 *
 * @param model - Which models to ask.
 * @returns A pi-ai chat model on the OpenAI-compatible protocol.
 */
export function toPiModel(model: Model): PiModel<"openai-completions"> {
  const id = model.models[0]!;
  const known = viaOpenRouter(model) ? catalog.getModel("openrouter", id) : undefined;
  const base: PiModel<"openai-completions"> = known?.api === "openai-completions"
    ? known as PiModel<"openai-completions">
    : {
      id,
      name: id,
      api: "openai-completions",
      provider: viaOpenRouter(model) ? "openrouter" : "custom",
      baseUrl: model.baseUrl ?? OPENROUTER_URL,
      reasoning: viaOpenRouter(model),
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 65_536,
    };
  return { ...base, baseUrl: model.baseUrl ?? base.baseUrl };
}

/** Which owner, intent and operation a call ran for. OpenRouter traces carry it, and the `[llm]` line repeats it. */
export interface CallTags {
  user?: string;
  intent?: string;
  op?: string;
}

/** Per-request choices on top of the model. */
export interface RequestOptions {
  tags?: CallTags;
  /** Force a tool call on this request. pi-ai only names `auto` and `none`, so the field is set on the wire. */
  requireTool?: () => boolean;
  /** The service OpenRouter traces file the call under. Default: "agent". */
  service?: string;
}

/**
 * OpenRouter's fields on one request: model fallbacks, reasoning, provider
 * routing, and who the call is for. Other endpoints get the payload as pi-ai
 * built it, plus a forced tool call when asked.
 */
function shapePayload(model: Model, options: RequestOptions, payload: unknown): unknown {
  const body = { ...(payload as Record<string, unknown>) };
  if (options.requireTool?.() && Array.isArray(body.tools) && body.tools.length) body.tool_choice = "required";
  if (!viaOpenRouter(model)) return body;
  const { tags = {}, service = "agent" } = options;
  delete body.reasoning_effort;
  return {
    ...body,
    models: [...model.models],
    reasoning: REASONING,
    usage: { include: true },
    provider: {
      require_parameters: true,
      ...(model.zeroRetention ? { zdr: true, data_collection: "deny" } : {}),
    },
    ...(tags.user ? { user: tags.user } : {}),
    ...(tags.intent ? { session_id: tags.intent } : {}),
    ...(tags.op ? { trace: { trace_name: service, generation_name: tags.op }, metadata: { service, operation: tags.op } } : {}),
  };
}

/**
 * One `[llm]` log line per model call: who called, which model answered, the
 * tokens and OpenRouter's cost. Railway keeps stdout, so spend can be traced
 * to the feature behind it without a dashboard.
 */
export function logCall(model: Model, tags: CallTags | undefined, started: number, message: AssistantMessage | undefined, error?: unknown): void {
  const failure = error ?? (message?.stopReason === "error" ? message.errorMessage : undefined);
  emitModelCall({
    caller: model.headers?.["X-Title"] ?? "unnamed",
    ...tags,
    model: message?.responseModel ?? message?.model,
    in: message?.usage.input,
    cached: message?.usage.cacheRead,
    out: message?.usage.output,
    cost: message?.usage.cost.total,
    ms: Date.now() - started,
    ...(failure ? { error: (failure instanceof Error ? failure.message : String(failure)).slice(0, 200) } : {}),
  });
}

/** One model call: who it ran for, which model answered, tokens, OpenRouter's cost in USD, and how long it took. */
export interface ModelCall {
  /** The caller's `X-Title`, e.g. "Index Hosted Agent". */
  caller: string;
  user?: string;
  intent?: string;
  op?: string;
  model?: string;
  provider?: string;
  in?: number;
  cached?: number;
  out?: number;
  cost?: number;
  ms: number;
  error?: string;
}

const callListeners = new Set<(call: ModelCall) => void>();

/**
 * Hear about every model call made through this package, e.g. to store its cost.
 *
 * @param listener - Called once per call; what it throws is ignored.
 * @returns A function that stops listening.
 */
export function onModelCall(listener: (call: ModelCall) => void): () => void {
  callListeners.add(listener);
  return () => { callListeners.delete(listener); };
}

/** Write the `[llm]` line and tell every listener. */
export function emitModelCall(call: ModelCall): void {
  console.info(`[llm] ${JSON.stringify(call)}`);
  for (const listener of callListeners) {
    try { listener(call); } catch { /* a listener never breaks a call */ }
  }
}

/**
 * The stream function every request takes: pi-ai's OpenAI-compatible
 * protocol, with the key, headers and routing this model carries.
 *
 * @param model - Which models to ask and how to reach them.
 * @param options - Tags for the trace, and whether to force a tool call.
 * @returns A stream function for pi-agent-core's loop, or for one completion.
 */
export function streamFor(model: Model, options: RequestOptions = {}) {
  const send = model.stream ?? streamSimple;
  return (piModel: PiModel<Api>, context: TranscriptContext, extra: SimpleStreamOptions = {}) => send(piModel as PiModel<"openai-completions">, context, {
    ...extra,
    apiKey: model.apiKey,
    ...(model.headers ? { headers: { ...extra.headers, ...model.headers } } : {}),
    ...(model.fetch ? { fetch: model.fetch } : {}),
    onPayload: (payload) => shapePayload(model, options, payload),
  });
}

/** One forced tool call's arguments, for a structured answer. */
export interface ToolAnswer {
  name: string;
  description: string;
  /** JSON Schema of the answer. */
  parameters: Record<string, unknown>;
}

/**
 * One request whose answer is a single tool call: a structured answer, on any
 * chat model. Retries once when the model answers without it.
 *
 * @param model - Which models to ask.
 * @param input - Instructions, prompt, and the answer's shape.
 * @returns The tool call's arguments.
 * @throws When the model call fails or it never calls the tool.
 */
export async function answerWith<T>(model: Model, input: { instructions?: string; prompt: string; answer: ToolAnswer; tags?: CallTags; maxTokens?: number; signal?: AbortSignal; retries?: number }): Promise<T> {
  const stream = streamFor(model, { ...(input.tags ? { tags: input.tags } : {}), requireTool: () => true });
  const piModel = toPiModel(model);
  const context = normalizeContext({
    ...(input.instructions ? { systemPrompt: input.instructions } : {}),
    messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
    tools: [input.answer],
  });
  let last: unknown;
  for (let attempt = 0; attempt <= (input.retries ?? 1); attempt++) {
    const started = Date.now();
    const message = await stream(piModel, context, {
      maxTokens: input.maxTokens ?? 2048,
      maxRetries: 0,
      ...(input.signal ? { signal: input.signal } : {}),
    }).result();
    logCall(model, input.tags, started, message);
    if (message.stopReason === "aborted") throw input.signal?.reason ?? new Error("The request was cancelled.");
    const call = message.content.find((part) => part.type === "toolCall" && part.name === input.answer.name);
    if (call?.type === "toolCall") return call.arguments as T;
    last = message.stopReason === "error" ? new Error(message.errorMessage ?? "The model call failed.") : new Error(`The model answered without ${input.answer.name}: ${message.content.map((part) => part.type === "text" ? part.text : part.type === "toolCall" ? `[${part.name}]` : "").join(" ").trim().slice(0, 300) || "(empty)"}`);
  }
  throw last;
}
