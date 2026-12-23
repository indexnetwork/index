/**
 * Intent graph: prepare/create, or explicitly read, update, archive, and transition.
 *
 * Every node is a top-level function in a sibling module, taking the graph
 * state and an explicit {@link IntentGraphDeps}. This file composes the
 * dependency bag and wires the edges — nothing else.
 */

import { applyUpdate, outputOf, startState, type GraphRunner } from "../../shared/agent/graph.state.js";
import { ExplicitIntentInferrer } from "../intent.inferrer.js";
import { SemanticVerifier } from "../intent.verifier.js";
import { IntentPreparer } from "../intent.preparer.js";
import type { IntentGraphDatabase } from "../../../platform/database.js";
import type { EmbeddingGenerator } from "../../../platform/discovery/embedder.js";
import type { IntentFollowUp } from "../../../platform/runtime/follow-up.js";
import { IntentGraphState } from "./intent.graph.state.js";
import { logger, type IntentGraphDeps, type IntentState } from "./intent.graph.shared.js";
import { inferenceNode, preparationNode, prepNode } from "./intent.graph.infer.js";
import { reconciliationNode, verificationNode } from "./intent.graph.reconcile.js";
import { executorNode, queryNode } from "./intent.graph.execute.js";

export { buildExplicitUpdateActions, enforceIntentActionBoundary, isExplicitUpdateRequest } from "./intent.graph.shared.js";
export type { IntentGraphDeps, IntentState } from "./intent.graph.shared.js";

export class IntentGraphFactory {
  /** Resolved dependency bag shared by every node. */
  public readonly deps: IntentGraphDeps;

  constructor(
    database: IntentGraphDatabase,
    embedder?: EmbeddingGenerator,
    intentFollowUp?: IntentFollowUp,
    agents?: {
      inferrer?: Pick<ExplicitIntentInferrer, 'invoke'>;
      verifier?: Pick<SemanticVerifier, 'invoke'>;
    },
  ) {
    this.deps = {
      database,
      embedder,
      intentFollowUp,
      inferrer: agents?.inferrer ?? new ExplicitIntentInferrer(),
      verifier: agents?.verifier ?? new SemanticVerifier(),
      preparer: new IntentPreparer(agents?.verifier),
    };
  }

  public createGraph(): GraphRunner<typeof IntentGraphState> {
    const deps = this.deps;
    const fields = IntentGraphState;

    // The graph routes on the shape of its input (see intent.graph.state.ts):
    // - READ:      no content/target → prep → query → END (no LLM calls)
    // - CREATE:    inputContent only → prep → preparation → executor → END
    // - UPDATE:    inputContent + targetIntentIds → prep → inference → verification → reconciler → executor
    // - ARCHIVE:   targetIntentIds + archive → prep → reconciler → executor → END (no LLM)
    // - TRANSITION: targetIntentIds + status → prep → reconciler → executor → END (no LLM)
    return {
      invoke: async (input) => {
        let state = applyUpdate(fields, startState(fields), input);
        const run = async (node: (state: IntentState) => Promise<object | null | undefined> | object) => {
          state = applyUpdate(fields, state, await node({ ...state }));
        };

        await run((current) => prepNode(current, deps));

        // Create prepares once; update infers; read/archive/status need no models.
        const route = afterPrepRoute(state);
        if (route === 'query') {
          // Query (read mode) always ends
          await run((current) => queryNode(current, deps));
        } else if (route === 'prepareCreation') {
          await run((current) => preparationNode(current, deps));
          await run((current) => executorNode(current, deps));
        } else if (route === 'inference') {
          await run((current) => inferenceNode(current, deps));
          // After inference: decide if we need verification (skip if no intents)
          if (shouldRunVerification(state) === 'verification') {
            await run((current) => verificationNode(current, deps));
          }
          // Reconciliation always goes to executor, and the executor is always the end
          await run((current) => reconciliationNode(current));
          await run((current) => executorNode(current, deps));
        } else if (route === 'reconciler') {
          await run((current) => reconciliationNode(current));
          await run((current) => executorNode(current, deps));
        }
        return outputOf(state);
      },
    };
  }
}

    /**
     * After prep: an invalid input shape or a failed precondition ends the
     * graph; a fully-empty input is a read; archive/status skip straight to
     * the reconciler (no LLM); otherwise the content path infers.
     */
export function afterPrepRoute(state: IntentState): string {
  if (state.error) {
    logger.warn('Prep failed with error, short-circuiting to END', { error: state.error });
    return '__end__';
  }
  const hasContent = state.inputContent !== undefined;
  const hasArchive = state.archive === true;
  const hasStatus = state.status !== undefined;

  if (!hasContent && !hasArchive && !hasStatus) {
    logger.verbose('No content/target - routing to query (read fast path)');
    return 'query';
  }
  if (hasArchive || hasStatus) {
    logger.verbose('Deterministic route (archive/status) - skipping inference');
    return 'reconciler';
  }
  if (!state.targetIntentIds?.length) return 'prepareCreation';
  logger.verbose('Explicit update - running inference');
  return 'inference';
}

    /**
     * Determines if verification should run. Skipped when inference produced
     * no candidates: the (empty) reconciler pass still runs so the graph
     * reports "nothing to do" consistently.
     */
export function shouldRunVerification(state: IntentState): string {
  if (state.inferredIntents.length === 0) {
    logger.verbose('No intents to verify - skipping verification, routing to reconciliation');
    return 'reconciler';
  }
  return 'verification';
}
