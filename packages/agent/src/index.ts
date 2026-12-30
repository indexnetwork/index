// An intent agent: it works one intent and reports to its owner's personal agent. `briefIfMissing` gives a new opportunity the standing
// state a negotiator needs; `wake` is the think pass over one intent;
// `negotiate` acts on one opportunity from its brief alone and can never
// wake its principal's agent; `summarize` writes one note about the talks
// once the negotiations this seat opened since the last note have all left
// their opening turn. All are stateless: the caller passes
// what it read in and persists what comes back. Searching and opening
// opportunities are the exception — the model triggers those mid-loop, so
// `wake` calls Index itself.
export { briefIfMissing, screens } from "./brief.ts";
export type { Screen } from "./brief.ts";
export { wake } from "./wake.ts";
export { negotiate } from "./negotiate.ts";
export { summarize } from "./summary.ts";
export { report } from "./report.ts";

// One run each, against whatever implements Index: read what the run needs,
// call it, publish what it produced.
export { closeInitiation, encodeActions, expireUnanswered, owedWork, readConversation, runMorning, runNegotiate, runReport, runWake } from "./host.ts";
export { unansweredPrincipalMessage } from "./wake.ts";
export { uuidFromKey } from "./ids.ts";
export type { NegotiateHook, Runtime } from "./host.ts";

export { answerWith, createModel, emitModelCall, logCall, onModelCall, streamFor, toPiModel } from "./model.ts";
// The agent budget: pace a monthly budget and judge each accept against it.
export { createBudgetGate, createBudgetPlanner, createSpendGate, isPaidTurn, memoryQueue, QUEUE_MORNINGS } from "./budget/gate.ts";
export type { BudgetGateOptions, BudgetPlanner, QueuedTurn, QueueStore } from "./budget/gate.ts";
export { pace, inboxFull, proposalsFull, verdictFor, FLOOR, STRETCH_BAR, CEILING, INBOX_DAYS } from "./budget/pace.ts";
export type { Pace, Verdict } from "./budget/pace.ts";
// The pacing model: the personal agent decides when an accept goes out, from the owner's engagement.
export { createPacer, memoryWaiting, STARTING_MEMORY } from "./budget/pacer.ts";
export type { Pacer, PacerOptions, WaitingStore, WaitingTurn } from "./budget/pacer.ts";
export { createDecide, decideWith } from "./decide.ts";
export type { Decide, DecideClientOptions } from "./decide.ts";
export type { CallTags, Model, ModelCall, ModelClientOptions, RequestOptions, ToolAnswer } from "./model.ts";

export type {
  BriefInput,
  ConversationEntry,
  Decision,
  Intent,
  NegotiateInput,
  NegotiateResult,
  NegotiateRun,
  NegotiationAction,
  Opportunity,
  Stall,
  StandingStall,
  Turn,
  User,
  WakeAction,
  WakeInput,
  WakeResult,
} from "./types.ts";
