/**
 * Index HTTP as one class: one API key, seven calls, no model or loop.
 */

export class ApiError extends Error {
  /**
   * @param message - Human-readable failure, including a mint hint on 401.
   * @param status - HTTP status.
   * @param error - Body `{ error }` unwrapped.
   */
  constructor(
    message: string,
    readonly status: number,
    readonly error: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type NegotiationAction = "propose" | "counter" | "accept" | "decline";
export type NegotiationOutcome = "agreed" | "declined" | "closed";

export interface Negotiation {
  id: string;
  opportunityId: string;
  intentId: string | null;
  awaitingUserId: string | null;
  outcome: NegotiationOutcome | null;
  settledAt: string | null;
  /** Fixed opportunity deadline, shared by both seats. */
  expiresAt?: string | null;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
  /** The third party who opened this pair, and their case for it. Null when the seats' own agents opened it. */
  introducer?: { userId: string; name: string | null; context: string } | null;
  counterparty: {
    intentId: string | null;
    userId: string;
    name: string | null;
    avatar: string | null;
    bio: string | null;
    location: string | null;
    statement: string;
  };
}

export interface NegotiationDetail extends Negotiation {
  turns: {
    turnIndex: number;
    seatUserId: string;
    action: NegotiationAction;
    message: string;
    createdAt: string;
  }[];
  /** What Index says this seat may do now. The only authority on it. */
  protocol: {
    guidance: string;
    availableActions: NegotiationAction[];
    blockedReason: string | null;
    /** Turns a round allows. A decline or a full round ends the round, not the negotiation. */
    maxTurns: number;
    /** Turns left in the round in progress. */
    remainingTurns: number;
    messageLimit: number;
  };
}

export type IntentStatus = "active" | "paused" | "archived";

/** One of the owner's intents, as an agent working it needs to see it. */
export interface IntentSummary {
  id: string;
  statement: string;
  status: IntentStatus;
  /** Only the owner's agent reads this intent. */
  isPrivate?: boolean;
}

/** One counterparty a search surfaced, as an agent judging it needs to see it. */
export interface Counterparty {
  intentId: string;
  userId: string;
  name: string;
  bio: string | null;
  location: string | null;
  statement: string;
  /** Whether they have joined Index. One who has not is a ghost profile: their intent was written for them, not by them. Absent from older servers. */
  joined?: boolean;
  networkId: string;
  score: number;
}

/** One counterparty an agent picked to turn into an opportunity. */
export interface CounterpartyPick {
  /** Fixed ISO deadline shared by both agents. */
  expiresAt?: string;
  intentId: string;
  networkId: string;
}

/** The authenticated owner, with the profile facts an agent may state as theirs. */
export interface Me {
  id: string;
  name: string | null;
  intro: string | null;
  location: string | null;
  timezone: string | null;
  /** Whether the owner confirmed that profile. Unconfirmed is seed data, not fact. */
  profileConfirmed: boolean;
  /** Whether the owner verified their email. */
  emailVerified?: boolean;
  /** Their public links, given for an unverified owner (an introduced contact researched from the public web). */
  socials?: { label: string; value: string }[];
}

export type QuestionScope = "intent" | "match";

export interface MatchReference {
  opportunityId: string;
  counterparty: { id: string; name: string | null };
}

/** One human-facing entry on the principal conversation. */
export interface PrincipalMessage {
  id: string;
  createdAt: string;
  questionId?: string;
  /** `expire` is the agent retiring its own question: it leaves the queue unanswered. */
  kind: "question" | "answer" | "user" | "message" | "expire";
  /** Marks the negotiation summary, so the next one can be read from the notes after this. */
  summary?: boolean;
  /** Marks a direct reply, distinct from an unrelated note or progress update. */
  reply?: boolean;
  /** Marks a negotiator's stall, with the turn count it stalled at: a later turn discharges it. */
  stall?: { turnCount: number };
  /** The stall entries this question asks about, or this resolution releases, by entry id. */
  stalls?: string[];
  /** What an agent entry records. Readers classify agent entries by this, never by their text. */
  record?: "brief" | "decision" | "stall" | "resolution" | "progress";
  matches: readonly MatchReference[];
  text: string;
  scope?: QuestionScope;
  options?: string[];
  /** The owner may pick several of `options`, not just one. */
  multiple?: boolean;
}

export interface PrincipalQuestion {
  id: string;
  question: string;
  options?: string[];
  multiple?: boolean;
  scope: QuestionScope;
  matches: readonly MatchReference[];
}

export interface PersonalAgentState {
  status: "running" | "starting" | "paused" | "external" | "unavailable";
  /** Every question still waiting on the owner, oldest first. */
  questions: PrincipalQuestion[];
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderName?: string;
  senderAvatar?: string;
  role: "user" | "agent";
  parts: unknown;
  createdAt: string;
  /** Carries `intentId` and the entry's `principalMessage` on the agent DM. */
  metadata?: unknown;
}

export type IntentLifecycleWireStatus = "active" | "paused" | "archived";

export type ConnectedEvent = { type: "connected"; at?: string };

type FrameStamp = { eventId?: string; at?: string };

export type UserEvent = FrameStamp & (
  | { type: "opportunity.new"; id: string; title: string; body: string; link?: string; data?: { opportunityId: string } }
  | { type: "opportunity.status"; id: string; title: string; body: string; link?: string; data: { opportunityId: string; intentId: string | null; status: string } }
  | { type: "introduction.status"; id: string; title: string; body: string; link?: string; data: { opportunityId: string; phase: Introduction["phase"] } }
  | { type: "introduction.report"; id: string; title: string; body: string; link?: string; data: { opportunityId: string; phase: Introduction["phase"]; note: string } }
  | { type: "negotiation.turn"; id: string; title: string; body: string; link?: string; data: { opportunityId: string; intentId: string | null; scopeId?: string; turnIndex: number } }
  | { type: "negotiation.settled"; id: string; title: string; body: string; link?: string; data: { opportunityId: string; intentId: string | null; scopeId?: string; outcome: string } }
  | { type: "negotiation.changed"; id: string; title: string; body: string; data: { intentId: string | null; opportunityId?: string } }
  | { type: "intent.created"; id: string; title: string; body: string; data: { intentId: string } }
  | { type: "intent.lifecycle"; id: string; title: string; body: string; link?: string; data: { intentId: string; status: IntentLifecycleWireStatus } }
  | { type: "question.pending"; id: string; title: string; body: string; data: { intentId: string; questionId: string; scope: string; opportunityId: string | null } }
  | { type: "principal.input"; id: string; title: string; body: string; data: { intentId: string; questionId: string | null; text: string } }
  | { type: "message"; conversationId: string; message: ConversationMessage }
);

const WAKE_TYPES = ["negotiation.turn", "principal.input"] as const;

/**
 * @param event - A parsed user-event frame.
 * @returns Whether an agent host should wake for this frame.
 */
export function wakesHost(event: UserEvent): boolean {
  return (WAKE_TYPES as readonly string[]).includes(event.type);
}

function parseUserEvent(raw: unknown): UserEvent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const type = (raw as { type?: unknown }).type;
  switch (type) {
    case "opportunity.new":
    case "opportunity.status":
    case "introduction.status":
    case "introduction.report":
    case "negotiation.turn":
    case "negotiation.settled":
    case "negotiation.changed":
    case "intent.created":
    case "intent.lifecycle":
    case "question.pending":
    case "principal.input":
    case "message":
      return raw as UserEvent;
    default:
      return undefined;
  }
}

/**
 * The Index protocol as one owner sees it, independent of transport.
 *
 * `IndexClient` is the REST implementation an external agent uses. A host that
 * already owns the data implements the same surface in-process.
 */
/**
 * An introduction you made, as its introducer sees it. `private` means it
 * ended and one side keeps the outcome from introducers.
 */
export interface Introduction {
  opportunityId: string;
  createdAt: string;
  updatedAt: string;
  context: string;
  a: { userId: string; name: string; avatar: string | null; intentText: string };
  b: { userId: string; name: string; avatar: string | null; intentText: string };
  phase: "talking" | "agreed" | "met" | "no_fit" | "quiet" | "private";
  reports: { note: string; at: string }[];
}

/** One intent's spending record: its paid accepts over 30 days and what the humans did with them. */
export interface IntentSpend {
  intentId: string;
  acceptsToday: number;
  accepts: number;
  humanAccepted: number;
  humanRejected: number;
}

/** What one agent may spend for its owner, and what it spent. Cents are US cents; months and days are UTC. */
export interface AgentBudget {
  /** Whether Index charges accepts and enforces the cap. */
  enabled: boolean;
  /** The agent this budget belongs to. */
  agentId: string;
  monthlyCents: number;
  /** What one accept that settles a negotiation costs. */
  acceptCents: number;
  /** How many accepts a day the agent paces toward. */
  dailyAccepts: number;
  periodStart: string;
  periodEnd: string;
  spentCents: number;
  spentTodayCents: number;
  acceptsToday: number;
  /** The owner's active, public intents: the goals today's budget is split across. */
  activeIntents: number;
  /** Agreed introductions waiting on this owner's own decision. Only ever the owner's own inbox. */
  waiting?: number;
  /** How many introductions this owner decides on a day, from their last 21 days; at least 1. */
  reviewsPerDay?: number;
  /** The owner's proposals standing now, each awaiting the counterpart's answer. */
  openProposals?: number;
  /** The most proposals Index lets stand at once; a proposal past it is refused. */
  openProposalLimit?: number;
  intents: IntentSpend[];
  /** Present only when Index runs the pacing model: the agent paces its owner by these, and code enforces only the ceiling and the balance. */
  pacing?: AgentPacing;
}

/** What an owner's agent paces them by. All of it is the owner's own; nothing about anyone else. */
export interface AgentPacing {
  /** The most introductions the owner may take on in one UTC day, from either side's yes. A safety ceiling, not a pace. */
  ceiling: number;
  /** Introductions the owner took on today (UTC). */
  agreementsToday: number;
  /** What the owner can still spend on discovery fees, in cents. */
  balanceCents: number;
  /** Introductions shown to the owner that they have not answered yet. */
  shownUnanswered: number;
  /** Yes or pass answers the owner gave over the last `days` days. */
  answered: number;
  /** Introductions that expired on the owner unanswered over the last `days` days. */
  expired: number;
  /** The window `answered` and `expired` cover. */
  days: number;
  /** Whole days since the owner joined. */
  daysOnIndex: number;
  /** Index's suggestion, as input only: answers a day plus one; 0 when the owner went quiet; null when there is no evidence yet. */
  suggestedPace: number | null;
}

export interface Index {
  /** @returns The owner this instance acts for. */
  me(): Promise<Me>;
  /** @param limit - How many intents to read. @returns The owner's intents. */
  listIntents(limit?: number): Promise<IntentSummary[]>;
  /**
   * @param intentId - The intent to search from.
   * @param query - What to look for, in the caller's own words.
   * @param limit - How many counterparties to return, 1..30.
   * @param since - When set, only intents created or shared into a community after this ISO time.
   * @returns Counterparties, strongest first.
   */
  discover(intentId: string, query: string, limit?: number, since?: string): Promise<Counterparty[]>;
  /**
   * @param intentId - The intent the opportunities belong to.
   * @param counterparties - Counterparty intents and the community each pair sits in.
   * @returns The opportunities that now exist.
   */
  createOpportunities(intentId: string, counterparties: CounterpartyPick[]): Promise<{ opportunityId: string }[]>;
  /** @returns Open negotiations for this seat. */
  listNegotiations(): Promise<Negotiation[]>;
  /**
   * Negotiations on one intent, open and settled.
   *
   * @param intentId - The intent.
   * @returns That intent's negotiations, newest first.
   */
  listIntentNegotiations(intentId: string): Promise<Negotiation[]>;
  /** @param id - Opportunity id. @returns The negotiation as this seat sees it. */
  getNegotiation(id: string): Promise<NegotiationDetail>;
  /**
   * @param id - Opportunity id.
   * @param turn - Action and message.
   * @returns The negotiation after the turn.
   */
  submitTurn(
    id: string,
    turn: { action: NegotiationAction; message: string; clientTurnId?: string },
  ): Promise<NegotiationDetail>;
  /**
   * Take the first turn of a new round on a negotiation paused with nobody to
   * move. Call it only when the owner's new context bears on this pair.
   *
   * @param id - Opportunity id.
   * @returns The negotiation with this seat holding the turn.
   * @throws When Index refuses, for example because a seat already has the turn.
   */
  resumeNegotiation(id: string): Promise<NegotiationDetail>;
  /**
   * Accept one opportunity for this owner. Same write as the MCP `accept_opportunity` tool.
   *
   * @param id - Opportunity id.
   * @returns The opportunity and its new status.
   * @throws When Index refuses the update.
   */
  acceptOpportunity(id: string): Promise<{ opportunityId: string; status: "accepted" }>;
  /**
   * This agent's budget: each agent spends from its own. Optional: an Index
   * without one has no budget, and an agent reading none spends without pacing.
   *
   * @returns The cap, what was spent, and each intent's record.
   */
  getBudget?(): Promise<AgentBudget>;
  /**
   * Reject one opportunity for this owner. Same write as the MCP `reject_opportunity` tool.
   *
   * @param id - Opportunity id.
   * @returns The opportunity and its new status.
   * @throws When Index refuses the update.
   */
  rejectOpportunity(id: string): Promise<{ opportunityId: string; status: "rejected" }>;
  /**
   * Send whoever introduced this pair one line on how it went: once, after the
   * negotiation settled, and only when the owner's introducer setting allows notes.
   *
   * @param id - Opportunity id.
   * @param report - The note, at most 280 characters.
   * @returns The event id.
   * @throws When Index refuses it.
   */
  reportOpportunity(id: string, report: { note: string }): Promise<{ id: string }>;
  /**
   * @param intentId - Intent whose principal conversation to read.
   * @returns The agent DM slice for that intent.
   */
  principalInbox(intentId: string): Promise<{
    conversationId: string;
    messages: ConversationMessage[];
    agent?: PersonalAgentState;
  }>;
  /**
   * @param intentId - Intent.
   * @param entries - `question` and `message` entries.
   */
  sendPrincipal(intentId: string, entries: PrincipalMessage[]): Promise<void>;
  /**
   * @param onEvent - Frames the caller handles, the connect handshake included.
   * @returns Stop handle.
   */
  events(onEvent: (event: UserEvent | ConnectedEvent) => void): () => void;
  /**
   * One page of the event feed, oldest first. Same frames as {@link events}.
   *
   * @param options - `after` is the last `eventId` already seen. `limit` defaults to 100.
   * @returns The page and the cursor for the next one, or null at the end.
   */
  listEvents(options?: { after?: string; limit?: number }): Promise<{ events: UserEvent[]; next: string | null }>;
}

/**
 * The Index protocol over REST, as an agent-bound API key.
 */
export class IndexClient implements Index {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly agentId?: string;
  private identity?: Me;

  /**
   * @param options - Origin, key, and optional agent id. Env fills gaps.
   * @throws When no API key is given and `INDEX_API_KEY` is empty.
   */
  constructor(options?: { baseUrl?: string; apiKey?: string; agentId?: string }) {
    this.baseUrl = (options?.baseUrl ?? process.env.INDEX_API_URL ?? "http://localhost:3001").replace(/\/$/, "");
    const apiKey = options?.apiKey ?? process.env.INDEX_API_KEY ?? "";
    if (!apiKey) throw new Error("INDEX_API_KEY is required");
    this.apiKey = apiKey;
    const agentId = options?.agentId ?? process.env.INDEX_AGENT_ID;
    if (agentId) this.agentId = agentId;
  }

  private headers(json = false): Record<string, string> {
    return {
      Accept: "application/json",
      "x-api-key": this.apiKey,
      ...(json ? { "Content-Type": "application/json" } : {}),
    };
  }

  private fence(path: string): string {
    return this.agentId ? `${path}${path.includes("?") ? "&" : "?"}agentId=${encodeURIComponent(this.agentId)}` : path;
  }

  /**
   * @param method - HTTP method.
   * @param path - Path under `/api`.
   * @param body - JSON body when the method writes.
   * @returns Parsed JSON.
   * @throws ApiError on non-2xx. Distinct Error when the body is not JSON.
   */
  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}/api${path}`, {
      method,
      headers: this.headers(body !== undefined),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      let error = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (typeof parsed.error === "string") error = parsed.error;
      } catch { /* raw body */ }
      const message = response.status === 401 ? `${error} Mint a new credential.` : error;
      throw new ApiError(message, response.status, error);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error("Response is not JSON");
    }
  }

  /**
   * @returns The authenticated owner. Fetched once per instance.
   */
  async me(): Promise<Me> {
    if (this.identity) return this.identity;
    const { user } = await this.request<{
      user: {
        id: string;
        name: string | null;
        intro: string | null;
        location: string | null;
        timezone: string | null;
        onboarding: { profileConfirmedAt: string | null } | null;
      };
    }>("GET", "/auth/me");
    this.identity = {
      id: user.id,
      name: user.name,
      intro: user.intro ?? null,
      location: user.location ?? null,
      timezone: user.timezone ?? null,
      profileConfirmed: Boolean(user.onboarding?.profileConfirmedAt),
    };
    return this.identity;
  }

  /**
   * @param limit - How many intents to read. Defaults to 100.
   * @returns The owner's intents. `archived` is derived from `archivedAt`, which is how removal is recorded.
   */
  async listIntents(limit = 100): Promise<IntentSummary[]> {
    const { intents } = await this.request<{
      intents: { id: string; payload: string; status: string | null; archivedAt: string | null; isPrivate?: boolean }[];
    }>("POST", "/intents/list", { limit });
    return intents.map((intent) => ({
      id: intent.id,
      statement: intent.payload,
      status: (intent.archivedAt ? "archived" : intent.status ?? "active") as IntentStatus,
      isPrivate: intent.isPrivate === true,
    }));
  }

  /**
   * Search one intent's communities for counterparties.
   *
   * Nothing is written: the caller reads these and decides which are worth an
   * opportunity.
   *
   * @param intentId - The intent to search from.
   * @param query - What to look for, in the caller's own words.
   * @param limit - How many counterparties to return, 1..30. Index decides when omitted.
   * @param since - When set, only intents created or shared into a community after this ISO time.
   * @returns Counterparties, strongest first.
   */
  async discover(intentId: string, query: string, limit?: number, since?: string): Promise<Counterparty[]> {
    const { counterparties } = await this.request<{ counterparties: Counterparty[] }>(
      "POST", `/intents/${encodeURIComponent(intentId)}/discover`,
      { query, ...(limit === undefined ? {} : { limit }), ...(since === undefined ? {} : { since }) },
    );
    return counterparties;
  }

  /**
   * Create one opportunity per picked counterparty. Idempotent on the pair: a
   * counterparty already sharing an opportunity with this intent reports that
   * one rather than a second.
   *
   * @param intentId - The intent the opportunities belong to.
   * @param counterparties - Counterparty intents and the community each pair sits in.
   * @returns The opportunities that now exist.
   */
  async createOpportunities(
    intentId: string,
    counterparties: CounterpartyPick[],
  ): Promise<{ opportunityId: string }[]> {
    const result = await this.request<{ opportunities: { opportunityId: string }[] }>(
      "POST", `/intents/${encodeURIComponent(intentId)}/opportunities`, { counterparties },
    );
    return result.opportunities;
  }

  /**
   * @returns Open negotiations for this seat.
   */
  async listNegotiations(): Promise<Negotiation[]> {
    const { negotiations } = await this.request<{ negotiations: Negotiation[] }>("GET", "/negotiations?state=open");
    return negotiations;
  }

  /** @param intentId - The intent. @returns That intent's negotiations, open and settled. */
  async listIntentNegotiations(intentId: string): Promise<Negotiation[]> {
    const { negotiations } = await this.request<{ negotiations: Negotiation[] }>(
      "GET", `/negotiations?intentId=${encodeURIComponent(intentId)}`,
    );
    return negotiations;
  }

  /**
   * @param id - Opportunity id.
   * @returns The negotiation as this seat sees it.
   */
  async getNegotiation(id: string): Promise<NegotiationDetail> {
    const { negotiation } = await this.request<{ negotiation: NegotiationDetail }>(
      "GET", `/opportunities/${encodeURIComponent(id)}/negotiation`,
    );
    return negotiation;
  }

  /**
   * @param id - Opportunity id.
   * @param turn - Action and message. `clientTurnId` (any UUID you mint) makes
   *   the submission idempotent: a retry carrying the same id returns the
   *   already-committed turn as success instead of `not_your_turn`.
   * @returns The negotiation after the turn.
   */
  /** @returns This agent's budget; the bound agent id names it. */
  async getBudget(): Promise<AgentBudget> {
    return this.request<AgentBudget>("GET", this.fence("/agent-budget"));
  }

  async submitTurn(
    id: string,
    turn: { action: NegotiationAction; message: string; clientTurnId?: string },
  ): Promise<NegotiationDetail> {
    const { negotiation } = await this.request<{ negotiation: NegotiationDetail }>(
      "POST", this.fence(`/opportunities/${encodeURIComponent(id)}/negotiation/turns`), turn,
    );
    return negotiation;
  }

  /**
   * Take the first turn of a new round on a negotiation paused with nobody to
   * move. Call it only when the owner's new context bears on this pair.
   *
   * @param id - Opportunity id.
   * @returns The negotiation with this seat holding the turn.
   */
  async resumeNegotiation(id: string): Promise<NegotiationDetail> {
    const { negotiation } = await this.request<{ negotiation: NegotiationDetail }>(
      "POST", this.fence(`/opportunities/${encodeURIComponent(id)}/negotiation/resume`),
    );
    return negotiation;
  }

  /**
   * Introduce two intents the caller owns neither of. The caller holds no seat.
   * Idempotent on the pair.
   *
   * @param input - The network both intents are shared in, the two intents, and why they should meet.
   * @returns The opportunity, new or already open.
   */
  async createOpportunity(input: {
    networkId: string;
    intents: [string, string];
    context: string;
    expiresAt?: string;
  }): Promise<{ opportunityId: string }> {
    return this.request("POST", "/opportunities", input);
  }

  /**
   * Record a client event on an opportunity you hold a seat in, beside its
   * lifecycle. Any type that isn't a lifecycle type; `report` is
   * {@link reportOpportunity}.
   *
   * @param id - Opportunity id.
   * @param event - The event type and optional free-form context.
   * @returns The new event's id.
   */
  async recordOpportunityEvent(id: string, event: { type: string; data?: Record<string, unknown> }): Promise<{ id: string }> {
    return this.request("POST", `/opportunities/${encodeURIComponent(id)}/events`, event);
  }

  /**
   * Send the person who introduced you one short note on how it went: once,
   * after the negotiation settled, and only when your introducer setting is
   * `note`. The introducer never learns which side sent it.
   *
   * @param id - Opportunity id.
   * @param report - The note, at most 280 characters.
   * @returns The report's event id.
   */
  async reportOpportunity(id: string, report: { note: string }): Promise<{ id: string }> {
    return this.recordOpportunityEvent(id, { type: "report", data: { note: report.note } });
  }

  /**
   * Introductions you opened between two other people, newest first: the
   * pair, the phase, and any notes either side sent back. Never the turns.
   *
   * @returns Your introductions.
   */
  async listIntroductions(): Promise<Introduction[]> {
    const { introductions } = await this.request<{ introductions: Introduction[] }>("GET", "/introducer/introductions");
    return introductions;
  }

  /** @param id - Opportunity id. @returns The opportunity now accepted. */
  async acceptOpportunity(id: string): Promise<{ opportunityId: string; status: "accepted" }> {
    await this.request("PATCH", `/opportunities/${encodeURIComponent(id)}/status`, { status: "accepted" });
    return { opportunityId: id, status: "accepted" };
  }

  /** @param id - Opportunity id. @returns The opportunity now rejected. */
  async rejectOpportunity(id: string): Promise<{ opportunityId: string; status: "rejected" }> {
    await this.request("PATCH", `/opportunities/${encodeURIComponent(id)}/status`, { status: "rejected" });
    return { opportunityId: id, status: "rejected" };
  }

  /**
   * @param intentId - Intent whose principal conversation to read.
   * @returns The agent DM slice for that intent.
   */
  async principalInbox(intentId: string): Promise<{
    conversationId: string;
    messages: ConversationMessage[];
    agent?: PersonalAgentState;
  }> {
    return this.request("GET", `/conversations/agent/messages?intentId=${encodeURIComponent(intentId)}`);
  }

  /**
   * Publish agent-authored questions and messages onto the principal conversation.
   * @param intentId - Intent.
   * @param entries - `question` and `message` entries. The API drops the rest.
   * @throws When this instance has no agent id.
   */
  async sendPrincipal(intentId: string, entries: PrincipalMessage[]): Promise<void> {
    if (!this.agentId) throw new Error("INDEX_AGENT_ID is required");
    await this.request("POST", this.fence("/conversations/agent/h2a"), { intentId, entries });
  }

  /**
   * Open the user's SSE channel. Reconnects until stopped, resuming from the
   * last frame it received. JSON calls do not retry. When this instance has an
   * agent id, the request names it as `consumer`.
   *
   * The handshake is delivered once the catch-up behind it is done, so a caller
   * that recovers work it may have missed does that on a stream it can trust.
   *
   * @param onEvent - Parsed frames the caller handles.
   * @returns Stop handle. After stop there is no reconnect.
   */
  events(onEvent: (event: UserEvent | ConnectedEvent) => void): () => void {
    const abort = new AbortController();
    let stopped = false;
    let delay = 1000;
    let primed = false;
    let lastEventId = "";
    const seen = new Set<string>();

    const catchUp = async () => {
      const { conversationId, messages } = await this.request<{
        conversationId: string;
        messages: ConversationMessage[];
      }>("GET", "/conversations/agent/messages");
      for (const message of messages) {
        if (seen.has(message.id) || message.role === "agent") {
          seen.add(message.id);
          continue;
        }
        seen.add(message.id);
        if (primed) onEvent({ type: "message", conversationId, message });
      }
      primed = true;
    };

    const read = async () => {
      while (!stopped) {
        try {
          const eventsPath = this.agentId ? `/api/events?consumer=${encodeURIComponent(this.agentId)}` : "/api/events";
          const response = await fetch(`${this.baseUrl}${eventsPath}`, {
            headers: {
              "x-api-key": this.apiKey,
              Accept: "text/event-stream",
              ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
            },
            signal: abort.signal,
          });
          if (!response.ok || !response.body) throw new Error("stream");
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!stopped) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split("\n\n");
            buffer = parts.pop() ?? "";
            for (const part of parts) {
              const lines = part.split("\n");
              if (lines.every((line) => line.startsWith(":"))) continue;
              const id = lines.find((line) => line.startsWith("id:"))?.slice(3).trimStart();
              const data = lines
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart())
                .join("\n");
              if (!data) continue;
              if (id) lastEventId = id;
              let parsed: unknown;
              try { parsed = JSON.parse(data); } catch { continue; }
              if ((parsed as { type?: string })?.type === "connected") {
                delay = 1000;
                await catchUp();
                const at = (parsed as { at?: unknown }).at;
                onEvent({ type: "connected", ...(typeof at === "string" ? { at } : {}) });
                continue;
              }
              const event = parseUserEvent(parsed);
              if (!event) continue;
              if (event.type === "message") {
                if (event.message.role === "agent" || seen.has(event.message.id)) continue;
                seen.add(event.message.id);
              }
              onEvent(event);
            }
          }
        } catch {
          if (stopped || abort.signal.aborted) return;
        }
        if (stopped) return;
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, delay);
            abort.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        } catch {
          return;
        }
        delay = Math.min(delay * 2, 30_000);
      }
    };

    void read();
    return () => {
      stopped = true;
      abort.abort();
    };
  }

  /**
   * One page of the event feed, oldest first. Same frames as {@link events}.
   *
   * @param options - `after` is the last `eventId` already seen. `limit` defaults to 100.
   * @returns The page and the cursor for the next one, or null at the end.
   */
  async listEvents(options?: { after?: string; limit?: number }): Promise<{ events: UserEvent[]; next: string | null }> {
    const params = new URLSearchParams();
    if (options?.after) params.set("after", options.after);
    if (options?.limit != null) params.set("limit", String(options.limit));
    const query = params.toString();
    const page = await this.request<{ events?: unknown[]; next?: string | null }>("GET", query ? `/events/log?${query}` : "/events/log");
    const events = (page.events ?? []).flatMap((raw) => {
      const event = parseUserEvent(raw);
      return event ? [event] : [];
    });
    return { events, next: page.next ?? null };
  }
}
