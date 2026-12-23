import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel, type LanguageModel } from "ai";

// The AI SDK model for the API's one-off calls (personal agent, introducer, wrapped). The
// hosted negotiator runs on pi-ai through `@indexnetwork/agent` instead.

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

/** The model capability the caller supplies: any AI SDK language model. */
export type Model = LanguageModel;

export interface ModelClientOptions {
  apiKey?: string;
  /** One to three ordered OpenRouter models. Replaces the defaults. */
  models?: readonly string[];
  /** Sent on every request, e.g. `HTTP-Referer` and `X-Title` so OpenRouter attributes spend to this caller. */
  headers?: Record<string, string>;
  /**
   * Route only to providers that keep no prompts or answers and never train
   * on them (OpenRouter's zero data retention). Required wherever a prompt
   * carries Google user data.
   */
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
  const model = createOpenRouter({ apiKey, ...(options.headers ? { headers: options.headers } : {}) }).chat(models[0]!, { models, reasoning: REASONING, usage: { include: true }, provider: {
    require_parameters: true,
    ...(options.zeroRetention ? { zdr: true, data_collection: "deny" as const } : {}),
  } });
  return wrapLanguageModel({ model, middleware: usageLog(options.headers?.["X-Title"] ?? "unnamed") });
}

/** What one call cost, as OpenRouter reports it. */
interface CallUsage {
  inputTokens?: { total?: number; cacheRead?: number };
  outputTokens?: { total?: number };
}

/**
 * One `[llm]` log line per model call: who called, which model answered, the
 * tokens and OpenRouter's cost. Railway keeps stdout, so spend can be traced
 * to the feature behind it without a dashboard.
 */
/** Which owner, intent and operation a call ran for, as the run told OpenRouter (see loop.ts). */
type Who = { user?: string; intent?: string; op?: string };

function whoOf(providerOptions: unknown): Who {
  const openrouter = (providerOptions as { openrouter?: { user?: unknown; session_id?: unknown; trace?: { generation_name?: unknown } } } | undefined)?.openrouter;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return { user: text(openrouter?.user), intent: text(openrouter?.session_id), op: text(openrouter?.trace?.generation_name) };
}

function usageLog(caller: string): Parameters<typeof wrapLanguageModel>[0]["middleware"] {
  const write = (started: number, who: Who, modelId: string | undefined, usage: CallUsage | undefined, metadata: unknown, error?: unknown) => {
    const openrouter = (metadata as { openrouter?: { provider?: string; usage?: { cost?: number } } } | undefined)?.openrouter;
    // eslint-disable-next-line no-console -- one stdout line per call, read from Railway logs
    console.info(`[llm] ${JSON.stringify({
      caller,
      ...who,
      model: modelId,
      provider: openrouter?.provider,
      in: usage?.inputTokens?.total,
      cached: usage?.inputTokens?.cacheRead,
      out: usage?.outputTokens?.total,
      cost: openrouter?.usage?.cost,
      ms: Date.now() - started,
      ...(error ? { error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) } : {}),
    })}`);
  };
  return {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate, params }) => {
      const started = Date.now();
      const who = whoOf(params.providerOptions);
      try {
        const result = await doGenerate();
        write(started, who, result.response?.modelId, result.usage, result.providerMetadata);
        return result;
      } catch (error) {
        write(started, who, undefined, undefined, undefined, error);
        throw error;
      }
    },
    wrapStream: async ({ doStream, params }) => {
      const started = Date.now();
      const who = whoOf(params.providerOptions);
      const result = await doStream();
      let modelId: string | undefined;
      const stream = result.stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if (part.type === "response-metadata") modelId = part.modelId ?? modelId;
          if (part.type === "finish") write(started, who, modelId, part.usage, part.providerMetadata);
          if (part.type === "error") write(started, who, modelId, undefined, undefined, part.error);
          controller.enqueue(part);
        },
      }));
      return { ...result, stream };
    },
  };
}
