/**
 * The negotiation record: two seats, a turn log, whose turn it is, and a
 * settlement.
 *
 * Index is the server for every negotiation. Both seats read the same rows and
 * append against them; there is no wire between agents and nothing to mirror.
 */
import { creationDeadline, opportunityExpiration } from './opportunity-expiration';
import { opportunityFromScope } from '@indexnetwork/client';

import { activeIntentLifecycleWhere, and, asc, count, db, desc, eq, inArray, intentNetworks, intents, isNull, logger, negotiations, negotiationTurns, networkMembers, opportunities, or, schema, sql, users } from './database.shared';

import { AgentBudgetDatabaseAdapter, budgetEnabled, HOSTED_AGENT_ID } from './agent-budget.database.adapter';
import { isDormant } from './dormancy.database.adapter';
import { isProfileHeld } from './profile-hold.database.adapter';
import { AgentSessionDatabaseAdapter, type AgentExecution } from './agent-session.database.adapter';

import { applyOpportunityEvent, seedOpportunityLog } from '../lib/opportunity/opportunity.command';
import { publishNegotiationChange, publishUserEvent } from '../lib/user-events';
import { publishOpeningTurns } from '../lib/negotiation-opening.events';
import { sameCanonicalEmail } from '../lib/canonical-email';
import { RuntimeConflictError } from '../lib/agent/runtime-errors';
import { allowsSeats } from '../lib/intent/allowed-seats';

export type NegotiationExecution = AgentExecution | { userId: string; agentId: string };

export type NegotiationTurnAction = 'propose' | 'counter' | 'accept' | 'decline';
export type NegotiationOutcome = 'agreed' | 'declined' | 'closed';

/**
 * API-local structural twin of protocol's `CreateIntentCounterpartyData`.
 * Adapters must not import protocol interfaces; TypeScript verifies
 * compatibility where the opportunity port is composed.
 */
export interface IntentCounterpartyPair {
  pairKey: string;
  expiresAt?: Date;
  networkId: string;
  intentA: string;
  intentB: string | null;
  userA: string;
  userB: string;
  score: number;
  reasoning: string;
  evidence: unknown[];
  /**
   * Provenance for the opportunity. Discovery leaves this unset and gets its
   * own stamp; a pair opened by hand says so, so the two are distinguishable
   * afterwards.
   */
  detection?: { source: string; createdBy: string };
  /** A third party who opened the pair, and their case for it. Kept out of `reasoning`, which presenters read. */
  introducer?: { userId: string; context: string };
  /**
   * Side B is reached through this introducer, not through `networkId`: B is
   * in no network, so B's seat is checked by owner alone and B's actor is
   * anchored `via` the introducer. Side A is still seated in `networkId`.
   */
  via?: string;
}

/** An intent eligible to hold a seat in a negotiation, with its owner. */
export interface SeatedIntent {
  intentId: string;
  userId: string;
}

/** API-local structural twin of protocol's `OpenedNegotiation`. */
export interface OpenedNegotiation {
  opportunityId: string;
  negotiationId: string;
  initiatorUserId: string;
  initiatorIntentId: string;
}

type NegotiationRow = typeof negotiations.$inferSelect;

export interface NegotiationTurnRecord {
  turnIndex: number;
  seatUserId: string;
  action: NegotiationTurnAction;
  message: string;
  createdAt: Date;
}

/** A negotiation as one seat sees it: its own side, and what crosses from the other. */
export interface NegotiationView {
  id: string;
  opportunityId: string;
  intentId: string | null;
  awaitingUserId: string | null;
  outcome: NegotiationOutcome | null;
  settledAt: Date | null;
  expiresAt?: Date | null;
  turnCount: number;
  createdAt: Date;
  updatedAt: Date;
  /** The third party who opened this pair, and their case for it. Null when the seats' own agents opened it. */
  introducer: { userId: string; name: string | null; context: string } | null;
  /** The newest turn, when the reader asked for it (`withLastTurn`); null before the first turn. */
  lastTurn?: { seatUserId: string; action: NegotiationTurnAction; message: string; createdAt: Date } | null;
  counterparty: {
    intentId: string | null;
    userId: string;
    name: string | null;
    avatar: string | null;
    /** Their public profile bio and location. With the statement, all of theirs that crosses. */
    bio: string | null;
    location: string | null;
    /** The counterparty's intent statement. */
    statement: string;
  };
}

export interface NegotiationDetail extends NegotiationView {
  turns: NegotiationTurnRecord[];
}

/** Change detection without loading counterparties or turn logs. */
export interface NegotiationScanRecord {
  opportunityId: string;
  version: string;
  eligible: boolean;
}

/** Structural host contracts; protocol supplies all policy callbacks. */
export interface NegotiationState {
  initiatorUserId: string;
  responderUserId: string;
  awaitingUserId: string | null;
  outcome: NegotiationOutcome | null;
  settled: boolean;
  /** Both intents are active, assigned to this network, and owned by current members. */
  eligible: boolean;
  turns: { seatUserId: string; action: NegotiationTurnAction; message: string }[];
}
export type NegotiationRejection = 'not_found' | 'not_a_seat' | 'already_settled' | 'intent_inactive'
  | 'not_your_turn' | 'raced' | 'invalid_turn'
  | 'counter_is_first' | 'accept_without_offer' | 'propose_over_offer'
  /** The accept would take the caller past their agent's monthly budget. */
  | 'budget_exhausted'
  /** The caller is quiet (see dormancy), so Index takes no turn for them until they act again. */
  | 'owner_dormant';
export interface NegotiationOpening {
  userA: string;
  userB: string;
  intentA: string;
  intentB: string | null;
  eligible: boolean;
}
export type NegotiationOpeningDecision = { awaitingUserId: string; opportunityStatus: 'negotiating' } | null;
export type NegotiationDecision = { ok: false; rejection: NegotiationRejection } | {
  ok: true;
  turnIndex: number;
  awaitingUserId: string | null;
  outcome: 'agreed' | null;
  opportunityStatus: 'negotiating' | 'pending';
  roundEnded: 'declined' | 'turn_limit' | null;
  /** The turn had already committed under the same clientTurnId; nothing was appended. */
  replayed?: true;
};

export type NegotiationResumeRejection = 'not_found' | 'not_a_seat' | 'already_settled' | 'intent_inactive' | 'not_paused';
export type NegotiationResumeDecision = { ok: false; rejection: NegotiationResumeRejection } | { ok: true; awaitingUserId: string };

/** A user's negotiation totals, as their profile shows them. */
export interface NegotiationStats {
  pairedAgents: number;
  negotiations: number;
  inProgress: number;
  agreed: number;
  connected: number;
}

export interface NegotiationTurnInput { action: NegotiationTurnAction; message: string; clientTurnId?: string }
export type SubmitTurnRejection = NegotiationRejection;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Postgres unique-violation. A second turn at the same index is a lost race, not an error. */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

/**
 * An intent still worth negotiating over: not paused, not removed. Null status
 * is legacy-active, matching `activeIntentLifecycleWhere` elsewhere.
 *
 * A negotiation needs both sides live to be workable, so this gates on the pair
 * rather than on the caller's own intent.
 *
 * @returns A Drizzle predicate over the `intents` table.
 */
function liveIntentWhere() {
  return and(
    isNull(intents.archivedAt),
    or(isNull(intents.status), eq(intents.status, 'active')),
  );
}

/**
 * Persistence for negotiation records and their turn logs.
 */
export class NegotiationDatabaseAdapter {
  /** @param intentId - Intent whose committed lifecycle change affects both seats' eligibility. */
  async notifyIntentNegotiations(intentId: string): Promise<void> {
    try {
      const affected = await db.select({
        initiatorUserId: negotiations.initiatorUserId, initiatorIntentId: negotiations.initiatorIntentId,
        responderUserId: negotiations.responderUserId, responderIntentId: negotiations.responderIntentId,
      }).from(negotiations).where(or(eq(negotiations.initiatorIntentId, intentId), eq(negotiations.responderIntentId, intentId)));
      await publishNegotiationChange(affected.flatMap((row) => [
        { userId: row.initiatorUserId, intentId: row.initiatorIntentId },
        { userId: row.responderUserId, intentId: row.responderIntentId },
      ]));
    } catch (error: unknown) {
      logger.error('Failed to notify negotiations after intent lifecycle change', { intentId, error: String(error) });
    }
  }

  /**
   * Turn every pair discovery scored into an opportunity with a negotiation
   * beside it, and report the ones newly opened.
   *
   * NEVER THROWS PER PAIR. One pair that cannot be opened — a revoked
   * membership, a lost race — must not cost the rest of the run its results,
   * so each is its own transaction and a failure is skipped rather than
   * raised.
   *
   * @param pairs - The scored pairs to open.
   * @returns One entry per pair that became a new opportunity.
   */
  async openCounterparties(pairs: IntentCounterpartyPair[], decide: (pair: NegotiationOpening) => NegotiationOpeningDecision): Promise<OpenedNegotiation[]> {
    const opened: OpenedNegotiation[] = [];
    const seats: { userId: string; intentId: string | null }[] = [];
    for (const pair of pairs) {
      const result = await this.open(pair, decide);
      if (!result) continue;
      opened.push(result);
      // Both seats, not just the one that owes the first turn: the other side
      // is in this negotiation too, and their views list it from now on.
      seats.push({ userId: pair.userA, intentId: pair.intentA }, { userId: pair.userB, intentId: pair.intentB });
    }
    await publishNegotiationChange(seats);
    await publishOpeningTurns(opened, publishUserEvent, (opportunityId, error) => {
      logger.error('Failed to publish opening negotiation turn', { opportunityId, error: String(error) });
    });
    return opened;
  }

  /**
   * Resolve an intent that may hold a seat in a negotiation on this network:
   * unarchived, still discoverable, not private, and shared into the network.
   * A private intent never holds a seat on either side: the counterpart reads
   * a seat's statement word for word.
   *
   * @param intentId - The intent to seat.
   * @param networkId - The network the negotiation would sit in.
   * @returns The intent with its owner, or null when it is not seated there.
   */
  async seatedIntent(
    intentId: string,
    networkId: string,
    options: { visible?: boolean; otherUserId?: string; otherIntentId?: string } = {},
  ): Promise<SeatedIntent | null> {
    const [row] = await db
      .select({ intentId: intents.id, userId: intents.userId })
      .from(intents)
      .innerJoin(intentNetworks, eq(intentNetworks.intentId, intents.id))
      .where(and(
        eq(intents.id, intentId),
        eq(intentNetworks.networkId, networkId),
        isNull(intents.archivedAt),
        activeIntentLifecycleWhere(),
        eq(intents.isPrivate, false),
        ...(options.visible ? [eq(intentNetworks.visibility, 'networks_only' as const)] : []),
        ...(options.otherUserId && options.otherIntentId ? [sql`not exists (
          select 1 from ${schema.intentExclusions}
          where (${schema.intentExclusions.intentId} = ${intentId} and ${schema.intentExclusions.excludedUserId} = ${options.otherUserId})
             or (${schema.intentExclusions.intentId} = ${options.otherIntentId} and ${schema.intentExclusions.excludedUserId} = ${intents.userId})
        )`] : []),
      ))
      .limit(1);
    return row ?? null;
  }

  /**
   * The negotiation already open between a pair, if one is.
   *
   * `open()` reports "already open" and "could not open" the same way, as
   * null. This is how a caller tells them apart.
   *
   * @param pairKey - The pair's canonical key.
   * @returns The open record, or null when the pair has none.
   */
  async findByPairKey(pairKey: string): Promise<OpenedNegotiation | null> {
    const [row] = await db
      .select({
        opportunityId: negotiations.opportunityId,
        negotiationId: negotiations.id,
        initiatorUserId: negotiations.initiatorUserId,
        initiatorIntentId: negotiations.initiatorIntentId,
      })
      .from(negotiations)
      .where(eq(negotiations.pairKey, pairKey))
      .limit(1);
    return row ?? null;
  }

  /**
   * Open one pair.
   *
   * The advisory lock is on the PAIR. Both principals' discovery runs can reach
   * this at the same moment; the second one through must find the first one's
   * negotiation rather than write a second opportunity between the same two
   * intents. The unique index on `pair_key` is the backstop.
   *
   * The initiator is side A — whichever side's run got here first. It owes the
   * first turn, and that turn is the decision to pursue or drop.
   *
   * @param pair - The scored pair to materialize.
   * @returns The opened negotiation, or null when it was already open or could not be opened.
   */
  private async open(pair: IntentCounterpartyPair, decide: (pair: NegotiationOpening) => NegotiationOpeningDecision): Promise<OpenedNegotiation | null> {
    if (pair.userA === pair.userB) return null;
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended(${`opportunity-pair:${pair.pairKey}`}, 0)
          )
        `);

        const [existing] = await tx.select({ id: negotiations.id }).from(negotiations)
          .where(eq(negotiations.pairKey, pair.pairKey)).limit(1);
        if (existing) return null;

        const parties = await tx.select({ id: users.id, email: users.email, emailVerified: users.emailVerified }).from(users)
          .where(inArray(users.id, [pair.userA, pair.userB]));
        const partyA = parties.find((u) => u.id === pair.userA);
        const partyB = parties.find((u) => u.id === pair.userB);
        if (partyA && partyB && sameCanonicalEmail(partyA.email, partyB.email)) return null;

        // A pass is on the person, not the intent: once either of these two
        // people has passed on an opportunity with the other, discovery never
        // pairs them again through some other intent. Only a person who
        // introduces them on purpose can.
        if (pair.detection?.source !== 'introducer') {
          const [passed] = await tx.select({ id: opportunities.id }).from(opportunities)
            .where(and(
              eq(opportunities.status, 'rejected'),
              sql`${opportunities.actors} @> ${JSON.stringify([{ userId: pair.userA }])}::jsonb`,
              sql`${opportunities.actors} @> ${JSON.stringify([{ userId: pair.userB }])}::jsonb`,
            )).limit(1);
          if (passed) return null;
        }

        const seats = await tx.select({ id: intents.id, userId: intents.userId, allowedSeats: intents.allowedSeats }).from(intents)
          .innerJoin(intentNetworks, and(eq(intentNetworks.intentId, intents.id), eq(intentNetworks.networkId, pair.networkId)))
          .innerJoin(networkMembers, and(eq(networkMembers.userId, intents.userId), eq(networkMembers.networkId, pair.networkId)))
          .where(and(inArray(intents.id, pair.via || !pair.intentB ? [pair.intentA] : [pair.intentA, pair.intentB]), liveIntentWhere(),
            ...(!pair.intentB ? [eq(intents.isPrivate, false), eq(intentNetworks.visibility, 'networks_only'),
              isNull(networkMembers.deletedAt), sql`${networkMembers.permissions} && ARRAY['owner', 'member', 'admin']::text[]`] : [])))
          .orderBy(asc(intents.id)).for('share');
        if (pair.via && pair.intentB) {
          // Reached through a person: B's seat is B's own live intent, in no network.
          const [viaSeat] = await tx.select({ id: intents.id, userId: intents.userId, allowedSeats: intents.allowedSeats }).from(intents)
            .where(and(eq(intents.id, pair.intentB), liveIntentWhere())).for('share');
          if (viaSeat) seats.push(viaSeat);
        }
        // Each seated intent must accept this kind of opportunity: introduced
        // or matched directly, and with someone not on Index yet or not.
        const kind = pair.detection?.source === 'introducer' ? 'introducer' as const : 'peer' as const;
        const seatsAllow = seats.every((seat) => {
          const other = seat.userId === pair.userA ? partyB : partyA;
          return allowsSeats(seat.allowedSeats, other?.emailVerified === false ? [kind, 'ghost'] : [kind]);
        });
        const decision = decide({ ...pair, eligible: seatsAllow &&
          seats.some((seat) => seat.id === pair.intentA && seat.userId === pair.userA)
          && (pair.intentB ? seats.some((seat) => seat.id === pair.intentB && seat.userId === pair.userB)
            // An introduced contact, reached through the introducer who holds their email.
            : pair.via ? pair.detection?.source === 'introducer' && pair.detection.createdBy === pair.via
              && await this.ghostIdentityEligible(tx, pair.userB, pair.networkId, pair.intentA, pair.via)
            : pair.detection?.source === 'introducer' && !!pair.introducer
              && pair.introducer.userId !== pair.userA
              && await this.identityEligible(tx, pair.userB, pair.networkId, pair.intentA, pair.introducer.userId)) });
        if (!decision) return null;

        const [row] = await tx.insert(opportunities).values({
          detection: {
            source: pair.detection?.source ?? 'opportunity_graph',
            createdBy: pair.detection?.createdBy ?? 'agent-opportunity-finder',
            triggeredBy: pair.intentA,
            timestamp: new Date().toISOString(),
          },
          actors: [
            { networkId: pair.networkId, userId: pair.userA, role: 'party', intent: pair.intentA },
            pair.via
              ? { via: pair.via, userId: pair.userB, role: 'party', ...(pair.intentB ? { intent: pair.intentB } : {}) }
              : { networkId: pair.networkId, userId: pair.userB, role: 'party', ...(pair.intentB ? { intent: pair.intentB } : {}) },
          ],
          interpretation: {
            category: 'collaboration',
            reasoning: pair.reasoning,
            confidence: pair.score / 100,
            intents: [{ type: 'intent_match', weight: pair.score / 100, detail: 'Match explainer' }],
          },
          context: { networkId: pair.networkId },
          confidence: String(pair.score / 100),
          // Born negotiating. There is no pre-kickoff state any more: the row
          // exists because someone is opening it right now.
          status: decision.opportunityStatus,
          expiresAt: creationDeadline(pair.expiresAt),
          updatedAt: new Date(),
          metadata: { evidence: pair.evidence ?? [], ...(pair.introducer ? { introducer: pair.introducer } : {}) },
        } as never).returning();
        if (!row) return null;
        await seedOpportunityLog(tx, row.id, 'negotiating', [pair.userA, pair.userB]);

        const [negotiation] = await tx.insert(negotiations).values({
          pairKey: pair.pairKey,
          opportunityId: row.id,
          initiatorUserId: pair.userA,
          initiatorIntentId: pair.intentA,
          responderUserId: pair.userB,
          responderIntentId: pair.intentB,
          awaitingUserId: decision.awaitingUserId,
          updatedAt: new Date(),
        }).returning();
        if (!negotiation) return null;

        return {
          opportunityId: row.id,
          negotiationId: negotiation.id,
          initiatorUserId: pair.userA,
          initiatorIntentId: pair.intentA,
        };
      });
    } catch {
      return null;
    }
  }

  /**
   * The caller's negotiations, newest first.
   *
   * @param userId - The seat owner.
   * @param options - Narrow to one intent, or to records still open.
   * @returns One view per negotiation the caller sits in.
   */
  async listForUser(
    userId: string,
    options: { intentId?: string; open?: boolean; counterpartyUserId?: string; limit?: number; offset?: number; withLastTurn?: boolean } = {},
  ): Promise<NegotiationView[]> {
    const conditions = [
      or(eq(negotiations.initiatorUserId, userId), eq(negotiations.responderUserId, userId)),
    ];
    if (options.intentId) {
      const opportunityId = opportunityFromScope(options.intentId);
      conditions.push(opportunityId
        ? and(eq(negotiations.opportunityId, opportunityId), eq(negotiations.responderUserId, userId), isNull(negotiations.responderIntentId))
        : or(eq(negotiations.initiatorIntentId, options.intentId), eq(negotiations.responderIntentId, options.intentId)));
    }
    if (options.counterpartyUserId) {
      conditions.push(or(
        eq(negotiations.initiatorUserId, options.counterpartyUserId),
        eq(negotiations.responderUserId, options.counterpartyUserId),
      ));
    }
    if (options.open) {
      conditions.push(isNull(negotiations.settledAt));
      // Open means workable. A paused or removed intent on either side owes
      // nobody a turn, so it drops out of the queue without settling the
      // record — resuming the intent brings it back.
      conditions.push(inArray(
        negotiations.initiatorIntentId,
        db.select({ id: intents.id }).from(intents).where(liveIntentWhere()),
      ));
      conditions.push(or(isNull(negotiations.responderIntentId), inArray(
        negotiations.responderIntentId,
        db.select({ id: intents.id }).from(intents).where(liveIntentWhere()),
      )));
    }

    let query = db.select().from(negotiations)
      .where(and(...conditions))
      .orderBy(desc(negotiations.updatedAt))
      .$dynamic();
    if (options.limit !== undefined) query = query.limit(options.limit);
    if (options.offset !== undefined) query = query.offset(options.offset);

    return this.toViews(await query, userId, db, { withLastTurn: options.withLastTurn });
  }

  /**
   * Totals across every negotiation one user sits in.
   *
   * @param userId - The seat owner.
   * @returns Distinct counterparties (paired agents), all negotiations, the
   *   unsettled ones, the ones that settled agreed, and the ones whose
   *   opportunity both people accepted.
   */
  async statsForUser(userId: string): Promise<NegotiationStats> {
    const counterparty = sql`case when ${negotiations.initiatorUserId} = ${userId} then ${negotiations.responderUserId} else ${negotiations.initiatorUserId} end`;
    const [row] = await db.select({
      pairedAgents: sql<number>`count(distinct ${counterparty})::int`,
      negotiations: sql<number>`count(*)::int`,
      inProgress: sql<number>`(count(*) filter (where ${negotiations.settledAt} is null))::int`,
      agreed: sql<number>`(count(*) filter (where ${negotiations.outcome} = 'agreed'))::int`,
      connected: sql<number>`(count(*) filter (where ${opportunities.status} = 'accepted'))::int`,
    })
      .from(negotiations)
      .innerJoin(opportunities, eq(opportunities.id, negotiations.opportunityId))
      .where(or(eq(negotiations.initiatorUserId, userId), eq(negotiations.responderUserId, userId)));
    return row ?? { pairedAgents: 0, negotiations: 0, inProgress: 0, agreed: 0, connected: 0 };
  }

  /**
   * Scan one intent's negotiations, including eligibility changes outside the negotiation row.
   *
   * @param userId - The seat owner.
   * @param intentId - The intent bound to the agent session.
   * @returns IDs, precise database change versions, and current eligibility.
   */
  async scanForIntent(userId: string, intentId: string): Promise<NegotiationScanRecord[]> {
    const networkId = sql<string>`nullif(${opportunities.context}->>'networkId', '')`;
    const introducer = sql<string>`(${opportunities.detection}->>'createdBy')`;
    // Match state(): both live intents must still belong to their seats and be
    // assigned to the opportunity's network with a membership for each owner.
    const eligibleSeats = [
      { intentId: negotiations.initiatorIntentId, userId: negotiations.initiatorUserId },
      { intentId: negotiations.responderIntentId, userId: negotiations.responderUserId },
    ].map((seat) => sql<boolean>`exists (${db.select({ id: intents.id }).from(intents)
      .innerJoin(intentNetworks, and(eq(intentNetworks.intentId, intents.id), eq(intentNetworks.networkId, networkId)))
      .innerJoin(networkMembers, and(eq(networkMembers.userId, intents.userId), eq(networkMembers.networkId, networkId)))
      .where(and(eq(intents.id, seat.intentId), eq(intents.userId, seat.userId), liveIntentWhere()))})`);

    eligibleSeats[0] = sql<boolean>`${eligibleSeats[0]} and (${negotiations.responderIntentId} is not null or exists (
      select 1 from ${intents} initiating
      join ${networkMembers} membership on membership.user_id = initiating.user_id
      where initiating.id = ${negotiations.initiatorIntentId} and initiating.is_private = false
        and membership.network_id = ${networkId} and membership.deleted_at is null
        and membership.permissions && ARRAY['owner', 'member', 'admin']::text[]
    ))`;
    eligibleSeats[1] = sql<boolean>`(${eligibleSeats[1]} or (${negotiations.responderIntentId} is null and exists (
      select 1 from ${users} identity_user
      join ${networkMembers} membership on membership.user_id = identity_user.id
      where identity_user.id = ${negotiations.responderUserId} and identity_user.deleted_at is null
        and identity_user.email_verified = true and membership.network_id = ${networkId}
        and exists (select 1 from ${schema.networks} n where n.id = ${networkId} and n.deleted_at is null)
        and membership.deleted_at is null and membership.permissions && ARRAY['owner', 'member', 'admin']::text[]
        and not exists (select 1 from ${schema.intentExclusions} exclusion
          where exclusion.intent_id = ${negotiations.initiatorIntentId} and exclusion.excluded_user_id = identity_user.id)
    )) or (${negotiations.responderIntentId} is null and ${opportunities.detection}->>'source' = 'introducer' and exists (
      -- Mirrors ghostIdentityEligible: an introduced contact, only through the introducer who holds their email.
      select 1 from ${users} ghost
      where ghost.id = ${negotiations.responderUserId} and ghost.deleted_at is null and ghost.email_verified = false
        and ghost.id <> ${introducer}
        and exists (select 1 from ${networkMembers} introducing
          where introducing.user_id = ${introducer} and introducing.network_id = ${networkId}
            and introducing.deleted_at is null and introducing.permissions && ARRAY['owner', 'member', 'admin']::text[])
        and exists (select 1 from ${schema.networks} n where n.id = ${networkId} and n.deleted_at is null)
        and exists (select 1 from ${intents} initiating
          where initiating.id = ${negotiations.initiatorIntentId} and initiating.user_id <> ${introducer})
        and exists (select 1 from ${schema.contacts} contact
          where contact.owner_user_id = ${introducer} and contact.email = lower(ghost.email)
            and contact.removed_at is null and contact.excluded_at is null)
        and not exists (select 1 from ${schema.intentExclusions} exclusion
          where exclusion.intent_id = ${negotiations.initiatorIntentId} and exclusion.excluded_user_id = ghost.id)
        and not exists (select 1 from ${schema.introducerExclusions} barred
          join ${intents} barred_intent on barred_intent.user_id = barred.excluded_user_id
          where barred.introducer_user_id = ${introducer} and barred_intent.id = ${negotiations.initiatorIntentId})
    )))`;
    const opportunityId = opportunityFromScope(intentId);
    return db.select({
      opportunityId: negotiations.opportunityId,
      // Keep Postgres timestamp precision rather than truncating it to JavaScript milliseconds.
      version: sql<string>`${negotiations.updatedAt}::text`,
      eligible: sql<boolean>`${and(eq(opportunities.status, 'negotiating'), ...eligibleSeats)}`,
    }).from(negotiations)
      .innerJoin(opportunities, eq(opportunities.id, negotiations.opportunityId))
      .where(opportunityId
        ? and(eq(negotiations.opportunityId, opportunityId), eq(negotiations.responderUserId, userId), isNull(negotiations.responderIntentId))
        : or(
          and(eq(negotiations.initiatorUserId, userId), eq(negotiations.initiatorIntentId, intentId)),
          and(eq(negotiations.responderUserId, userId), eq(negotiations.responderIntentId, intentId)),
        ))
      .orderBy(desc(negotiations.updatedAt));
  }

  /**
   * One negotiation with its full turn log.
   *
   * @param opportunityId - The opportunity this negotiation belongs to.
   * @param userId - The caller, who must own one of the two seats.
   * @returns The record as that seat sees it, or null when absent or not theirs.
   */
  async getForUser(opportunityId: string, userId: string): Promise<(NegotiationDetail & { state: NegotiationState }) | null> {
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(negotiations)
        .where(eq(negotiations.opportunityId, opportunityId)).limit(1).for('share');
      if (!row || (row.initiatorUserId !== userId && row.responderUserId !== userId)) return null;
      const [view] = await this.toViews([row], userId, tx);
      if (!view) return null;
      const turns = await tx.select().from(negotiationTurns).where(eq(negotiationTurns.negotiationId, row.id))
        .orderBy(asc(negotiationTurns.turnIndex));
      return { ...view, turnCount: turns.length, turns, state: await this.state(tx, row) };
    });
  }

  /**
   * Append one turn and apply its effect, in a single transaction.
   *
   * Turn order is validated against the log read inside the transaction, and
   * the unique index on `(negotiation_id, turn_index)` settles any race that
   * slips past it: the loser sees a unique violation and is told to re-read.
   *
   * @param opportunityId - The negotiation's opportunity.
   * @param callerUserId - The seat submitting.
   * @param turn - The decision and its message.
   * @param execution - Hosted lease or external executor binding to fence before applying a decision.
   *   An unnamed caller is the hosted seat and is refused while an external negotiator holds it.
   * @returns The applied turn, or the reason it was refused.
   * @throws RuntimeConflictError when the named agent is no longer selected, or an unnamed caller writes while an external negotiator is selected.
   */
  async commitNegotiationTurn(
    opportunityId: string,
    callerUserId: string,
    turn: NegotiationTurnInput,
    decide: (state: NegotiationState | null) => NegotiationDecision,
    execution?: NegotiationExecution,
  ): Promise<NegotiationDecision> {
    try {
      return await db.transaction(async (tx) => {
        const negotiation = await this.lockForSeat(tx, opportunityId, callerUserId, execution);
        if (negotiation && turn.clientTurnId) {
          // A retry of a committed submission replays it instead of being
          // refused as not_your_turn; nothing is appended and no side effect
          // re-fires. The same id from another seat or with another payload is
          // a reused key, which only a re-read can untangle.
          const [committed] = await tx.select().from(negotiationTurns).where(and(
            eq(negotiationTurns.negotiationId, negotiation.id), eq(negotiationTurns.clientTurnId, turn.clientTurnId),
          )).limit(1);
          if (committed) {
            if (committed.seatUserId !== callerUserId || committed.action !== turn.action
              || committed.message !== turn.message.trim()) return { ok: false, rejection: 'raced' };
            return {
              ok: true, replayed: true, turnIndex: committed.turnIndex,
              awaitingUserId: negotiation.awaitingUserId, outcome: negotiation.outcome === 'agreed' ? 'agreed' : null,
              opportunityStatus: negotiation.outcome === 'agreed' ? 'pending' : 'negotiating', roundEnded: null,
            };
          }
        }
        const state = negotiation ? await this.state(tx, negotiation, true) : null;
        const decision = decide(state);
        if (!decision.ok || !negotiation) return decision;
        // Index's own seat works only for members who are around. An external
        // negotiator calling is its owner acting, so it is never held here.
        const hostedSeat = !(execution && 'agentId' in execution);
        if (hostedSeat && await isDormant(callerUserId, tx)) return { ok: false, rejection: 'owner_dormant' };
        // Nor for a member with no intro yet (see profile-hold). Index's own agent
        // already stops on its own; this is the backstop, so it shares the rejection.
        if (hostedSeat && await isProfileHeld(callerUserId, tx)) return { ok: false, rejection: 'owner_dormant' };
        // An agreement costs each side $0.50, from each side's own agent's
        // budget. A proposal is the commitment to pay if it is accepted, so it
        // is reserved against the proposer's cap when made; the accept then
        // charges both, and only the accepting side can be refused at that
        // point. Charges come before the turn, so a refusal leaves no turn.
        if (budgetEnabled()) {
          const callerAgent = execution && 'agentId' in execution ? execution.agentId : HOSTED_AGENT_ID;
          const callerIsInitiator = negotiation.initiatorUserId === callerUserId;
          const callerIntent = callerIsInitiator ? negotiation.initiatorIntentId : negotiation.responderIntentId;
          if (turn.action === 'propose' && decision.outcome !== 'agreed'
            && !await AgentBudgetDatabaseAdapter.canPropose(tx, callerUserId, callerAgent, opportunityId)) {
            return { ok: false, rejection: 'budget_exhausted' };
          }
          if (decision.outcome === 'agreed' && turn.action === 'accept') {
            if (!await AgentBudgetDatabaseAdapter.chargeAccept(tx, callerUserId, callerAgent, opportunityId, callerIntent)) {
              return { ok: false, rejection: 'budget_exhausted' };
            }
            const proposer = callerIsInitiator ? negotiation.responderUserId : negotiation.initiatorUserId;
            const proposerIntent = callerIsInitiator ? negotiation.responderIntentId : negotiation.initiatorIntentId;
            await AgentBudgetDatabaseAdapter.chargeProposer(tx, proposer, await AgentBudgetDatabaseAdapter.executorOf(tx, proposer), opportunityId, proposerIntent);
          }
        }
        await tx.insert(negotiationTurns).values({
          negotiationId: negotiation.id, turnIndex: decision.turnIndex,
          seatUserId: callerUserId, action: turn.action, message: turn.message.trim(),
          ...(turn.clientTurnId ? { clientTurnId: turn.clientTurnId } : {}),
        });
        const now = new Date();
        await tx.update(negotiations).set({
          awaitingUserId: decision.awaitingUserId, outcome: decision.outcome,
          settledAt: decision.outcome ? now : null, updatedAt: now,
        }).where(eq(negotiations.id, negotiation.id));
        if (decision.opportunityStatus === 'pending') {
          const applied = await applyOpportunityEvent(tx, opportunityId, { type: 'agreed', actorUserId: null });
          if (!applied.ok) throw new Error(applied.error);
        }
        return decision;
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { ok: false, rejection: 'raced' };
      throw error;
    }
  }

  /**
   * Hand the caller's seat the first turn of a new round on a negotiation
   * paused between rounds, in a single transaction.
   *
   * The seat's executor decides to resume, because its owner added context
   * that bears on this pair; nothing here judges that. The same executor fence
   * as a turn applies, so a seat cannot be resumed by a negotiator it no
   * longer selects.
   *
   * @param opportunityId - The negotiation's opportunity.
   * @param callerUserId - The seat resuming.
   * @param decide - Protocol policy over the locked state.
   * @param execution - Hosted lease or external executor binding; unnamed is the hosted seat.
   * @returns The seat now holding the turn, or why it may not resume.
   * @throws RuntimeConflictError when the named agent is no longer selected, or an unnamed caller resumes while an external negotiator is selected.
   */
  async commitNegotiationResume(
    opportunityId: string,
    callerUserId: string,
    decide: (state: NegotiationState | null) => NegotiationResumeDecision,
    execution?: NegotiationExecution,
  ): Promise<NegotiationResumeDecision> {
    return db.transaction(async (tx) => {
      const negotiation = await this.lockForSeat(tx, opportunityId, callerUserId, execution);
      const decision = decide(negotiation ? await this.state(tx, negotiation, true) : null);
      if (!decision.ok || !negotiation) return decision;
      await tx.update(negotiations).set({ awaitingUserId: decision.awaitingUserId, updatedAt: new Date() })
        .where(eq(negotiations.id, negotiation.id));
      return decision;
    });
  }

  /**
   * Fence the caller's executor and lock its negotiation for a write.
   *
   * @param execution - Hosted lease or external executor binding to fence before applying a decision.
   *   An unnamed caller is the hosted seat and is refused while an external negotiator holds it.
   * @returns The negotiation row locked for update, or undefined when there is none.
   * @throws RuntimeConflictError when the named agent is no longer selected, or an unnamed caller writes while an external negotiator is selected.
   */
  private async lockForSeat(tx: Transaction, opportunityId: string, callerUserId: string, execution?: NegotiationExecution): Promise<NegotiationRow | undefined> {
    if (execution) {
      if (execution.userId !== callerUserId) throw new Error('Execution belongs to another principal.');
      if ('agentId' in execution) {
        // Share the selection transaction's owner lock: handover and an
        // external write cannot both commit using the old executor binding.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-runtime:${callerUserId}`}, 0))`);
        const [selected] = await tx.select({ id: schema.agents.id }).from(schema.agents).where(and(
          eq(schema.agents.id, execution.agentId), eq(schema.agents.ownerId, callerUserId),
          eq(schema.agents.type, 'external'), eq(schema.agents.status, 'active'),
          eq(schema.agents.handleNegotiations, true), isNull(schema.agents.deletedAt),
        ));
        if (!selected) throw new RuntimeConflictError();
      } else {
        await AgentSessionDatabaseAdapter.assertOwner(tx, execution);
      }
    } else {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-runtime:${callerUserId}`}, 0))`);
      const [selected] = await tx.select({ id: schema.agents.id }).from(schema.agents).where(and(
        eq(schema.agents.ownerId, callerUserId), eq(schema.agents.type, 'external'),
        eq(schema.agents.handleNegotiations, true), isNull(schema.agents.deletedAt),
      ));
      if (selected) throw new RuntimeConflictError();
    }
    const [negotiation] = await tx.select().from(negotiations)
      .where(eq(negotiations.opportunityId, opportunityId)).limit(1).for('update');
    if (execution && 'intentId' in execution && negotiation && (negotiation.initiatorUserId === callerUserId ? negotiation.initiatorIntentId : negotiation.responderIntentId) !== execution.intentId) throw new Error('Execution belongs to another intent.');
    return negotiation;
  }

  /** @param opportunityId - Match identity. @param userId - Reading seat. @returns Current facts for protocol observation. */
  async readNegotiationState(opportunityId: string, userId: string): Promise<NegotiationState | null> {
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(negotiations).where(eq(negotiations.opportunityId, opportunityId)).limit(1);
      if (!row || (row.initiatorUserId !== userId && row.responderUserId !== userId)) return null;
      return this.state(tx, row);
    });
  }

  private async state(tx: Transaction, row: NegotiationRow, lock = false): Promise<NegotiationState> {
    const [opportunity] = await tx.select({ context: opportunities.context, status: opportunities.status, detection: opportunities.detection }).from(opportunities)
      .where(eq(opportunities.id, row.opportunityId));
    const networkId = (opportunity?.context as { networkId?: string } | null)?.networkId;
    const detection = opportunity?.detection as { source?: string; createdBy?: string } | null | undefined;
    let eligible = false;
    if (networkId) {
      let query = tx.select({ id: intents.id, userId: intents.userId }).from(intents)
        .innerJoin(intentNetworks, and(eq(intentNetworks.intentId, intents.id), eq(intentNetworks.networkId, networkId)))
        .innerJoin(networkMembers, and(eq(networkMembers.userId, intents.userId), eq(networkMembers.networkId, networkId)))
        .where(and(inArray(intents.id, [row.initiatorIntentId, ...(row.responderIntentId ? [row.responderIntentId] : [])]), liveIntentWhere(),
          ...(!row.responderIntentId ? [eq(intents.isPrivate, false), isNull(networkMembers.deletedAt),
            sql`${networkMembers.permissions} && ARRAY['owner', 'member', 'admin']::text[]`] : [])))
        .orderBy(asc(intents.id)).$dynamic();
      if (lock) query = query.for('share');
      const seats = await query;
      eligible = opportunity?.status === 'negotiating'
        && seats.some((seat) => seat.id === row.initiatorIntentId && seat.userId === row.initiatorUserId)
        && (row.responderIntentId ? seats.some((seat) => seat.id === row.responderIntentId && seat.userId === row.responderUserId)
          : await this.identityEligible(tx, row.responderUserId, networkId, row.initiatorIntentId)
            || (detection?.source === 'introducer' && !!detection.createdBy
              && await this.ghostIdentityEligible(tx, row.responderUserId, networkId, row.initiatorIntentId, detection.createdBy)));
    }
    const turns = await tx.select().from(negotiationTurns).where(eq(negotiationTurns.negotiationId, row.id)).orderBy(asc(negotiationTurns.turnIndex));
    return { initiatorUserId: row.initiatorUserId, responderUserId: row.responderUserId,
      awaitingUserId: row.awaitingUserId, outcome: row.outcome, settled: row.settledAt !== null, eligible, turns };
  }

  /**
   * The turn log behind one opportunity, projected onto the reading seat.
   *
   * This is the protocol's `NegotiationContextDatabase`: what the card
   * presenter reads to explain why an opportunity surfaced.
   *
   * @param opportunityId - The opportunity being presented.
   * @param viewerUserId - Who the card is for.
   * @returns The outcome and turns, or null when the viewer holds no seat.
   */
  async readNegotiationContext(
    opportunityId: string,
    viewerUserId: string,
  ): Promise<{ outcome: NegotiationOutcome | null; turns: Array<{ action: NegotiationTurnAction; message: string; own: boolean }> } | null> {
    const [negotiation] = await db.select().from(negotiations)
      .where(eq(negotiations.opportunityId, opportunityId)).limit(1);
    if (!negotiation) return null;
    if (negotiation.initiatorUserId !== viewerUserId && negotiation.responderUserId !== viewerUserId) return null;

    const turns = await db.select().from(negotiationTurns)
      .where(eq(negotiationTurns.negotiationId, negotiation.id))
      .orderBy(asc(negotiationTurns.turnIndex));

    return {
      outcome: negotiation.outcome,
      turns: turns.map((turn) => ({
        action: turn.action,
        message: turn.message,
        own: turn.seatUserId === viewerUserId,
      })),
    };
  }

  /**
   * Close open negotiations and refresh both seats after their opportunities change.
   *
   * Index closes a negotiation itself when consent, an archive, or expiry ends
   * the opportunity underneath it. Existing settlements stay unchanged, but
   * both seats still need to refresh the opportunity's human decision state.
   *
   * @param opportunityIds - Opportunities whose status changes have committed.
   */
  async closeForOpportunities(opportunityIds: string[]): Promise<void> {
    if (opportunityIds.length === 0) return;
    await db.update(negotiations)
      .set({ outcome: 'closed', settledAt: new Date(), awaitingUserId: null, updatedAt: new Date() })
      .where(and(
        inArray(negotiations.opportunityId, opportunityIds),
        isNull(negotiations.settledAt),
      ));
    const affected = await db.select({
      opportunityId: negotiations.opportunityId,
      initiatorUserId: negotiations.initiatorUserId, initiatorIntentId: negotiations.initiatorIntentId,
      responderUserId: negotiations.responderUserId, responderIntentId: negotiations.responderIntentId,
    }).from(negotiations).where(inArray(negotiations.opportunityId, opportunityIds));
    await Promise.all(affected.map((row) => publishNegotiationChange([
      { userId: row.initiatorUserId, intentId: row.initiatorIntentId },
      { userId: row.responderUserId, intentId: row.responderIntentId },
    ], row.opportunityId)));
  }

  /** Identity seats are existing verified members; introduction never grants access. */
  private async identityEligible(connection: typeof db | Transaction, userId: string, networkId: string, intentId: string, introducerId?: string): Promise<boolean> {
    const [member] = await connection.select({ id: users.id }).from(users)
      .innerJoin(networkMembers, and(eq(networkMembers.userId, users.id), eq(networkMembers.networkId, networkId)))
      .where(and(eq(users.id, userId), isNull(users.deletedAt), eq(users.emailVerified, true),
        isNull(networkMembers.deletedAt), sql`${networkMembers.permissions} && ARRAY['owner', 'member', 'admin']::text[]`,
        sql`exists (select 1 from ${schema.networks} n where n.id = ${networkId} and n.deleted_at is null)`,
        sql`not exists (select 1 from ${schema.intentExclusions} where ${schema.intentExclusions.intentId} = ${intentId} and ${schema.intentExclusions.excludedUserId} = ${userId})`,
      )).limit(1);
    if (!member) return false;
    if (introducerId) {
      const [introducer] = await connection.select({ id: networkMembers.userId }).from(networkMembers)
        .where(and(eq(networkMembers.userId, introducerId), eq(networkMembers.networkId, networkId), isNull(networkMembers.deletedAt),
          sql`${networkMembers.permissions} && ARRAY['owner', 'member', 'admin']::text[]`)).limit(1);
      if (!introducer || introducerId === userId) return false;
    }
    return true;
  }

  /**
   * Introduced contacts (ghosts) are unverified and in no network, so they can
   * never pass `identityEligible`. They hold an identity seat only through the
   * introducer whose own contacts hold their email: nobody else can reach them,
   * and being reached grants them nothing else. Mirrored in `scanForIntent`.
   */
  private async ghostIdentityEligible(connection: typeof db | Transaction, userId: string, networkId: string, intentId: string, introducerId: string): Promise<boolean> {
    if (introducerId === userId) return false;
    const [ghost] = await connection.select({ id: users.id }).from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt), eq(users.emailVerified, false),
        sql`exists (select 1 from ${networkMembers} introducing where introducing.user_id = ${introducerId} and introducing.network_id = ${networkId}
          and introducing.deleted_at is null and introducing.permissions && ARRAY['owner', 'member', 'admin']::text[])`,
        sql`exists (select 1 from ${schema.networks} n where n.id = ${networkId} and n.deleted_at is null)`,
        sql`exists (select 1 from ${intents} initiating where initiating.id = ${intentId} and initiating.user_id <> ${introducerId})`,
        sql`exists (select 1 from ${schema.contacts} contact where contact.owner_user_id = ${introducerId} and contact.email = lower(${users.email})
          and contact.removed_at is null and contact.excluded_at is null)`,
        sql`not exists (select 1 from ${schema.intentExclusions} exclusion where exclusion.intent_id = ${intentId} and exclusion.excluded_user_id = ${userId})`,
        sql`not exists (select 1 from ${schema.introducerExclusions} barred join ${intents} barred_intent on barred_intent.user_id = barred.excluded_user_id
          where barred.introducer_user_id = ${introducerId} and barred_intent.id = ${intentId})`,
      )).limit(1);
    return !!ghost;
  }

  async seatedIdentity(userId: string, networkId: string, intentId: string): Promise<boolean> {
    return this.identityEligible(db, userId, networkId, intentId);
  }

  /** Resolve each row into the shape its reader's seat is allowed to see. */
  private async toViews(
    rows: NegotiationRow[],
    userId: string,
    connection: typeof db | Transaction = db,
    { withLastTurn = false }: { withLastTurn?: boolean } = {},
  ): Promise<NegotiationView[]> {
    if (rows.length === 0) return [];

    const counterpartOf = (row: NegotiationRow) => row.initiatorUserId === userId
      ? { userId: row.responderUserId, intentId: row.responderIntentId, ownIntentId: row.initiatorIntentId }
      : { userId: row.initiatorUserId, intentId: row.initiatorIntentId, ownIntentId: row.responderIntentId };

    const counterparts = rows.map(counterpartOf);
    const introducer = sql`${opportunities.metadata}->'introducer'`;
    const [people, statements, turnCounts, introducers, lastTurns, deadlines] = await Promise.all([
      connection.select({ id: users.id, name: users.name, avatar: users.avatar, intro: users.intro, location: users.location }).from(users)
        .where(inArray(users.id, [...new Set(counterparts.map((c) => c.userId))])),
      // A private intent's wording never crosses, even on a negotiation it
      // opened before it was made private.
      connection.select({ id: intents.id, payload: intents.payload, summary: intents.summary }).from(intents)
        .where(and(inArray(intents.id, [...new Set(counterparts.flatMap((c) => c.intentId ? [c.intentId] : []))]), eq(intents.isPrivate, false))),
      connection.select({ negotiationId: negotiationTurns.negotiationId, count: count() })
        .from(negotiationTurns)
        .where(inArray(negotiationTurns.negotiationId, rows.map((row) => row.id)))
        .groupBy(negotiationTurns.negotiationId),
      connection.select({
        id: opportunities.id,
        userId: sql<string>`${introducer}->>'userId'`,
        name: users.name,
        context: sql<string>`${introducer}->>'context'`,
      })
        .from(opportunities)
        .leftJoin(users, sql`${users.id} = ${introducer}->>'userId'`)
        .where(and(
          inArray(opportunities.id, rows.map((row) => row.opportunityId)),
          sql`${introducer} IS NOT NULL`,
        )),
      withLastTurn
        ? connection.selectDistinctOn([negotiationTurns.negotiationId], {
          negotiationId: negotiationTurns.negotiationId,
          seatUserId: negotiationTurns.seatUserId,
          action: negotiationTurns.action,
          message: negotiationTurns.message,
          createdAt: negotiationTurns.createdAt,
        })
          .from(negotiationTurns)
          .where(inArray(negotiationTurns.negotiationId, rows.map((row) => row.id)))
          .orderBy(negotiationTurns.negotiationId, desc(negotiationTurns.turnIndex))
        : Promise.resolve([]),
      connection.select({ id: opportunities.id, at: opportunityExpiration(opportunities.status, opportunities.expiresAt) })
        .from(opportunities).where(inArray(opportunities.id, rows.map((row) => row.opportunityId))),
    ]);
    const deadlineById = new Map(deadlines.map((row) => [row.id, row.at ? new Date(row.at) : null]));
    const personById = new Map(people.map((row) => [row.id, row]));
    const statementById = new Map(statements.map((row) => [row.id, row.summary ?? row.payload]));
    const turnCountById = new Map(turnCounts.map((row) => [row.negotiationId, row.count]));
    const introducerById = new Map(introducers.map(({ id, userId, name, context }) => [id, { userId, name, context }]));
    const lastTurnById = new Map(lastTurns.map(({ negotiationId, ...turn }) => [negotiationId, turn]));

    return rows.map((row) => {
      const counterpart = counterpartOf(row);
      const person = personById.get(counterpart.userId);
      return {
        id: row.id,
        opportunityId: row.opportunityId,
        intentId: counterpart.ownIntentId,
        awaitingUserId: row.awaitingUserId,
        outcome: row.outcome,
        settledAt: row.settledAt,
        turnCount: turnCountById.get(row.id) ?? 0,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        introducer: introducerById.get(row.opportunityId) ?? null,
        expiresAt: deadlineById.get(row.opportunityId) ?? null,
        ...(withLastTurn ? { lastTurn: lastTurnById.get(row.id) ?? null } : {}),
        counterparty: {
          intentId: counterpart.intentId,
          userId: counterpart.userId,
          name: person?.name ?? null,
          avatar: person?.avatar ?? null,
          bio: person?.intro ?? null,
          location: person?.location ?? null,
          statement: statementById.get(counterpart.intentId ?? '') ?? '',
        },
      };
    });
  }
}

export const negotiationDatabaseAdapter = new NegotiationDatabaseAdapter();

/**
 * Owners with an opening still at turn zero and theirs to take: negotiations
 * their agent opened but held because no proposal slot was free. The refill
 * sweep reads this to give freed slots to them without waiting on an event.
 *
 * @returns Distinct owner ids.
 */
export async function listOwnersWithHeldOpenings(): Promise<string[]> {
  const rows = await db.selectDistinct({ userId: negotiations.awaitingUserId }).from(negotiations)
    .innerJoin(opportunities, eq(opportunities.id, negotiations.opportunityId))
    .where(and(
      isNull(negotiations.settledAt),
      eq(opportunities.status, 'negotiating'),
      sql`${negotiations.awaitingUserId} is not null`,
      sql`not exists (select 1 from ${negotiationTurns} t where t.negotiation_id = ${negotiations.id})`,
    ));
  return rows.flatMap((row) => row.userId ? [row.userId] : []);
}
