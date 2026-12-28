import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { opportunityFromScope } from '@indexnetwork/client';
import { type CallToolResult, type McpServer, ProtocolError, ProtocolErrorCode, type ServerCapabilities } from '@modelcontextprotocol/server';
import { z } from 'zod-v4';

import { getRedisClient } from '../../adapters/cache.adapter';
import { appLink } from '../app-link';
import { ensureUserEventGroup, skipUserEventGroupToTail } from '../user-events';
import { WebhookUrlError, postWebhook, type WebhookSignatureFormat } from '../webhook';

import { captureMcpToolFailure, mcpError, mcpSuccess } from './mcp.results';
import type { McpCredential, McpPrincipal } from './mcp.types';

/** Consumer group the dispatcher reads every subscribed user's stream with. */
export const MCP_EVENTS_GROUP = 'mcp-events';

/** Longest lifetime granted; matches the stream's 7-day retention. */
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 60 * 1000;
const ROTATION_MS = 24 * 60 * 60 * 1000;
const VERIFIED_TTL_S = 24 * 60 * 60;
const CALLBACK_ENDPOINT_ERROR = -32015;
/** Burst grouping window for tool-registered webhook subscriptions (e.g. Grok Bot routines). */
export const DEFAULT_TOOL_COALESCE_MS = 60_000;

const GROK_WEBHOOK_HOST = 'api2.cursor.sh';
const GROK_WEBHOOK_PATH = /^\/automations\/webhook\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `raw` matches a Grok Bot routine webhook endpoint (`https://api2.cursor.sh/automations/webhook/<uuid>`). */
export function isGrokWebhookUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:'
      && url.hostname === GROK_WEBHOOK_HOST
      && url.port === ''
      && !url.username
      && !url.password
      && GROK_WEBHOOK_PATH.test(url.pathname)
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

/** A frame as stored on a user's event stream. */
export interface EventFrame {
  type?: string;
  title?: string;
  body?: string;
  at?: string;
  data?: Record<string, unknown>;
  /** `message` frames carry the persisted message instead of `data`. */
  conversationId?: string;
  message?: { id?: string; senderId?: string; senderName?: string; role?: string; metadata?: unknown };
}

interface EventDefinition {
  description: string;
  args: z.ZodObject;
  payload: z.ZodObject;
  toPayload(frame: EventFrame): Record<string, unknown>;
  /** Stream frame type this event reads, when it differs from the event name. */
  frameType?: string;
  /** Whether the frame is an event for this stream's owner; every frame is by default. */
  accepts?(frame: EventFrame, userId: string): boolean;
}

const INTRODUCE_URL = `${(process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '')}/introduce`;

const intentFilter = z.string().optional().describe('Only events for this intent (UUID).');

function intentEvent(description: string): EventDefinition {
  return {
    description,
    args: z.object({ intentId: intentFilter }).strict(),
    payload: z.object({ intentId: z.string(), url: z.string() }).strict(),
    toPayload: ({ data = {} }) => ({ intentId: String(data.intentId), url: appLink('i', String(data.intentId)) }),
  };
}

/**
 * Events MCP clients can subscribe to. Payloads are pointers plus server-written
 * copy. The owner reads an intent's chat with get_intent_conversation and
 * answers with principal_send_message. The hosted negotiator writes the
 * agent's side. `message` frames surface only as message.new: another person
 * wrote in a chat with the owner. `principal.input` and the negotiation events
 * are omitted; read negotiations with list_negotiations.
 */
export const MCP_EVENT_CATALOG: Record<string, EventDefinition> = {
  'intent.created': intentEvent('The owner created an intent. Read it with get_intent.'),
  'intent.updated': intentEvent('The owner changed an intent\'s goal or constraints. Read it with get_intent.'),
  'opportunity.new': {
    description: 'Index has a new opportunity (a possible match) waiting on the owner. Read it with get_opportunity, then accept or pass only after asking the owner.',
    args: z.object({ intentId: intentFilter }).strict(),
    payload: z.object({
      opportunityId: z.string(),
      intentId: z.string().nullable(),
      headline: z.string(),
      url: z.string(),
    }).strict(),
    toPayload: ({ title, data = {} }) => ({
      opportunityId: String(data.opportunityId),
      intentId: (data.intentId as string | null | undefined) ?? null,
      headline: title ?? '',
      url: appLink('o', String(data.opportunityId)),
    }),
  },
  'opportunity.status': {
    description: 'An opportunity the owner is part of changed status: negotiating, pending (waiting on the owner, or already a chat if the owner accepted: accepting is a single yes that opens the chat), accepted, rejected, or expired.',
    args: z.object({
      intentId: intentFilter,
      status: z.enum(['negotiating', 'pending', 'accepted', 'rejected', 'expired']).optional().describe('Only this status.'),
    }).strict(),
    payload: z.object({
      opportunityId: z.string(),
      intentId: z.string().nullable(),
      status: z.string(),
      url: z.string(),
    }).strict(),
    toPayload: ({ data = {} }) => ({
      opportunityId: String(data.opportunityId),
      intentId: (data.intentId as string | null | undefined) ?? null,
      status: String(data.status),
      url: appLink('o', String(data.opportunityId)),
    }),
  },
  'question.pending': {
    description: 'The owner\'s Index agent needs an answer before it can continue. Read the full question and options with get_intent_conversation (pass intentId). It goes to the owner as a choice prompt; a plain fact they already stated can be saved directly, with a one-line note showing what was saved. Save the answer with principal_send_message and that questionId.',
    args: z.object({ intentId: intentFilter }).strict(),
    payload: z.object({
      questionId: z.string(),
      intentId: z.string(),
      scope: z.string(),
      opportunityId: z.string().nullable(),
      url: z.string(),
    }).strict(),
    toPayload: ({ data = {} }) => {
      const intentId = String(data.intentId);
      const scopeOpportunityId = opportunityFromScope(intentId);
      return {
        questionId: String(data.questionId),
        intentId,
        scope: String(data.scope ?? 'intent'),
        opportunityId: (data.opportunityId as string | null | undefined) ?? null,
        url: scopeOpportunityId ? appLink('o', scopeOpportunityId) : appLink('i', intentId),
      };
    },
  },
  'message.new': {
    description: 'Someone wrote to the owner in a chat on Index (a person, after a match or an introduction). Read the chat with get_chat (pass peerUserId), tell the owner who wrote and what they said, and reply with send_chat_message when the owner tells you what to say.',
    frameType: 'message',
    args: z.object({ peerUserId: z.string().optional().describe('Only messages from this person (user UUID).') }).strict(),
    payload: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      peerUserId: z.string(),
      peerName: z.string().nullable(),
      url: z.string(),
    }).strict(),
    // Only another person's words: not the owner's own, not their agent's notes in its chat.
    accepts: ({ message }, userId) => !!message?.senderId
      && message.senderId !== userId
      && message.role === 'user'
      && !(message.metadata && typeof message.metadata === 'object' && 'intentId' in message.metadata),
    toPayload: ({ conversationId, message }) => ({
      conversationId: String(conversationId),
      messageId: String(message?.id),
      peerUserId: String(message?.senderId),
      peerName: message?.senderName ?? null,
      url: `${appLink('u', String(message?.senderId))}/chat`,
    }),
  },
  'introduction.status': {
    description: 'An introduction the owner made between two other people moved: agreed, met, no_fit, quiet, or private (it ended and one side keeps how private). Read every introduction with list_introductions.',
    args: z.object({}).strict(),
    payload: z.object({ opportunityId: z.string(), phase: z.string(), url: z.string() }).strict(),
    toPayload: ({ data = {} }) => ({ opportunityId: String(data.opportunityId), phase: String(data.phase), url: INTRODUCE_URL }),
  },
  'introduction.report': {
    description: 'One side of an introduction the owner made sent back a short note on how it went. The note never says which side.',
    args: z.object({}).strict(),
    payload: z.object({ opportunityId: z.string(), phase: z.string(), note: z.string(), url: z.string() }).strict(),
    toPayload: ({ data = {} }) => ({ opportunityId: String(data.opportunityId), phase: String(data.phase), note: String(data.note ?? ''), url: INTRODUCE_URL }),
  },
};

export interface McpEventSubscription {
  id: string;
  userId: string;
  credential: McpCredential;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  /** Signing format for webhook deliveries; defaults to Standard Webhooks. */
  signatureFormat?: WebhookSignatureFormat;
  /** When set, buffer bursts for this many ms before delivering to this URL. */
  coalesceMs?: number;
  /**
   * How a buffered burst is delivered: `batch` (default) sends one
   * `events.batch` envelope; `latest` sends only the newest event, for
   * standard MCP Events hosts that route deliveries by event name.
   */
  coalesceMode?: 'batch' | 'latest';
  previousSecret?: string;
  rotatedAt?: number;
  /** Absent for tool-registered subscriptions, which live as long as their credential. */
  expiresAt?: number;
}

/** An event body as POSTed to a callback. */
export interface McpEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: null;
}

/** Several events delivered in one POST after burst coalescing. */
export interface McpEventBatch {
  eventId: string;
  name: 'events.batch';
  timestamp: string;
  events: McpEvent[];
  cursor: null;
}

export type McpEventDelivery = McpEvent | McpEventBatch;

const MAX_COALESCE_BATCH = 50;

/**
 * Buffers burst events per `(userId, url)` for subscriptions with `coalesceMs`
 * set so bursts (such as multiple questions from one intent) trigger one
 * webhook delivery instead of N separate runs.
 */
export class EventCoalescer {
  private readonly pending = new Map<string, {
    subscription: McpEventSubscription;
    events: McpEvent[];
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(
    private readonly deliverFn: (subscription: McpEventSubscription, payload: McpEventDelivery) => Promise<void>,
    private readonly maxBatch = MAX_COALESCE_BATCH,
    private readonly onError?: (error: unknown, subscription: McpEventSubscription, payload: McpEventDelivery) => void,
  ) {}

  enqueue(subscription: McpEventSubscription, event: McpEvent): void {
    const key = `${subscription.userId}\n${subscription.url}`;
    const existing = this.pending.get(key);
    if (existing) {
      existing.subscription = subscription;
      if (!existing.events.some((queued) => queued.eventId === event.eventId)) {
        existing.events.push(event);
      }
      if (existing.events.length >= this.maxBatch) void this.flush(key);
      return;
    }
    const timer = setTimeout(() => {
      void this.flush(key);
    }, subscription.coalesceMs!);
    this.pending.set(key, { subscription, events: [event], timer });
  }

  async flush(key: string): Promise<void> {
    const bucket = this.pending.get(key);
    if (!bucket) return;
    this.pending.delete(key);
    clearTimeout(bucket.timer);
    const { subscription, events } = bucket;
    const payload: McpEventDelivery = events.length === 1 || subscription.coalesceMode === 'latest'
      ? events[events.length - 1]!
      : {
          eventId: `evt_batch_${events[0]!.eventId.slice(4)}`,
          name: 'events.batch',
          timestamp: events[events.length - 1]!.timestamp,
          events,
          cursor: null,
        };
    try {
      await this.deliverFn(subscription, payload);
    } catch (error) {
      this.onError?.(error, subscription, payload);
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.pending.keys()].map((key) => this.flush(key)));
  }
}

/** Subscription identity: owner, callback, event, and canonical arguments. */
export function subscriptionId(userId: string, url: string, name: string, args: Record<string, unknown>): string {
  const canonical = Object.keys(args).sort().filter((key) => args[key] !== undefined).map((key) => [key, args[key]]);
  return `sub_${createHash('sha256').update(JSON.stringify([userId, url, name, canonical])).digest('hex').slice(0, 32)}`;
}

/** `whsec_` followed by base64 that decodes to 24-64 bytes. */
export function isSigningSecret(secret: string): boolean {
  if (!secret.startsWith('whsec_')) return false;
  const encoded = secret.slice('whsec_'.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const length = Buffer.from(encoded, 'base64').length;
  return length >= 24 && length <= 64;
}

/** Secrets to sign with: the current one, plus the replaced one during its rotation window. */
export function signingSecrets(subscription: McpEventSubscription, now = Date.now()): string[] {
  return subscription.previousSecret && subscription.rotatedAt && now - subscription.rotatedAt < ROTATION_MS
    ? [subscription.secret, subscription.previousSecret]
    : [subscription.secret];
}

/** Map a stream frame to the event a subscription would receive, or null when no event covers it. */
export function toMcpEvent(frame: EventFrame, streamId: string, userId?: string): Omit<McpEvent, 'eventId'> | null {
  if (!frame.type) return null;
  const [name, definition] = Object.entries(MCP_EVENT_CATALOG)
    .find(([key, candidate]) => (candidate.frameType ?? key) === frame.type) ?? [];
  if (!name || !definition) return null;
  if (definition.accepts && (!userId || !definition.accepts(frame, userId))) return null;
  return {
    name,
    timestamp: frame.at ?? new Date(Number(streamId.split('-')[0])).toISOString(),
    data: definition.toPayload(frame),
    cursor: null,
  };
}

/** Every filter the subscription set must equal the payload field of the same name. */
export function matchesSubscription(subscription: McpEventSubscription, event: Pick<McpEvent, 'name' | 'data'>): boolean {
  return subscription.name === event.name
    && Object.entries(subscription.arguments).every(([key, value]) => value === undefined || event.data[key] === value);
}

const subscriptionKey = (id: string) => `mcp:sub:${id}`;
const USER_SUBSCRIPTIONS_PREFIX = 'mcp:subs:user:';

export async function saveSubscription(subscription: McpEventSubscription): Promise<void> {
  const multi = getRedisClient().multi();
  if (subscription.expiresAt !== undefined) {
    multi.set(subscriptionKey(subscription.id), JSON.stringify(subscription), 'PXAT', subscription.expiresAt);
  } else {
    multi.set(subscriptionKey(subscription.id), JSON.stringify(subscription));
  }
  await multi.sadd(`${USER_SUBSCRIPTIONS_PREFIX}${subscription.userId}`, subscription.id).exec();
}

/** A user's first subscription reads their stream from now on, not its retained history. */
export async function startReading(userId: string): Promise<void> {
  await ensureUserEventGroup(userId, MCP_EVENTS_GROUP);
  await skipUserEventGroupToTail(userId, MCP_EVENTS_GROUP);
}

export async function deleteSubscription(userId: string, id: string): Promise<void> {
  await getRedisClient().multi()
    .del(subscriptionKey(id))
    .srem(`${USER_SUBSCRIPTIONS_PREFIX}${userId}`, id)
    .exec();
}

/** Remove every non-expiring (or matching) subscription for one owner and callback URL. */
export async function deleteSubscriptionsForUrl(
  userId: string,
  url: string,
  filter?: (subscription: McpEventSubscription) => boolean,
): Promise<number> {
  const matches = (await listSubscriptions(userId))
    .filter((subscription) => subscription.url === url && (!filter || filter(subscription)));
  await Promise.all(matches.map((subscription) => deleteSubscription(userId, subscription.id)));
  return matches.length;
}

/** A user's live subscriptions. Ids whose subscription expired are pruned. */
export async function listSubscriptions(userId: string): Promise<McpEventSubscription[]> {
  const redis = getRedisClient();
  const setKey = `${USER_SUBSCRIPTIONS_PREFIX}${userId}`;
  const ids = await redis.smembers(setKey);
  if (!ids.length) return [];
  const values = await redis.mget(...ids.map(subscriptionKey));
  const expired = ids.filter((_, index) => values[index] === null);
  if (expired.length) await redis.srem(setKey, ...expired);
  return values.flatMap((value) => (value ? [JSON.parse(value) as McpEventSubscription] : []));
}

const deliveryKey = (id: string) => `mcp:sub:delivery:${id}`;
const DELIVERY_TTL_S = 30 * 24 * 60 * 60;

/** How a subscription's deliveries are going, so an agent can tell a quiet stream from a broken one. */
export interface McpDeliveryHealth {
  /** Last time Index tried to deliver an event to this subscription. */
  lastEventAt: string | null;
  lastDeliveredAt: string | null;
  lastFailedAt: string | null;
  /** Why the last failed delivery failed: http_<status>, unreachable, or invalid_url. */
  lastFailure: string | null;
}

/** Record one delivery attempt's outcome. Best effort: health is advisory and never blocks delivery. */
export async function recordDelivery(id: string, outcome: 'attempt' | 'delivered' | { failure: string }, now = Date.now()): Promise<void> {
  const at = new Date(now).toISOString();
  const fields = outcome === 'attempt'
    ? { lastEventAt: at }
    : outcome === 'delivered'
      ? { lastDeliveredAt: at }
      : { lastFailedAt: at, lastFailure: outcome.failure };
  try {
    await getRedisClient().multi().hset(deliveryKey(id), fields).expire(deliveryKey(id), DELIVERY_TTL_S).exec();
  } catch {
    // Health is advisory; a Redis hiccup must not fail the delivery it describes.
  }
}

/** Delivery health for each subscription id, in order. */
export async function deliveryHealth(ids: string[]): Promise<McpDeliveryHealth[]> {
  if (!ids.length) return [];
  const redis = getRedisClient();
  const rows = await Promise.all(ids.map((id) => redis.hgetall(deliveryKey(id))));
  return rows.map((row) => ({
    lastEventAt: row.lastEventAt ?? null,
    lastDeliveredAt: row.lastDeliveredAt ?? null,
    lastFailedAt: row.lastFailedAt ?? null,
    lastFailure: row.lastFailure ?? null,
  }));
}

/** Users that have, or recently had, a subscription. An emptied set disappears with its last member. */
export async function listSubscribedUsers(): Promise<string[]> {
  const redis = getRedisClient();
  const userIds: string[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${USER_SUBSCRIPTIONS_PREFIX}*`, 'COUNT', 500);
    cursor = next;
    for (const key of keys) userIds.push(key.slice(USER_SUBSCRIPTIONS_PREFIX.length));
  } while (cursor !== '0');
  return userIds;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Prove the callback holds the secret before any application data reaches it.
 * Standard callbacks must echo the challenge; Grok Bot webhook URLs verify the
 * Stripe-style signature server-side (401 on mismatch) and reply `{ success: true }`.
 */
export async function verifyCallback(
  userId: string,
  id: string,
  url: string,
  secret: string,
  signatureFormat: WebhookSignatureFormat = 'standard',
): Promise<void> {
  const redis = getRedisClient();
  const cacheKey = `mcp:verified:${createHash('sha256').update(`${userId}\n${url}\n${signatureFormat}\n${secret}`).digest('hex')}`;
  if (await redis.exists(cacheKey)) return;

  const challenge = randomBytes(24).toString('base64url');
  const grok = signatureFormat === 'stripe' && isGrokWebhookUrl(url);
  let reason = 'challenge_failed';
  try {
    const response = await postWebhook({
      url,
      secrets: [secret],
      signatureFormat,
      id: `msg_verification_${randomBytes(12).toString('hex')}`,
      subscriptionId: id,
      body: JSON.stringify({ type: 'verification', challenge }),
    });
    if (!response.ok) {
      reason = 'http_error';
    } else {
      const body = (await response.json().catch(() => null)) as { challenge?: unknown; success?: unknown } | null;
      const verified = grok
        ? body?.success === true
        : typeof body?.challenge === 'string' && sameText(body.challenge, challenge);
      if (verified) {
        await redis.set(cacheKey, '1', 'EX', VERIFIED_TTL_S);
        return;
      }
    }
  } catch (error) {
    reason = error instanceof WebhookUrlError
      ? 'invalid_url'
      : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable';
  }
  throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, 'Callback verification failed', { reason });
}

function parseArguments(name: string, args: unknown): Record<string, unknown> {
  const definition = MCP_EVENT_CATALOG[name];
  if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown event: ${name}`);
  const parsed = definition.args.safeParse(args ?? {});
  if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid arguments for ${name}`, { issues: parsed.error.issues });
  return parsed.data;
}

const argumentsSchema = z.record(z.string(), z.unknown()).nullish();

/**
 * An event served over MCP Events whose subscription is owned elsewhere (such
 * as `seat.wake`, which is tied to the caller's negotiator agent rather than to
 * the owner's event stream). The owner handles subscribe and unsubscribe.
 */
export interface OwnedMcpEvent {
  description: string;
  args: z.ZodObject;
  payload: z.ZodObject;
  /** Save the verified subscription; returns its id and expiry. */
  subscribe(input: { url: string; secret: string; expiresAt: number }): Promise<{ id: string }>;
  unsubscribe(url: string): Promise<void>;
}

/** Serve `events/list`, `events/subscribe`, and `events/unsubscribe` for this owner. */
export function registerMcpEvents(server: McpServer, principal: McpPrincipal, owned: Record<string, OwnedMcpEvent> = {}): void {
  server.server.registerCapabilities({ events: {} } as ServerCapabilities);

  const definitions: [string, Pick<EventDefinition, 'description' | 'args' | 'payload'>][] = [
    ...Object.entries(MCP_EVENT_CATALOG),
    ...Object.entries(owned),
  ];
  server.server.setRequestHandler('events/list', { params: z.unknown() }, () => ({
    events: definitions.map(([name, definition]) => ({
      name,
      description: definition.description,
      delivery: ['webhook'],
      inputSchema: z.toJSONSchema(definition.args),
      payloadSchema: z.toJSONSchema(definition.payload),
    })),
  }));

  server.server.setRequestHandler('events/subscribe', {
    params: z.object({
      name: z.string(),
      arguments: argumentsSchema,
      delivery: z.object({ mode: z.literal('webhook'), url: z.string(), secret: z.string() }),
      ttlMs: z.number().nullish(),
    }),
  }, async ({ name, arguments: rawArguments, delivery, ttlMs }) => {
    const { credential } = principal;
    if (!credential) {
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, 'Event subscriptions need an OAuth, API key, or device session credential.');
    }
    if (!isSigningSecret(delivery.secret)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'delivery.secret must be whsec_ followed by 24-64 base64-encoded bytes.');
    }
    const expiresAt = Date.now() + Math.min(Math.max(ttlMs ?? MAX_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);

    const ownedEvent = Object.prototype.hasOwnProperty.call(owned, name) ? owned[name] : undefined;
    if (ownedEvent) {
      const parsed = ownedEvent.args.safeParse(rawArguments ?? {});
      if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid arguments for ${name}`, { issues: parsed.error.issues });
      await verifyCallback(principal.userId, subscriptionId(principal.userId, delivery.url, name, {}), delivery.url, delivery.secret, 'standard');
      const { id } = await ownedEvent.subscribe({ url: delivery.url, secret: delivery.secret, expiresAt });
      return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false };
    }

    const args = parseArguments(name, rawArguments);
    const { userId } = principal;
    const id = subscriptionId(userId, delivery.url, name, args);
    await verifyCallback(userId, id, delivery.url, delivery.secret, 'standard');

    const current = await listSubscriptions(userId);
    if (!current.length) await startReading(userId);
    const previous = current.find((subscription) => subscription.id === id);
    const rotation = previous && previous.secret !== delivery.secret
      ? { previousSecret: previous.secret, rotatedAt: Date.now() }
      : { previousSecret: previous?.previousSecret, rotatedAt: previous?.rotatedAt };

    await saveSubscription({ id, userId, credential, name, arguments: args, url: delivery.url, secret: delivery.secret, signatureFormat: 'standard', ...rotation, expiresAt });
    return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false };
  });

  server.server.setRequestHandler('events/unsubscribe', {
    params: z.object({
      name: z.string(),
      arguments: argumentsSchema,
      delivery: z.object({ url: z.string() }),
    }),
  }, async ({ name, arguments: rawArguments, delivery }) => {
    const ownedEvent = Object.prototype.hasOwnProperty.call(owned, name) ? owned[name] : undefined;
    if (ownedEvent) {
      await ownedEvent.unsubscribe(delivery.url);
    } else if (MCP_EVENT_CATALOG[name]) {
      await deleteSubscription(principal.userId, subscriptionId(principal.userId, delivery.url, name, parseArguments(name, rawArguments)));
    }
    return {};
  });
}

/** The last attempt failed and nothing got through after it. */
function isFailing({ lastFailedAt, lastDeliveredAt }: McpDeliveryHealth): boolean {
  return !!lastFailedAt && (!lastDeliveredAt || lastFailedAt > lastDeliveredAt);
}

const EVENT_NAMES = Object.keys(MCP_EVENT_CATALOG) as [string, ...string[]];
const DEFAULT_TOOL_EVENTS = ['opportunity.new', 'opportunity.status', 'question.pending', 'message.new', 'introduction.status', 'introduction.report'] as const;
const DEFAULT_INTENT_EVENTS = ['opportunity.new', 'question.pending'] as const;
const eventNamesSchema = z.array(z.enum(EVENT_NAMES)).min(1).optional();
const webhookUrlSchema = z.string().trim().url();

/**
 * Webhook event subscriptions exposed as ordinary MCP tools for hosts that do
 * not support MCP Events (such as Grok Bot webhook routines). Subscriptions
 * live as long as their credential and coalesce bursts before delivery.
 */
export function registerEventTools(server: McpServer, principal: McpPrincipal): void {
  const { userId } = principal;
  const run = (tool: string, operation: () => Promise<CallToolResult>) =>
    operation().catch((error) => captureMcpToolFailure(error, tool, principal));

  server.registerTool(
    'subscribe_events',
    {
      description: 'For hosts without MCP Events that can receive signed webhooks (such as Grok Bot webhook routines): POST future Index events to url, signed with secret. Subscriptions stay active as long as the credential is live, and burst events are grouped into one delivery (either a single event or name="events.batch" with an events array). events defaults to opportunity.new, opportunity.status, question.pending, message.new, introduction.status, and introduction.report (or opportunity.new and question.pending when intentId is set). signatureFormat defaults to "stripe" (webhook-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body"> using raw secret) for Grok Bot webhook URLs and "standard" (Standard Webhooks with a whsec_ secret) otherwise. Index sends one verification POST with type="verification" before saving.',
      inputSchema: z.object({
        url: webhookUrlSchema,
        secret: z.string().trim().min(16).max(256),
        events: eventNamesSchema,
        intentId: z.string().trim().min(1).optional(),
        signatureFormat: z.enum(['stripe', 'standard']).optional(),
      }).strict(),
      annotations: { title: 'Subscribe to events', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ url, secret, events, intentId, signatureFormat }) => run('subscribe_events', async () => {
      const { credential } = principal;
      if (!credential) {
        return mcpError('credential_required', 'Event subscriptions need an OAuth, API key, or device session credential.');
      }
      const format: WebhookSignatureFormat = signatureFormat ?? (isGrokWebhookUrl(url) ? 'stripe' : 'standard');
      if (format === 'standard' && !isSigningSecret(secret)) {
        return mcpError('invalid_secret', 'Standard Webhooks signing requires secret to be whsec_ followed by 24-64 base64-encoded bytes.');
      }
      const selected = [...new Set(events ?? (intentId ? DEFAULT_INTENT_EVENTS : DEFAULT_TOOL_EVENTS))];
      const parsed: { name: string; args: Record<string, unknown>; id: string }[] = [];
      for (const name of selected) {
        try {
          const args = parseArguments(name, intentId ? { intentId } : {});
          parsed.push({ name, args, id: subscriptionId(userId, url, name, args) });
        } catch (error) {
          return mcpError('invalid_arguments', error instanceof Error ? error.message : `Invalid arguments for ${name}`);
        }
      }

      try {
        await verifyCallback(userId, parsed[0]!.id, url, secret, format);
      } catch (error) {
        if (error instanceof ProtocolError) {
          const reason = (error.data as { reason?: string } | undefined)?.reason ?? 'verification_failed';
          return mcpError('callback_verification_failed', `Callback verification failed (${reason}). Check the URL and signing secret on the routine.`, { reason });
        }
        throw error;
      }

      const current = await listSubscriptions(userId);
      if (!current.length) await startReading(userId);
      for (const { name, args, id } of parsed) {
        const previous = current.find((subscription) => subscription.id === id);
        const rotation = previous && previous.secret !== secret
          ? { previousSecret: previous.secret, rotatedAt: Date.now() }
          : { previousSecret: previous?.previousSecret, rotatedAt: previous?.rotatedAt };
        await saveSubscription({
          id,
          userId,
          credential,
          name,
          arguments: args,
          url,
          secret,
          signatureFormat: format,
          coalesceMs: DEFAULT_TOOL_COALESCE_MS,
          ...rotation,
        });
      }
      return mcpSuccess({
        url,
        events: selected,
        intentId: intentId ?? null,
        signatureFormat: format,
        coalesceMs: DEFAULT_TOOL_COALESCE_MS,
      }, `Subscribed to ${selected.join(', ')}.`);
    }),
  );

  server.registerTool(
    'list_event_subscriptions',
    {
      description: 'List the owner\'s active Index event subscriptions: event name, filters, callback URL, signing format, expiry (null when tied to the credential), and delivery health. Use it to check that an event task is actually receiving events: lastEventAt is the last time Index sent one, lastDeliveredAt the last time the callback took it, and lastFailedAt with lastFailure the last time it did not. A subscription failing since its last delivery, or one missing, means the task is not receiving events.',
      inputSchema: z.object({}).strict(),
      annotations: { title: 'List event subscriptions', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () => run('list_event_subscriptions', async () => {
      const current = await listSubscriptions(userId);
      const health = await deliveryHealth(current.map((subscription) => subscription.id));
      const subscriptions = current.map(({ id, name, arguments: args, url, signatureFormat, expiresAt }, index) => ({
        id,
        name,
        arguments: args,
        url,
        signatureFormat: signatureFormat ?? 'standard',
        expiresAt: expiresAt !== undefined ? new Date(expiresAt).toISOString() : null,
        ...health[index]!,
        failing: isFailing(health[index]!),
      }));
      const failing = subscriptions.filter((subscription) => subscription.failing);
      return mcpSuccess(
        { subscriptions },
        subscriptions.length
          ? `Active subscriptions (${subscriptions.length}): ${subscriptions.map((s) => s.name).join(', ')}${failing.length ? `. Failing since their last delivery: ${failing.map((s) => `${s.name} (${s.lastFailure})`).join(', ')}` : ''}`
          : 'No active event subscriptions.',
      );
    }),
  );

  server.registerTool(
    'unsubscribe_events',
    {
      description: 'Stop POSTing Index events to this callback URL. Omit events to remove every subscription for that URL.',
      inputSchema: z.object({ url: webhookUrlSchema, events: eventNamesSchema }).strict(),
      annotations: { title: 'Unsubscribe from events', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ url, events }) => run('unsubscribe_events', async () => {
      const removed = await deleteSubscriptionsForUrl(
        userId,
        url,
        events ? (subscription) => events.includes(subscription.name) : undefined,
      );
      return mcpSuccess({ url, removed }, removed ? `Removed ${removed} event subscription${removed === 1 ? '' : 's'}.` : 'No matching subscriptions found.');
    }),
  );
}
