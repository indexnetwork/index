import { setTimeout as sleep } from 'node:timers/promises';

import { negotiationScope } from '@indexnetwork/client';
import { and, eq, gt, isNull, or } from 'drizzle-orm';

import { AgentSessionDatabaseAdapter } from '../../adapters/agent-session.database.adapter';
import { agentDatabaseAdapter } from '../../adapters/agent.database.adapter';
import { createRedisClient, getRedisClient } from '../../adapters/cache.adapter';
import { apikeys, oauthAccessTokens, oauthApplications, sessions } from '../../schemas/database.schema';
import { negotiationService } from '../../services/negotiation.service';
import db from '../drizzle/drizzle';
import { log } from '../log';
import { ackUserEvent, ensureUserEventGroup, readUserEventGroup, type UserEventRecord } from '../user-events';
import { WebhookUrlError, postWebhook } from '../webhook';

import { EventCoalescer, MCP_EVENTS_GROUP, deleteSubscription, deleteSubscriptionsForUrl, listSubscribedUsers, listSubscriptions, matchesSubscription, recordDelivery, signingSecrets, toMcpEvent, type EventFrame, type McpEvent, type McpEventDelivery, type McpEventSubscription } from './mcp.events';
import { SEAT_WAKE, isSeatFrame, openingsHeld, questionsFor, seatSubscriptions, sweepWake, toSeatWake } from './mcp.seat-store';

const logger = log.server.from('McpEventDispatcher');

const BLOCK_MS = 5_000;
const RETRY_DELAYS_MS = [1_000, 5_000];

/** The credential that created the subscription still authenticates its owner. */
async function isCredentialLive({ userId, credential }: McpEventSubscription): Promise<boolean> {
  const now = new Date();
  const rows = credential.kind === 'api_key'
    ? await db.select({ id: apikeys.id }).from(apikeys).where(and(
      eq(apikeys.id, credential.id),
      eq(apikeys.referenceId, userId),
      eq(apikeys.enabled, true),
      or(isNull(apikeys.expiresAt), gt(apikeys.expiresAt, now)),
    )).limit(1)
    : credential.kind === 'oauth'
      ? await db.select({ id: oauthAccessTokens.id }).from(oauthAccessTokens)
        .innerJoin(oauthApplications, eq(oauthApplications.clientId, oauthAccessTokens.clientId))
        .where(and(
          eq(oauthAccessTokens.clientId, credential.id),
          eq(oauthAccessTokens.userId, userId),
          gt(oauthAccessTokens.refreshTokenExpiresAt, now),
          or(isNull(oauthApplications.disabled), eq(oauthApplications.disabled, false)),
        )).limit(1)
      : await db.select({ id: sessions.id }).from(sessions).where(and(
        eq(sessions.id, credential.id),
        eq(sessions.userId, userId),
        gt(sessions.expiresAt, now),
      )).limit(1);
  return rows.length > 0;
}

async function removeDeadSubscription(subscription: McpEventSubscription): Promise<void> {
  const removed = subscription.expiresAt === undefined
    ? (await listSubscriptions(subscription.userId)).filter((candidate) => candidate.url === subscription.url && candidate.expiresAt === undefined)
    : [subscription];
  if (subscription.expiresAt === undefined) {
    await deleteSubscriptionsForUrl(subscription.userId, subscription.url, (candidate) => candidate.expiresAt === undefined);
  } else {
    await deleteSubscription(subscription.userId, subscription.id);
  }
  await releaseDeadSeats(subscription.userId, removed);
}

/**
 * A seat whose wake can no longer be delivered — the credential lapsed, or the
 * routine is gone — would leave every turn stalled, since Index's own
 * negotiator stays out while an outside agent is selected. Hand it back.
 */
async function releaseDeadSeats(userId: string, removed: McpEventSubscription[]): Promise<void> {
  const agentIds = new Set(removed.filter((candidate) => candidate.name === SEAT_WAKE).map((candidate) => String(candidate.arguments.agentId)));
  if (!agentIds.size) return;
  const selected = await agentDatabaseAdapter.getSelectedNegotiator(userId);
  if (!selected || !agentIds.has(selected.id)) return;
  if (seatSubscriptions(await listSubscriptions(userId), selected.id).length) return;
  await agentDatabaseAdapter.setNegotiationExecutorBinding({ ownerId: userId, targetAgentId: null, disableTargetAgentId: selected.id });
  logger.info('Seat handed back to Index: its wake is gone', { userId, agentId: selected.id });
}

/** Deliver one event (or coalesced batch) to one subscription with bounded retries. */
async function deliver(subscription: McpEventSubscription, payload: McpEventDelivery): Promise<void> {
  if (!(await isCredentialLive(subscription))) {
    await removeDeadSubscription(subscription);
    return;
  }
  const body = JSON.stringify(payload);
  const gone = subscription.expiresAt === undefined ? [401, 403, 404, 410] : [410];
  await recordDelivery(subscription.id, 'attempt');
  let failure: string;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await postWebhook({
        url: subscription.url,
        secrets: signingSecrets(subscription),
        signatureFormat: subscription.signatureFormat,
        id: payload.eventId,
        subscriptionId: subscription.id,
        body,
      });
      if (response.ok) {
        await recordDelivery(subscription.id, 'delivered');
        return;
      }
      if (response.status === 413) {
        await recordDelivery(subscription.id, { failure: 'http_413' });
        return;
      }
      if (gone.includes(response.status)) {
        await removeDeadSubscription(subscription);
        return;
      }
      failure = `http_${response.status}`;
    } catch (error) {
      if (error instanceof WebhookUrlError) {
        await recordDelivery(subscription.id, { failure: 'invalid_url' });
        return;
      }
      failure = 'unreachable';
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      logger.warn('MCP event delivery failed', { subscriptionId: subscription.id, eventId: payload.eventId });
      await recordDelivery(subscription.id, { failure });
      return;
    }
    await sleep(delay);
  }
}

/** Fan one stream record out to every subscription of its owner that matches it. */
export async function dispatchRecord(record: UserEventRecord, coalescer?: EventCoalescer): Promise<void> {
  let frame: EventFrame;
  try {
    frame = JSON.parse(record.data) as EventFrame;
  } catch {
    return;
  }
  if (isSeatFrame(frame)) {
    await dispatchSeatWake(record, frame, coalescer);
    return;
  }
  const event = toMcpEvent(frame, record.id, record.userId);
  if (!event) return;
  const subscriptions = (await listSubscriptions(record.userId)).filter((subscription) => matchesSubscription(subscription, event));
  await Promise.all(subscriptions.map((subscription) => {
    const envelope: McpEvent = { eventId: `evt_${subscription.id.slice(4, 16)}_${record.id}`, ...event };
    if (coalescer && subscription.coalesceMs && subscription.coalesceMs > 0) {
      coalescer.enqueue(subscription, envelope);
      return Promise.resolve();
    }
    return deliver(subscription, envelope);
  }));
}

/** Seat work woke the owner's selected negotiator less than this long ago, so a sweep leaves it be. */
const SEAT_REWAKE_S = 30 * 60;
/** A turn has to wait this long on an outside negotiator before a sweep wakes it again. */
const SEAT_STALE_MS = 15 * 60 * 1000;
const SEAT_SWEEP_MS = 10 * 60 * 1000;
const seatWokeKey = (userId: string) => `mcp:seat:woke:${userId}`;

/**
 * Wake the agent holding the owner's seat: a turn is due, or the owner answered
 * its question. Only the currently selected negotiator's callback hears it.
 */
async function dispatchSeatWake(record: UserEventRecord, frame: EventFrame, coalescer?: EventCoalescer): Promise<void> {
  const selected = await agentDatabaseAdapter.getSelectedNegotiator(record.userId);
  if (!selected) return;
  const wake = toSeatWake(frame, record.id, selected.id);
  if (!wake) return;
  const subscriptions = seatSubscriptions(await listSubscriptions(record.userId), selected.id);
  if (!subscriptions.length) return;
  await getRedisClient().set(seatWokeKey(record.userId), '1', 'EX', SEAT_REWAKE_S);
  await Promise.all(subscriptions.map((subscription) => {
    const envelope: McpEvent = { eventId: `evt_${subscription.id.slice(4, 16)}_${record.id}`, ...wake };
    if (coalescer && subscription.coalesceMs && subscription.coalesceMs > 0) {
      coalescer.enqueue(subscription, envelope);
      return Promise.resolve();
    }
    return deliver(subscription, envelope);
  }));
}

/**
 * Outside negotiators (Grok Bot routines) drop a run they can't take — an
 * hourly limit, spent usage — and never retry it. Every few minutes, wake any
 * whose turns have waited too long, at most once per half hour per owner.
 */
export async function sweepSeats(now = Date.now()): Promise<number> {
  const redis = getRedisClient();
  if (await redis.set('mcp:seat:sweep', '1', 'EX', Math.floor(SEAT_SWEEP_MS / 1000) - 60, 'NX') !== 'OK') return 0;
  let woken = 0;
  for (const userId of await agentDatabaseAdapter.listSelectedNegotiatorOwners()) {
    try {
      const selected = await agentDatabaseAdapter.getSelectedNegotiator(userId);
      if (!selected) continue;
      const subscriptions = seatSubscriptions(await listSubscriptions(userId), selected.id);
      if (!subscriptions.length) {
        // An MCP Events subscription the host stopped refreshing expires on its
        // own; with no wake left, the seat would stall. Hand it back.
        if (typeof selected.metadata?.mcpClientId === 'string') {
          await agentDatabaseAdapter.setNegotiationExecutorBinding({ ownerId: userId, targetAgentId: null, disableTargetAgentId: selected.id });
          logger.info('Seat handed back to Index: its wake expired', { userId, agentId: selected.id });
        }
        continue;
      }
      if (await redis.exists(seatWokeKey(userId))) continue;
      const due = (await negotiationService.list(userId, { open: true }))
        .filter((view) => view.awaitingUserId === userId && !view.outcome && now - view.updatedAt.getTime() > SEAT_STALE_MS);
      const held = due.some((view) => view.turnCount === 0) ? await openingsHeld(userId, selected.id) : null;
      let waiting = 0;
      for (const view of due) {
        if (held && view.turnCount === 0) continue;
        const { messages } = await AgentSessionDatabaseAdapter.readTranscript(userId, negotiationScope(view.intentId, view.opportunityId));
        if (!questionsFor(messages, view.opportunityId).waitingQuestionId) waiting++;
      }
      if (!waiting) continue;
      await redis.set(seatWokeKey(userId), '1', 'EX', SEAT_REWAKE_S);
      const wake = sweepWake(selected.id, waiting);
      await Promise.all(subscriptions.map((subscription) => deliver(subscription, { eventId: `evt_${subscription.id.slice(4, 16)}_sweep_${now}`, ...wake })));
      woken++;
    } catch (error) {
      logger.warn('Seat sweep failed for owner', { userId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (woken) logger.info('Seat sweep woke negotiators', { woken });
  return woken;
}

/**
 * Pushes user events to MCP event subscriptions. Reads the `mcp-events`
 * consumer group of every user with a subscription, so each event is
 * delivered by exactly one process.
 */
export class McpEventDispatcher {
  private readonly joined = new Set<string>();
  private readonly coalescer = new EventCoalescer(deliver, undefined, (error, subscription, payload) => {
    logger.error('MCP coalesced event delivery failed', {
      subscriptionId: subscription.id,
      eventId: payload.eventId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  private reader?: ReturnType<typeof createRedisClient>;
  private running = false;
  private sweeper?: ReturnType<typeof setInterval>;

  start(): void {
    this.running = true;
    this.reader = createRedisClient();
    void this.follow(this.reader);
    this.sweeper = setInterval(() => {
      void sweepSeats().catch((error: unknown) => {
        logger.error('Seat sweep failed', { error: error instanceof Error ? error.message : String(error) });
      });
    }, SEAT_SWEEP_MS);
  }

  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.sweeper);
    this.reader?.disconnect();
    this.reader = undefined;
    await this.coalescer.flushAll();
  }

  private async follow(reader: ReturnType<typeof createRedisClient>): Promise<void> {
    let from: '>' | '0' = '0';
    while (this.running) {
      try {
        const userIds = await listSubscribedUsers();
        if (!userIds.length) {
          await sleep(BLOCK_MS);
          continue;
        }
        for (const userId of userIds) {
          if (this.joined.has(userId)) continue;
          await ensureUserEventGroup(userId, MCP_EVENTS_GROUP);
          this.joined.add(userId);
        }

        const records = await readUserEventGroup(reader, {
          group: MCP_EVENTS_GROUP, consumer: MCP_EVENTS_GROUP, userIds, from, blockMs: BLOCK_MS,
        });
        from = '>';

        for (const record of records) {
          void dispatchRecord(record, this.coalescer).catch((error: unknown) => {
            logger.error('MCP event dispatch failed', { error: error instanceof Error ? error.message : String(error) });
          });
          await ackUserEvent(MCP_EVENTS_GROUP, record);
        }
      } catch (error: unknown) {
        if (!this.running) return;
        logger.error('MCP event read failed', { error: error instanceof Error ? error.message : String(error) });
        this.joined.clear();
        from = '0';
        await sleep(BLOCK_MS);
      }
    }
  }
}
