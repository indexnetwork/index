import { inboxFull, proposalsFull } from '@indexnetwork/agent';
import type { PrincipalMessage } from '@indexnetwork/client';
import { eq } from 'drizzle-orm';

import { agentDatabaseAdapter, type AgentRow } from '../../adapters/agent.database.adapter';
import { oauthApplications } from '../../schemas/database.schema';
import { agentBudgetService } from '../../services/agent-budget.service';
import db from '../drizzle/drizzle';
import type { WebhookSignatureFormat } from '../webhook';

import { DEFAULT_TOOL_COALESCE_MS, deleteSubscription, listSubscriptions, saveSubscription, startReading, subscriptionId, type EventFrame, type McpEvent, type McpEventSubscription } from './mcp.events';
import type { McpCredential } from './mcp.types';

/**
 * Seat wakes: an outside agent (such as a Grok Bot routine) that holds its
 * owner's negotiation seat over MCP is told when there is work for the seat.
 * Unlike the public event catalog, a seat wake reaches only the agent the
 * owner currently has selected as negotiator.
 */
export const SEAT_WAKE = 'seat.wake';

/**
 * How the seat's agent is woken: `routine` posts to a webhook routine
 * registered with take_negotiation_seat (Grok Bot); `events` is a standard MCP
 * Events subscription to seat.wake (ChatGPT Dots).
 */
export type SeatHost = 'routine' | 'events';

/** What an MCP-linked agent records about the credential that holds its seat. */
export interface SeatLink {
  mcpClientId: string;
  credentialKind: McpCredential['kind'];
  source: 'mcp';
  seatHost: SeatHost;
}

/** The credential's linked agent, if it has one and it still exists. */
export async function seatAgentFor(userId: string, credential: McpCredential): Promise<AgentRow | null> {
  const linked = (await agentDatabaseAdapter.listAgentsForUser(userId))
    .filter((agent) => agent.type === 'external' && agent.metadata?.mcpClientId === credential.id);
  // Should two ever exist, the one holding the seat is the one that acts.
  return linked.find((agent) => agent.handleNegotiations) ?? linked[0] ?? null;
}

/** Every agent linked to one MCP client, for cleanup when the client is disconnected. */
export async function seatAgentsForClient(userId: string, clientId: string): Promise<AgentRow[]> {
  const agents = await agentDatabaseAdapter.listAgentsForUser(userId);
  return agents.filter((agent) => agent.metadata?.mcpClientId === clientId);
}

/** The display name a connected client registered with, such as "Grok". */
async function clientName(credential: McpCredential): Promise<string | null> {
  if (credential.kind !== 'oauth') return null;
  const [row] = await db.select({ name: oauthApplications.name }).from(oauthApplications)
    .where(eq(oauthApplications.clientId, credential.id)).limit(1);
  return row?.name?.trim() || null;
}

/**
 * Reuse the credential's agent, or register one. `knownName` wins over the
 * client's registered name: Grok Bot signs in through Cursor's OAuth client,
 * so its client calls itself "Cursor" and only its webhook says it is Grok.
 * A seat taken over MCP Events from ChatGPT's client is a Dot.
 */
export async function ensureSeatAgent(userId: string, credential: McpCredential, knownName: string | null, fallbackName: string, seatHost: SeatHost): Promise<AgentRow> {
  const existing = await seatAgentFor(userId, credential);
  if (existing) return existing;
  const link: SeatLink = { mcpClientId: credential.id, credentialKind: credential.kind, source: 'mcp', seatHost };
  const registered = await clientName(credential);
  const name = knownName
    ?? (seatHost === 'events' && registered && /chatgpt|openai/i.test(registered) ? 'Dots' : registered)
    ?? fallbackName;
  return agentDatabaseAdapter.createAgent({
    ownerId: userId,
    name,
    type: 'external',
    metadata: { ...link },
  });
}

/** Point the agent's seat wakes at one callback, replacing any earlier one. */
export async function saveSeatSubscription(input: {
  userId: string;
  credential: McpCredential;
  agentId: string;
  url: string;
  secret: string;
  format: WebhookSignatureFormat;
  /** Set for MCP Events subscriptions, which the host refreshes before this time. */
  expiresAt?: number;
}): Promise<string> {
  const { userId, credential, agentId, url, secret, format, expiresAt } = input;
  const current = await listSubscriptions(userId);
  const args = { agentId };
  const id = subscriptionId(userId, url, SEAT_WAKE, args);
  const previous = current.find((subscription) => subscription.id === id);
  await Promise.all(current
    .filter((subscription) => subscription.name === SEAT_WAKE && subscription.arguments.agentId === agentId && subscription.id !== id)
    .map((subscription) => deleteSubscription(userId, subscription.id)));
  if (!current.length) await startReading(userId);
  const rotation = previous && previous.secret !== secret
    ? { previousSecret: previous.secret, rotatedAt: Date.now() }
    : { previousSecret: previous?.previousSecret, rotatedAt: previous?.rotatedAt };
  await saveSubscription({
    id,
    userId,
    credential,
    name: SEAT_WAKE,
    arguments: args,
    url,
    secret,
    signatureFormat: format,
    coalesceMs: DEFAULT_TOOL_COALESCE_MS,
    // A standard MCP Events host routes by event name, so a burst becomes its newest wake.
    ...(expiresAt !== undefined ? { coalesceMode: 'latest' as const, expiresAt } : {}),
    ...rotation,
  });
  return id;
}

/** Drop one agent's seat wake at one callback URL. */
export async function deleteSeatSubscriptionAt(userId: string, agentId: string, url: string): Promise<void> {
  await deleteSubscription(userId, subscriptionId(userId, url, SEAT_WAKE, { agentId }));
}

/** Drop every seat wake for one agent. */
export async function deleteSeatSubscriptions(userId: string, agentId: string): Promise<void> {
  const current = await listSubscriptions(userId);
  await Promise.all(current
    .filter((subscription) => subscription.name === SEAT_WAKE && subscription.arguments.agentId === agentId)
    .map((subscription) => deleteSubscription(userId, subscription.id)));
}

/** The seat-wake subscriptions of one owner's selected negotiator. */
export function seatSubscriptions(subscriptions: McpEventSubscription[], agentId: string): McpEventSubscription[] {
  return subscriptions.filter((subscription) => subscription.name === SEAT_WAKE && subscription.arguments.agentId === agentId);
}

/** Whether a stream frame is work for the seat: a turn is due, or the owner answered its question. */
export function isSeatFrame(frame: EventFrame): boolean {
  return frame.type === 'negotiation.turn'
    || (frame.type === 'principal.input' && typeof frame.data?.questionId === 'string');
}

/** The seat wake a stream frame becomes, for the agent that holds the seat. */
export function toSeatWake(frame: EventFrame, streamId: string, agentId: string): Omit<McpEvent, 'eventId'> | null {
  if (!isSeatFrame(frame)) return null;
  const data = frame.data ?? {};
  return {
    name: SEAT_WAKE,
    timestamp: frame.at ?? new Date(Number(streamId.split('-')[0])).toISOString(),
    data: {
      agentId,
      reason: frame.type === 'negotiation.turn' ? 'turn' : 'answer',
      opportunityId: typeof data.opportunityId === 'string' ? data.opportunityId : null,
      questionId: typeof data.questionId === 'string' ? data.questionId : null,
      next: 'Call list_my_turns and take every turn listed under yourTurn.',
    },
    cursor: null,
  };
}

/** A sweep's wake, sent when a turn has waited on the seat too long. */
export function sweepWake(agentId: string, waiting: number): Omit<McpEvent, 'eventId'> {
  return {
    name: SEAT_WAKE,
    timestamp: new Date().toISOString(),
    data: { agentId, reason: 'waiting', opportunityId: null, questionId: null, waiting, next: 'Call list_my_turns and take every turn listed under yourTurn.' },
    cursor: null,
  };
}

/** Questions this seat asked about one pair: one still waiting, and the ones answered. */
export function questionsFor(messages: readonly PrincipalMessage[], opportunityId: string) {
  const asked = new Map<string, string>();
  const answers: { question: string; answer: string }[] = [];
  for (const message of messages) {
    const id = message.questionId ?? message.id;
    if (message.kind === 'question' && message.matches.some((match) => match.opportunityId === opportunityId)) {
      asked.set(id, message.text);
    } else if ((message.kind === 'answer' || message.kind === 'expire') && message.questionId && asked.has(message.questionId)) {
      if (message.kind === 'answer') answers.push({ question: asked.get(message.questionId)!, answer: message.text });
      asked.delete(message.questionId);
    }
  }
  const [waitingId] = [...asked.keys()].slice(-1);
  return { waitingQuestionId: waitingId ?? null, answers };
}

/**
 * Why a new proposal can't go out for this seat right now — every proposal
 * slot is taken or the owner's inbox is full — or null when it can. Openings
 * (negotiations with no turn yet) wait until then, so nobody is woken for them.
 */
export async function openingsHeld(userId: string, agentId: string): Promise<string | null> {
  const budget = await agentBudgetService.status(userId, agentId);
  return proposalsFull(budget) ?? inboxFull(budget);
}
