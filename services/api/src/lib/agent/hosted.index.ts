/**
 * Index for one owner, answered from this process.
 *
 * `@indexnetwork/agent` is written against `Index` and knows nothing else:
 * an external runner reaches it over HTTP with an agent-bound key, and the
 * hosted seat reaches the same protocol through the services that key would
 * have called. The owner is fixed at construction, where the key's identity
 * would otherwise stand.
 */
import type { AgentBudget, ConnectedEvent, ConversationMessage, Counterparty, CounterpartyPick, Index, IntentStatus, IntentSummary, Me, Negotiation, NegotiationAction, NegotiationDetail, PrincipalMessage, UserEvent } from '@indexnetwork/client';

import { ConversationDatabaseAdapter } from '../../adapters/conversation.database.adapter';
import { readUserEventPage } from '../user-events';
import { UserDatabaseAdapter } from '../../adapters/user.database.adapter';
import { ConversationService } from '../../services/conversation.service';
import { intentService } from '../../services/intent.service';
import { introducerService } from '../../services/introducer.service';
import { agentBudgetService, HOSTED_AGENT_ID } from '../../services/agent-budget.service';
import { negotiationService, type NegotiationDetail as StoredNegotiation, type NegotiationView } from '../../services/negotiation.service';
import { opportunityService } from '../../services/opportunity.service';

/** How many of the owner's intents one read covers, matching the HTTP default. */
const INTENT_LIMIT = 100;

/** One agent DM row as the database holds it. */
type StoredMessage = Awaited<ReturnType<ConversationDatabaseAdapter['getMessages']>>[number];

/**
 * @param negotiation - One negotiation as the seat owner sees it.
 * @returns The same record with timestamps on the wire's ISO form.
 */
function toNegotiation(negotiation: NegotiationView): Negotiation {
  return {
    id: negotiation.id,
    opportunityId: negotiation.opportunityId,
    intentId: negotiation.intentId,
    awaitingUserId: negotiation.awaitingUserId,
    outcome: negotiation.outcome,
    settledAt: negotiation.settledAt?.toISOString() ?? null,
    turnCount: negotiation.turnCount,
    createdAt: negotiation.createdAt.toISOString(),
    updatedAt: negotiation.updatedAt.toISOString(),
    introducer: negotiation.introducer,
    counterparty: negotiation.counterparty,
  };
}

/**
 * @param negotiation - One negotiation with its turn log.
 * @returns The detail record as the wire declares it.
 */
function toNegotiationDetail(negotiation: StoredNegotiation): NegotiationDetail {
  return {
    ...toNegotiation(negotiation),
    turns: negotiation.turns.map((turn) => ({
      turnIndex: turn.turnIndex,
      seatUserId: turn.seatUserId,
      action: turn.action,
      message: turn.message,
      createdAt: turn.createdAt.toISOString(),
    })),
    protocol: negotiation.protocol,
  };
}

/**
 * Over HTTP these rows are serialized as JSON, which is the only reason their
 * timestamps are strings.
 *
 * @param message - One stored agent DM row.
 * @returns That row as the wire carries it.
 */
function toConversationMessage(message: StoredMessage): ConversationMessage {
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderId,
    role: message.role,
    parts: message.parts,
    createdAt: message.createdAt.toISOString(),
    metadata: message.metadata,
  };
}

/** Index for one owner, served by this process rather than over HTTP. */
export class HostedIndex implements Index {
  private readonly users = new UserDatabaseAdapter();
  private readonly conversations = new ConversationDatabaseAdapter();
  private readonly h2a = new ConversationService();
  private identity?: Me;

  /** @param userId - The owner every call acts for. */
  constructor(private readonly userId: string) {}

  /** @returns The owner, with the profile facts an agent may state as theirs. @throws When the owner no longer exists. */
  async me(): Promise<Me> {
    if (this.identity) return this.identity;
    const user = await this.users.findById(this.userId);
    if (!user) throw new Error(`No user ${this.userId}.`);
    this.identity = {
      id: user.id,
      name: user.name,
      intro: user.intro,
      location: user.location,
      timezone: user.timezone,
      profileConfirmed: Boolean(user.onboarding?.profileConfirmedAt),
      emailVerified: user.emailVerified,
      // An unverified owner is an introduced contact: their researched links are their whole public profile.
      ...(user.emailVerified === false
        ? { socials: (await this.users.getSocials(user.id)).map(({ label, value }) => ({ label, value })) }
        : {}),
    };
    return this.identity;
  }

  /**
   * @param limit - How many intents to read.
   * @returns The owner's intents. `archived` is derived from `archivedAt`, which is how removal is recorded.
   */
  async listIntents(limit = INTENT_LIMIT): Promise<IntentSummary[]> {
    const { intents } = await intentService.listIntents(this.userId, { limit });
    return intents.map((intent) => ({
      id: intent.id,
      statement: intent.payload,
      status: (intent.archivedAt ? 'archived' : intent.status ?? 'active') as IntentStatus,
      isPrivate: intent.isPrivate,
    }));
  }

  /**
   * @param intentId - The intent to search from.
   * @param query - What to look for, in the caller's own words.
   * @param limit - How many counterparties to return.
   * @param since - When set, only intents created or shared into a community after this ISO time.
   * @returns Counterparties, strongest first.
   * @throws When the intent is not the owner's, or is no longer active.
   */
  async discover(intentId: string, query: string, limit?: number, since?: string): Promise<Counterparty[]> {
    const result = await intentService.discover(intentId, this.userId, {
      query,
      ...(limit === undefined ? {} : { limit }),
      ...(since === undefined ? {} : { since: new Date(since) }),
    });
    if (result.kind !== 'ok') throw new Error(`Intent ${intentId} is ${result.kind}.`);
    return result.counterparties;
  }

  /**
   * @param intentId - The intent the opportunities belong to.
   * @param counterparties - Counterparty intents and the community each pair sits in.
   * @returns The opportunities that now exist.
   * @throws When the intent is not the owner's, or is no longer active.
   */
  async createOpportunities(intentId: string, counterparties: CounterpartyPick[]): Promise<{ opportunityId: string }[]> {
    const result = await intentService.createOpportunities(intentId, this.userId, counterparties);
    if (result.kind !== 'ok') throw new Error(`Intent ${intentId} is ${result.kind}.`);
    return result.opportunities;
  }

  /** @returns Open negotiations for this seat. */
  async listNegotiations(): Promise<Negotiation[]> {
    const negotiations = await negotiationService.list(this.userId, { open: true });
    return negotiations.map(toNegotiation);
  }

  /** @param intentId - The intent. @returns That intent's negotiations, open and settled. */
  async listIntentNegotiations(intentId: string): Promise<Negotiation[]> {
    const negotiations = await negotiationService.list(this.userId, { intentId });
    return negotiations.map(toNegotiation);
  }

  /** @param id - Opportunity id. @returns The negotiation as this seat sees it. @throws When this seat cannot read it. */
  async getNegotiation(id: string): Promise<NegotiationDetail> {
    const record = await negotiationService.read(id, this.userId);
    if (!record) throw new Error(`No negotiation on opportunity ${id}.`);
    return toNegotiationDetail(record);
  }

  /**
   * @param id - Opportunity id.
   * @param turn - Action and message. A `clientTurnId` Index already took answers as that turn, so a retried run cannot take it twice.
   * @returns The negotiation after the turn.
   * @throws When Index refuses the turn.
   */
  async submitTurn(
    id: string,
    turn: { action: NegotiationAction; message: string; clientTurnId?: string },
  ): Promise<NegotiationDetail> {
    const result = await negotiationService.submitTurn(id, this.userId, turn);
    if ('rejection' in result) throw new Error(result.rejection);
    return toNegotiationDetail(result);
  }

  /** @returns The hosted seat's budget: the system negotiator's, for this owner. */
  async getBudget(): Promise<AgentBudget> {
    return agentBudgetService.status(this.userId, HOSTED_AGENT_ID);
  }

  /** @param id - Opportunity id. @returns The negotiation with this seat holding the first turn of a new round. @throws When Index refuses. */
  async resumeNegotiation(id: string): Promise<NegotiationDetail> {
    const result = await negotiationService.resume(id, this.userId);
    if ('rejection' in result) throw new Error(result.rejection);
    return toNegotiationDetail(result);
  }

  /** @param id - Opportunity id. @returns The opportunity now accepted. @throws When Index refuses the update. */
  async acceptOpportunity(id: string): Promise<{ opportunityId: string; status: 'accepted' }> {
    return this.setOpportunityStatus(id, 'accepted');
  }

  /** @param id - Opportunity id. @returns The opportunity now rejected. @throws When Index refuses the update. */
  async rejectOpportunity(id: string): Promise<{ opportunityId: string; status: 'rejected' }> {
    return this.setOpportunityStatus(id, 'rejected');
  }

  /**
   * @param id - Opportunity id.
   * @param report - The note for whoever introduced the pair.
   * @returns The event id.
   * @throws When Index refuses the note.
   */
  async reportOpportunity(id: string, report: { note: string }): Promise<{ id: string }> {
    const result = await introducerService.fileReport(id, this.userId, { note: report.note });
    if ('error' in result) throw new Error(result.error);
    return result;
  }

  /**
   * @param id - Opportunity id.
   * @param status - The owner's verdict.
   * @returns The opportunity and that status.
   * @throws When Index refuses the update.
   */
  private async setOpportunityStatus<Status extends 'accepted' | 'rejected'>(
    id: string,
    status: Status,
  ): Promise<{ opportunityId: string; status: Status }> {
    const result = await opportunityService.updateOpportunityStatus(id, status, this.userId);
    if ('error' in result) throw new Error(result.error);
    return { opportunityId: id, status };
  }

  /** @param intentId - Intent whose principal conversation to read. @returns The agent DM slice for that intent. */
  async principalInbox(intentId: string): Promise<{ conversationId: string; messages: ConversationMessage[] }> {
    const conversation = await this.conversations.getOrCreateAgentDm(this.userId);
    const messages = await this.conversations.getMessages(conversation.id, { intentId, userId: this.userId });
    return { conversationId: conversation.id, messages: messages.map(toConversationMessage) };
  }

  /** @param intentId - Intent. @param entries - `question` and `message` entries. @throws When the intent is not the owner's. */
  async sendPrincipal(intentId: string, entries: PrincipalMessage[]): Promise<void> {
    await this.h2a.publishH2A({ userId: this.userId, intentId, entries });
  }

  /**
   * The hosted seat is woken by the event stream directly, so nothing in this
   * process subscribes through Index.
   *
   * @throws Always.
   */
  events(_onEvent: (event: UserEvent | ConnectedEvent) => void): () => void {
    throw new Error('The hosted agent reads user events directly, not through Index.');
  }

  /**
   * One page of this owner's event feed. The hosted seat reads the stream in
   * process, so this does not open an HTTP connection.
   *
   * @param options - `after` is the last id already seen. `limit` defaults to 100.
   * @returns The page and the cursor for the next one, or null at the end.
   */
  async listEvents(options?: { after?: string; limit?: number }): Promise<{ events: UserEvent[]; next: string | null }> {
    const page = await readUserEventPage(this.userId, options?.after, options?.limit);
    const events = page.events.flatMap((raw) => (
      raw && typeof raw === 'object' && typeof (raw as { type?: unknown }).type === 'string' ? [raw as UserEvent] : []
    ));
    return { events, next: page.next };
  }
}
