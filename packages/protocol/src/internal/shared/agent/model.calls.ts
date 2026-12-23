import { protocolLogger } from "../observability/protocol.logger.js";

const usageLogger = protocolLogger("ModelUsage");

/** One model call: who it ran for, which model answered, tokens, OpenRouter's cost in USD, and how long it took. */
export interface ModelCall {
  /** Which protocol agent made the call, e.g. "protocol/intentVerifier". */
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

/**
 * One "llm call" log line per model call, named by its agent, with the same
 * fields as the hosted agent's `[llm]` line: Railway keeps stdout, so spend
 * can be traced to the agent behind it without a dashboard. Every listener
 * hears the same record.
 */
export function emitModelCall(call: ModelCall): void {
  usageLogger.info(call.error ? "llm call failed" : "llm call", { ...call });
  for (const listener of callListeners) {
    try { listener(call); } catch { /* a listener never breaks a call */ }
  }
}
