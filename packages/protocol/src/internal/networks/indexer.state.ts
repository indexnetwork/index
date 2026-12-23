import { field } from "../shared/agent/graph.state.js";

import type { DebugMetaAgent } from "../../protocol/core.js";

/**
 * Result of executing an assignment decision.
 * Returned from the assign node as a structured output alongside mutationResult.
 */
export interface AssignmentResult {
  networkId: string;
  assigned: boolean;
  success: boolean;
  error?: string;
}

/**
 * Intent Index Graph State.
 * Handles CRUD for the intent_networks junction table (linking intents to networks).
 *
 * ## Intent assignment policy
 *
 * There is none: a link exists because its owner asked for it, so the assign
 * node writes the row at score 1 with mode `manual_override`. No LLM call.
 *
 * Flow:
 * START → router → {
 *   create: assignNode → END
 *   read: readNode → END
 *   delete: unassignNode → END
 * }
 */
export const IntentNetworkGraphState = {
  // --- Core Inputs (from the caller) ---

  /** User performing the action. Always required. */
  userId: field<string>(),

  /** Target network for assign/read-by-network. */
  networkId: field<string | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  /** Target intent for assign/read-by-intent. */
  intentId: field<string | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  /** Operation mode. */
  operationMode: field<'create' | 'read' | 'delete'>({
    reducer: (curr, next) => next ?? curr,
    default: () => 'read' as const,
  }),

  // --- Intermediate State (populated by nodes during graph execution) ---

  /** Result of the assignment persistence operation. */
  assignmentResult: field<AssignmentResult | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),

  // --- Read Mode Controls ---

  /** For read-by-network: pass userId when listing one user's intents in a network. */
  queryUserId: field<string | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  // --- Outputs ---

  /** Output for read mode. */
  readResult: field<{
    links: Array<{
      intentId: string;
      networkId: string;
      intentTitle?: string;
      networkTitle?: string;
      userId?: string;
      userName?: string;
      createdAt?: Date;
      relevancyScore?: number | null;
    }>;
    count: number;
    mode: string;
    note?: string;
  } | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  /** Output for create/delete modes. */
  mutationResult: field<{
    success: boolean;
    message?: string;
    error?: string;
  } | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  /** Error message. */
  error: field<string | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),

  /** Timing records for each agent invocation within this graph run. */
  agentTimings: field<DebugMetaAgent[]>({
    reducer: (acc, val) => [...acc, ...val],
    default: () => [],
  }),
};
