export {
  ApiError,
  IndexClient,
  wakesHost,
} from "./client.ts";
export type {
  AgentBudget,
  AgentPacing,
  ConnectedEvent,
  ConversationMessage,
  Counterparty,
  CounterpartyPick,
  Index,
  IntentLifecycleWireStatus,
  IntentSpend,
  IntentStatus,
  IntentSummary,
  Introduction,
  MatchReference,
  Me,
  Negotiation,
  NegotiationAction,
  NegotiationDetail,
  NegotiationOutcome,
  PersonalAgentState,
  PrincipalMessage,
  PrincipalQuestion,
  QuestionScope,
  UserEvent,
} from "./client.ts";

export { negotiationScope, opportunityFromScope } from "./negotiation-scope.js";
