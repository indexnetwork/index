import { EventEmitter } from 'events';
import { log } from '../lib/log';
import { listOpportunityCards, presentOpportunityCard, type UserInfo, canUserSeeOpportunity, getPrimaryActionLabel, OpportunityPresenter, gatherPresenterContext, type PresenterDatabase, buildApiChatContextCacheKey } from '@indexnetwork/protocol';
import type { OpportunityControllerDatabase, OpportunityCardsDatabase, Opportunity, OpportunityStatus, OpportunityCache, OpportunityLogEvent } from '@indexnetwork/protocol';
import { emitOpportunityTransitionBestEffort } from '../events/opportunity.event';
import { appendClientOpportunityEvent, committedActorIdsByOpportunity, recordOpportunityEvent } from '../lib/opportunity/opportunity.command';
import type { ClientEvent } from '../lib/opportunity/opportunity-event.policy';

import { ChatDatabaseAdapter, chatDatabaseAdapter, userDatabaseAdapter } from '../adapters/database.adapter';
import { negotiationDatabaseAdapter, type NegotiationDatabaseAdapter } from '../adapters/negotiation.database.adapter';
import { RedisCacheAdapter } from '../adapters/cache.adapter';
import { cardToPresentedOpportunity, chatCardToPresentedOpportunity, type PresentedOpportunity, type PresentedOpportunityList } from '../lib/opportunity/opportunity.presentation';
import { scheduleOpportunityPresentationPreload } from '../lib/opportunity/opportunity.preload';

const logger = log.service.from("OpportunityService");
const startChatLogger = log.service.from("OpportunityService.startChat");
const updateStatusLogger = log.service.from("OpportunityService.updateOpportunityStatus");

/**
 * Lifecycle statuses surfaced in the default opportunity list (when no explicit
 * `status` filter is given). This is everything a user currently sees EXCEPT the
 * terminal-stale `expired` and `rejected`, which otherwise clutter the live list
 * inline with active matches (IND-254). A caller can still request a single
 * terminal status explicitly (e.g. `?status=expired`) for a history view — that
 * path bypasses this default.
 */
const DEFAULT_LIST_STATUSES: OpportunityStatus[] = ['negotiating', 'pending', 'accepted'];

/** Mark whether each peer has verified their email. */
async function flagUnverifiedPeers(presented: PresentedOpportunity[]): Promise<PresentedOpportunity[]> {
  const unverified = await userDatabaseAdapter.findUnverifiedIds(presented.map((o) => o.peer.userId).filter(Boolean));
  return presented.map((o) => ({ ...o, peer: { ...o.peer, emailVerified: !unverified.has(o.peer.userId) } }));
}

const TOPIC_MAX = 100;
const TOPIC_MIN = 60;

/**
 * A one-line title for a negotiation still running, from the latest proposal
 * (counters tend to open with thanks), else the latest turn: whole sentences
 * until it says something (a bare "I'm reaching out on behalf of X." doesn't),
 * cut at a word near 100 chars.
 */
function proposalTopic(turns: Array<{ action: string; message: string }>): string | null {
  const turn = [...turns].reverse().find((t) => t.action === 'propose') ?? turns.at(-1);
  const text = turn?.message.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const sentences = text.match(/[^.?!]+[.?!]+(?=\s|$)|[^.?!]+$/g) ?? [text];
  let topic = '';
  for (const sentence of sentences) {
    topic = `${topic} ${sentence.trim()}`.trim();
    if (topic.length >= TOPIC_MIN) break;
  }
  if (topic.length <= TOPIC_MAX) return topic;
  const cut = topic.slice(0, TOPIC_MAX);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > TOPIC_MIN ? space : TOPIC_MAX).replace(/[,;:.]$/, '')}…`;
}

function sanitizeOpportunityForResponse<T extends Opportunity>(opportunity: T): T {
  return {
    ...opportunity,
    interpretation: {
      ...opportunity.interpretation,
      reasoning: '',
    },
  };
}

interface OpportunityStatusUpdateResult {
  opportunity: PresentedOpportunity;
  counterpartUserId?: string;
}

interface IntentScopeOptions {
  intentId?: string;
}

function matchesSelectedIntentScope(
  opportunity: Pick<Opportunity, 'detection' | 'actors'>,
  userId: string,
  intentId?: string,
): boolean {
  if (!intentId) return true;
  if (opportunity.detection?.triggeredBy === intentId) return true;
  return opportunity.actors.some((actor) => actor.userId === userId && actor.intent === intentId);
}

interface MatchProvenanceInput {
  opportunityId: string;
  intents: Array<{ userId: string; intentId: string }>;
  recordedAt: string;
}

type MatchProvenanceDatabase = OpportunityControllerDatabase & {
  appendMatchProvenance(conversationId: string, provenance: MatchProvenanceInput): Promise<void>;
};

/** `onlyUserId` keeps just that person's intent, so the other side learns nothing before they commit. */
function buildMatchProvenance(opportunity: Pick<Opportunity, 'id' | 'actors'>, onlyUserId?: string): MatchProvenanceInput {
  return {
    opportunityId: opportunity.id,
    intents: opportunity.actors
      .filter((actor) => !onlyUserId || actor.userId === onlyUserId)
      .filter((actor): actor is typeof actor & { intent: string } => typeof actor.intent === 'string' && actor.intent.length > 0)
      .map((actor) => ({ userId: actor.userId, intentId: actor.intent })),
    recordedAt: new Date().toISOString(),
  };
}

async function appendMatchProvenance(
  database: OpportunityControllerDatabase,
  conversationId: string,
  provenance: MatchProvenanceInput,
): Promise<void> {
  await (database as MatchProvenanceDatabase).appendMatchProvenance(conversationId, provenance);
}

/** Events emitted after opportunity lifecycle changes (e.g. create, expire). */
export type OpportunityCreatedPayload = { opportunity: Opportunity };
export type OpportunityExpiredPayload = { opportunity: Opportunity };

export class OpportunityServiceEvents extends EventEmitter {
  override emit(event: 'created', payload: OpportunityCreatedPayload): boolean;
  override emit(event: 'expired', payload: OpportunityExpiredPayload): boolean;
  override emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }
}

/**
 * OpportunityService
 *
 * Manages opportunity operations including discovery, listing, and creation.
 * Uses OpportunityControllerDatabase adapter for database operations.
 * Reads and updates opportunities produced by host-run discovery.
 * Emits opportunity events (created, expired) after transactional writes so subscribers see consistent state.
 *
 * RESPONSIBILITIES:
 * - List opportunities for users and networks
 * - Get and present individual opportunities
 * - Create manual opportunities
 * - Update opportunity status
 */
const CHAT_CACHE_TTL = 24 * 60 * 60; // 24 hours in seconds

interface ChatCardCached {
  opportunityId: string;
  headline: string;
  personalizedSummary: string;
  narratorRemark: string;
  peerName: string;
  peerAvatar: string | null;
  acceptedAt: string | null;
  status?: OpportunityStatus;
  /** When the match was found. */
  createdAt?: string;
  /** One third-person sentence per person, for the note inside their chat. */
  contextSides?: { viewer: string; peer: string };
}

/**
 * Resolve the counterpart actor for a viewer: the first other actor
 * other than the viewer, falling back to the first non-viewer actor of any role.
 * Returns `undefined` when the viewer is the only actor.
 */
function resolveCounterpart<A extends { userId: string; role: string }>(
  actors: A[],
  viewerId: string,
): A | undefined {
  return (
    actors.find((a) => a.userId !== viewerId)
    ?? actors.find((a) => a.userId !== viewerId)
  );
}

interface OpportunityPresentationDeps {
  presenter?: OpportunityPresenter;
  presenterDatabase?: PresenterDatabase;
  gatherContext?: typeof gatherPresenterContext;
}

export class OpportunityService {
  private db: OpportunityControllerDatabase;
  private cache: OpportunityCache;
  private presenter: OpportunityPresenter | null = null;
  private readonly presenterDb: PresenterDatabase;
  private readonly gatherPresentationContext: typeof gatherPresenterContext;
  /** Event emitter for opportunity lifecycle; subscribe via onOpportunityEvent. */
  private readonly events = new OpportunityServiceEvents();
  /** Closes the negotiation underneath an opportunity the owner has ended. */
  private readonly negotiations: Pick<NegotiationDatabaseAdapter, 'closeForOpportunities' | 'readNegotiationContext'> = negotiationDatabaseAdapter;
  constructor(
    database?: OpportunityControllerDatabase,
    cache?: OpportunityCache,
    presentation: OpportunityPresentationDeps = {},
  ) {
    this.db = database ?? (new ChatDatabaseAdapter() as OpportunityControllerDatabase);
    this.cache = cache ?? new RedisCacheAdapter();
    this.presenter = presentation.presenter ?? null;
    this.presenterDb = presentation.presenterDatabase
      ?? chatDatabaseAdapter as unknown as PresenterDatabase;
    this.gatherPresentationContext = presentation.gatherContext ?? gatherPresenterContext;
  }

  private getPresenter(): OpportunityPresenter {
    this.presenter ??= new OpportunityPresenter();
    return this.presenter;
  }


  private getPreloadDeps() {
    return {
      db: this.presenterDb as PresenterDatabase & {
        getUser(userId: string): Promise<{ name?: string | null; avatar?: string | null } | null>;
      },
      cache: this.cache,
      presenter: this.getPresenter(),
      gatherContext: this.gatherPresentationContext,
    };
  }

  private schedulePresentationPreload(
    opportunity: Opportunity,
    viewerIds: string[],
    intentId?: string,
  ): void {
    scheduleOpportunityPresentationPreload(this.getPreloadDeps(), opportunity, viewerIds, intentId);
  }

  /** Non-blocking cache warm after writes; safe to call from controllers. */
  warmPresentationCache(opportunity: Opportunity, viewerIds: string[], intentId?: string): void {
    this.schedulePresentationPreload(opportunity, viewerIds, intentId);
  }

  async getStoredOpportunity(opportunityId: string): Promise<Opportunity | null> {
    return this.db.getOpportunity(opportunityId);
  }

  /**
   * Record a client event (survey answer, "we met", ...) on an opportunity the caller is part of.
   * Any status is fine; the event never changes it.
   *
   * @param opportunityId - Resolved opportunity id.
   * @param userId - Caller; must be one of the opportunity's actors.
   * @param event - Validated by `parseClientEvent`.
   * @returns The new event's id, or 404 when the caller isn't on the opportunity.
   */
  async recordEvent(opportunityId: string, userId: string, event: ClientEvent): Promise<{ id: string } | { error: string; status: number }> {
    const opportunity = await this.db.getOpportunity(opportunityId);
    if (!opportunity?.actors.some((actor) => actor.userId === userId)) {
      return { error: 'Opportunity not found', status: 404 };
    }
    // A report goes to the introducer under the reporter's settings: only IntroducerService.fileReport writes one.
    if (event.type === 'report') return { error: "type 'report' is filed through the introducer's report path", status: 400 };
    return { id: await appendClientOpportunityEvent(opportunityId, userId, event) };
  }

  /**
   * List opportunities with presenter output for the viewer. peerUserId
   * switches to pair scope: every opportunity in `statuses` whose agents
   * exchanged a turn when given, otherwise accepted ones only (chat context).
   * In pair scope, `presentation: 'skeleton'` returns stored cards and blank
   * `presentationPending` ones for the rest, without waiting on the presenter.
   */
  async presentOpportunitiesForViewer(
    userId: string,
    options?: {
      identityOnly?: boolean;
      peerUserId?: string;
      status?: 'pending' | 'accepted' | 'rejected' | 'expired';
      statuses?: OpportunityStatus[];
      networkId?: string;
      intentId?: string;
      limit?: number;
      offset?: number;
      noCache?: boolean;
      presentation?: 'full' | 'skeleton';
      /** Every opportunity its own row, stably ordered and paged by offset, instead of one card per person. */
      perOpportunity?: boolean;
    },
  ): Promise<PresentedOpportunityList | { error: string }> {
    if (options?.peerUserId && options.statuses) {
      const rows = await this.db.findOpportunitiesByActors([userId, options.peerUserId], { includeIntroducers: true, statuses: options.statuses });
      const seen = rows.filter((opp) => canUserSeeOpportunity(opp.actors, opp.status, userId));
      const records = await Promise.all(seen.map((opp) => this.negotiations.readNegotiationContext(opp.id, userId)));
      const visible = seen.flatMap((opp, i) => records[i]?.turns.length ? [{ opp, turns: records[i]!.turns }] : []);
      const skeleton = options.presentation === 'skeleton';
      const opportunities = await Promise.all(visible.map(async ({ opp, turns }) => {
        // A negotiating card is a template, not presenter text, so it comes whole
        // even in skeleton mode, titled by what the agents are proposing.
        if (opp.status !== 'negotiating') return this.presentOpportunityForViewer(opp, userId, undefined, { skeleton });
        const presented = await this.presentOpportunityForViewer(opp, userId);
        const topic = proposalTopic(turns);
        return topic ? { ...presented, headline: topic } : presented;
      }));
      return { opportunities, meta: { totalOpportunities: opportunities.length } };
    }
    if (options?.peerUserId) {
      const chat = await this.getChatContext(userId, options.peerUserId);
      return {
        opportunities: chat.opportunities.map((card) => chatCardToPresentedOpportunity({
          ...card,
          peerUserId: options.peerUserId,
        })),
        meta: { totalOpportunities: chat.opportunities.length },
      };
    }

    try {
      const { cards, totalOpportunities, totalMatching, hasMore } = await listOpportunityCards(this.getCardsDeps(), {
        viewerId: userId,
        identityOnly: options?.identityOnly,
        statuses: options?.statuses ?? (options?.status ? [options.status] : DEFAULT_LIST_STATUSES),
        networkId: options?.networkId,
        intentId: options?.intentId,
        limit: options?.limit ?? 50,
        ...(options?.perOpportunity ? { perOpportunity: true, offset: options.offset } : {}),
        noCache: options?.noCache,
        skeleton: options?.presentation === 'skeleton',
      });
      return {
        opportunities: await flagUnverifiedPeers(cards.map(cardToPresentedOpportunity)),
        meta: { totalOpportunities, ...(options?.perOpportunity ? { totalMatching, hasMore } : {}) },
      };
    } catch (e) {
      logger.error('listOpportunityCards failed', { userId, error: e });
      return { error: 'Failed to load opportunities' };
    }
  }

  /**
   * Present one stored opportunity for a viewer as a card.
   */
  async presentOpportunityForViewer(
    opportunity: Opportunity,
    viewerId: string,
    intentId?: string,
    options?: { skeleton?: boolean },
  ): Promise<PresentedOpportunity> {
    const card = await presentOpportunityCard(this.getCardsDeps(), opportunity, viewerId, {
      intentId,
      skeleton: options?.skeleton,
    })
      .catch((e) => {
        logger.warn('presentOpportunityCard failed', { opportunityId: opportunity.id, viewerId, error: e });
        return null;
      });
    if (card) return (await flagUnverifiedPeers([cardToPresentedOpportunity(card)]))[0];

    const counterpart = resolveCounterpart(opportunity.actors, viewerId);
    const viewerActor = opportunity.actors.find((actor) => actor.userId === viewerId);
    const counterpartUser = counterpart ? await this.db.getUser(counterpart.userId) : null;
    return {
      opportunityId: opportunity.id,
      status: opportunity.status,
      expiresAt: (opportunity.effectiveExpiresAt !== undefined ? opportunity.effectiveExpiresAt : opportunity.expiresAt)?.toISOString() ?? null,
      createdAt: opportunity.createdAt instanceof Date
        ? opportunity.createdAt.toISOString()
        : String(opportunity.createdAt),
      updatedAt: opportunity.updatedAt instanceof Date
        ? opportunity.updatedAt.toISOString()
        : (opportunity.updatedAt ? String(opportunity.updatedAt) : undefined),
      peer: {
        userId: counterpart?.userId ?? '',
        name: counterpartUser?.name ?? 'Unknown',
        avatar: counterpartUser?.avatar ?? null,
      },
      viewerRole: viewerActor?.role,
      mainText: '',
      cta: '',
      headline: '',
      primaryActionLabel: getPrimaryActionLabel(viewerActor?.role ?? 'party'),
      secondaryActionLabel: 'Skip',
      mutualIntentsLabel: '',
      viewerCommitted: (opportunity.committedActorIds ?? []).includes(viewerId),
      personalizedSummary: '',
      acceptedAt: opportunity.status === 'accepted'
        ? (opportunity.updatedAt instanceof Date
          ? opportunity.updatedAt.toISOString()
          : (opportunity.updatedAt ?? null))
        : undefined,
    };
  }

  private getCardsDeps() {
    return {
      database: this.db as unknown as OpportunityCardsDatabase,
      cache: this.cache,
      presenter: this.getPresenter(),
    };
  }

  /**
   * Subscribe to opportunity events (e.g. 'created', 'expired'). Call after transaction commits.
   */
  onOpportunityEvent(
    event: 'created' | 'expired',
    handler: (payload: OpportunityCreatedPayload | OpportunityExpiredPayload) => void
  ): () => void {
    this.events.on(event, handler);
    return () => this.events.off(event, handler);
  }

  /**
   * Resolve an opportunity identifier (full UUID or short prefix) to a full UUID.
   * @param idOrPrefix - Full UUID or short hex prefix
   * @param userId - The user ID (for visibility scoping)
   * @returns Resolved ID, or error object with status
   */
  async resolveId(idOrPrefix: string, userId: string): Promise<{ id: string } | { error: string; status: number }> {
    const result = await this.db.resolveOpportunityId(idOrPrefix, userId);
    if (!result) {
      return { error: 'Opportunity not found', status: 404 };
    }
    if ('ambiguous' in result) {
      return { error: 'Ambiguous ID prefix, please provide more characters', status: 409 };
    }
    return { id: result.id };
  }

  /**
   * Get opportunities for a user with optional filters.
   *
   * @param userId - The user ID
   * @param options - Filter options (status, networkId, limit, offset)
   * @returns List of opportunities
   */
  async getOpportunitiesForUser(
    userId: string,
    options?: {
      status?: 'pending' | 'accepted' | 'rejected' | 'expired';
      statuses?: OpportunityStatus[];
      networkId?: string;
      intentId?: string;
      limit?: number;
      offset?: number;
    }
  ) {
    logger.verbose('Getting opportunities for user', { userId, options });

    // No explicit status filter ⇒ show only live statuses, hiding terminal-stale
    // expired/rejected from the default list (IND-254). An explicit `status` or
    // `statuses` filter (e.g. ?status=expired for a history view) is honored as-is.
    const hasExplicitStatus = !!options?.status || (options?.statuses?.length ?? 0) > 0;
    const rows = await this.db.getOpportunitiesForUser(
      userId,
      hasExplicitStatus ? options : { ...options, statuses: DEFAULT_LIST_STATUSES },
    );

    // Resolve actor names in bulk for CLI/API consumers
    const allUserIds = new Set<string>();
    for (const opp of rows) {
      for (const actor of opp.actors) {
        allUserIds.add(actor.userId);
      }
    }
    const userMap = new Map<string, { name?: string; avatar: string | null }>();
    const lookups = [...allUserIds].map(async (uid) => {
      const user = await this.db.getUser(uid);
      if (user) userMap.set(uid, { name: user.name ?? undefined, avatar: user.avatar ?? null });
    });
    await Promise.all(lookups);

    return rows.map((opp) => {
      const counterpart = resolveCounterpart(opp.actors, userId);
      const enrichedActors = opp.actors.map((a) => ({
        ...a,
        name: userMap.get(a.userId)?.name ?? undefined,
        avatar: userMap.get(a.userId)?.avatar ?? null,
      }));
      const counterpartInfo = counterpart ? userMap.get(counterpart.userId) : undefined;
      return {
        ...sanitizeOpportunityForResponse(opp),
        actors: enrichedActors,
        counterpartName: counterpartInfo?.name ?? undefined,
        counterpartAvatar: counterpartInfo?.avatar ?? null,
      };
    });
  }

  private assertOpportunityVisible(opp: Opportunity, viewerId: string): { error: string; status: number } | null {
    const isActor = opp.actors.some((a) => a.userId === viewerId);
    if (!isActor) {
      return { error: 'Not authorized to view this opportunity', status: 403 };
    }
    if (!canUserSeeOpportunity(opp.actors, opp.status, viewerId)) {
      return { error: 'Not authorized to view this opportunity', status: 403 };
    }
    return null;
  }

  private async resolveVisibleEnrichedReplacement(
    original: Opportunity,
    viewerId: string,
  ): Promise<{ opportunity: Opportunity; resolvedFromOpportunityId?: string }> {
    let current = original;
    let resolvedFromOpportunityId: string | undefined;
    const seenIds = new Set<string>([original.id]);

    for (let depth = 0; depth < 5 && current.status === 'expired'; depth++) {
      const replacements = await this.db.findEnrichedReplacementOpportunities(current.id);
      const replacement = replacements.find((candidate) => {
        if (seenIds.has(candidate.id)) return false;

        const visibilityError = this.assertOpportunityVisible(candidate, viewerId);
        if (visibilityError) {
          logger.warn('Enriched replacement hidden from viewer', {
            originalOpportunityId: original.id,
            replacementOpportunityId: candidate.id,
            viewerId,
            status: candidate.status,
          });
          return false;
        }

        return true;
      });

      if (!replacement) break;
      seenIds.add(replacement.id);
      resolvedFromOpportunityId ??= original.id;
      current = replacement;
    }

    return resolvedFromOpportunityId
      ? { opportunity: current, resolvedFromOpportunityId }
      : { opportunity: current };
  }

  /**
   * Get a single opportunity with full presentation details.
   *
   * @param opportunityId - The opportunity ID
   * @param viewerId - The user viewing the opportunity
   * @param options - `presentation: 'skeleton'` skips the presenter
   * @returns Opportunity with presentation data or null
   */
  async getOpportunityWithPresentation(
    opportunityId: string,
    viewerId: string,
    options?: { presentation?: 'full' | 'skeleton' },
  ) {
    logger.verbose('Getting opportunity', { opportunityId, viewerId });

    let opp = await this.db.getOpportunity(opportunityId);
    if (!opp) {
      return null;
    }

    // Check actor visibility.
    const visibilityError = this.assertOpportunityVisible(opp, viewerId);
    if (visibilityError) {
      return visibilityError;
    }

    const replacementResolution = await this.resolveVisibleEnrichedReplacement(opp, viewerId);
    opp = replacementResolution.opportunity;

    const myActor = opp.actors.find((a) => a.userId === viewerId)!;
    const otherActors = opp.actors.filter((a) => a.userId !== viewerId);
    const otherPartyIds = otherActors.map((a) => a.userId);

    const contextNetworkId = opp.context?.networkId;
    const actorNetworkId = otherActors[0]?.networkId ?? myActor?.networkId;
    const networkIdForDisplay = contextNetworkId ?? actorNetworkId;
    const [networkRecord, ...userRecords] = await Promise.all([
      networkIdForDisplay ? this.db.getNetwork(networkIdForDisplay) : Promise.resolve(null),
      ...otherPartyIds.map((uid) => this.db.getUser(uid)),
    ]);

    const userMap = new Map<string | null, UserInfo>();
    otherPartyIds.forEach((uid, i) => {
      const u = userRecords[i];
      userMap.set(uid, u ? { id: u.id, name: u.name ?? 'Unknown', avatar: u.avatar ?? null } : { id: uid, name: 'Unknown', avatar: null });
    });

    const otherParties = otherActors.map((a) => {
      const info = userMap.get(a.userId) ?? { id: a.userId, name: 'Unknown', avatar: null as string | null };
      return { id: info.id, name: info.name, avatar: info.avatar, role: a.role };
    });

    const confidenceNum = typeof opp.interpretation.confidence === 'number'
      ? opp.interpretation.confidence
      : parseFloat(opp.confidence ?? opp.interpretation.confidence as unknown as string) || 0;

    const presented = await this.presentOpportunityForViewer(opp, viewerId, undefined, {
      skeleton: options?.presentation === 'skeleton',
    });

    return {
      id: opp.id,
      ...presented,
      myRole: myActor.role,
      intentId: myActor.intent ?? null,
      otherParties,
      category: opp.interpretation.category,
      confidence: confidenceNum,
      network: networkRecord ? { id: networkRecord.id, title: networkRecord.title } : (networkIdForDisplay ? { id: networkIdForDisplay, title: '' } : { id: '', title: '' }),
      ...(replacementResolution.resolvedFromOpportunityId
        ? { resolvedFromOpportunityId: replacementResolution.resolvedFromOpportunityId }
        : {}),
    };
  }

  /**
   * Update opportunity status.
   *
   * @param opportunityId - The opportunity ID
   * @param status - New status
   * @param userId - User making the update (for authorization)
   * @returns Updated opportunity or error
   */
  async updateOpportunityStatus(
    opportunityId: string,
    status: OpportunityStatus,
    userId: string,
    options?: IntentScopeOptions,
  ): Promise<OpportunityStatusUpdateResult | { error: string; status: number }> {
    logger.verbose('Updating opportunity status', {
      opportunityId,
      status,
      userId,
      intentId: options?.intentId,
    });

    const opp = await this.db.getOpportunity(opportunityId);
    if (!opp) {
      return { error: 'Opportunity not found', status: 404 };
    }

    const callerActor = opp.actors.find((a) => a.userId === userId);
    if (!callerActor) {
      return { error: 'Not authorized to update this opportunity', status: 403 };
    }
    if (!matchesSelectedIntentScope(opp, userId, options?.intentId)) {
      return { error: 'Opportunity not found', status: 404 };
    }

    const event: OpportunityLogEvent | undefined = status === 'accepted'
      ? { type: 'committed', actorUserId: userId }
      : status === 'rejected'
        ? { type: 'declined', actorUserId: null }
        : status === 'expired'
          ? { type: 'expired', actorUserId: null }
          : undefined;
    if (!event) return { error: 'This opportunity can no longer change.', status: 409 };

    const applied = await recordOpportunityEvent(opportunityId, event);
    if (!applied.ok) return { error: applied.error, status: 409 };
    const updated = await this.db.getOpportunity(opportunityId);
    if (!updated) return { error: 'Opportunity not found', status: 404 };

    if (applied.status === 'accepted' || applied.status === 'rejected' || applied.status === 'expired') {
      await this.negotiations.closeForOpportunities([opportunityId]);
    }
    emitOpportunityTransitionBestEffort({ id: opportunityId, status: applied.status });

    const presented = await this.presentOpportunityForViewer(updated, userId, options?.intentId);
    this.schedulePresentationPreload(updated, updated.actors.map((actor) => actor.userId), options?.intentId);
    if (!applied.introduction) return { opportunity: presented };

    const counterpart = resolveCounterpart(updated.actors, userId);
    if (!counterpart) return { opportunity: presented };
    let conversation: { id: string };
    try {
      conversation = await this.db.getOrCreateDM(userId, counterpart.userId);
    } catch (err) {
      updateStatusLogger.error('getOrCreateDM failed after the set committed', {
        opportunityId, userId, counterpartUserId: counterpart.userId, error: err,
      });
      return { error: 'Failed to create conversation for this opportunity', status: 500 };
    }
    await this.unhideForBoth(conversation.id, userId, counterpart.userId);
    return { opportunity: presented, counterpartUserId: counterpart.userId };
  }

  /** Best-effort: once both committed, the DM shows for both even before the first message. */
  private async unhideForBoth(conversationId: string, userId: string, counterpartUserId: string): Promise<void> {
    await Promise.all([userId, counterpartUserId].map((id) =>
      this.db.unhideConversation(id, conversationId).catch((err: unknown) => {
        logger.error('unhideConversation failed (non-blocking)', { conversationId, userId: id, error: err });
      })));
  }

  /**
   * Record this viewer's accept and open their direct chat.
   *
   * The opportunity stays `pending` until the other person accepts. A second
   * call from someone who already committed does not append another event; it
   * returns the same conversation. The negotiation closes only when this
   * commit is the one that completes the set.
   *
   * @param opportunityId - The opportunity to accept and navigate from
   * @param userId - The authenticated user (must be an actor)
   * @returns `{ conversationId, counterpartUserId, opportunity }` on success, or `{ error, status }` on failure.
   */
  async startChat(
    opportunityId: string,
    userId: string,
    options?: IntentScopeOptions,
  ): Promise<
    | { conversationId?: string; counterpartUserId: string; opportunity: PresentedOpportunity }
    | { error: string; status: number }
  > {
    const opp = await this.db.getOpportunity(opportunityId);
    if (!opp) {
      return { error: 'Opportunity not found', status: 404 };
    }
    if (opp.status !== 'pending') {
      const isActor = opp.actors.some((a) => a.userId === userId);
      if (!isActor) {
        return { error: 'Not authorized to start chat for this opportunity', status: 403 };
      }
      if (!matchesSelectedIntentScope(opp, userId, options?.intentId)) {
        return { error: 'Opportunity not found', status: 404 };
      }
      const counterpart = resolveCounterpart(opp.actors, userId);
      if (!counterpart) {
        return { error: 'Opportunity has no counterpart to chat with', status: 400 };
      }
      let conversation: { id: string };
      try {
        conversation = await this.db.getOrCreateDM(userId, counterpart.userId);
      } catch (err) {
        startChatLogger.error('getOrCreateDM failed for accepted opp', {
          opportunityId, userId, counterpartUserId: counterpart.userId, error: err,
        });
        return { error: 'Failed to resolve conversation for this opportunity', status: 500 };
      }
      await appendMatchProvenance(this.db, conversation.id, buildMatchProvenance(opp)).catch((err: unknown) => {
        startChatLogger.error('appendMatchProvenance failed (non-blocking)', {
          conversationId: conversation.id, opportunityId, userId, error: err,
        });
      });
      await this.db.unhideConversation(userId, conversation.id).catch((err) => {
        startChatLogger.error('unhideConversation failed (non-blocking)', {
          conversationId: conversation.id, userId, error: err,
        });
      });
      return {
        conversationId: conversation.id,
        counterpartUserId: counterpart.userId,
        opportunity: await this.presentOpportunityForViewer(
          opp,
          userId,
          options?.intentId,
        ),
      };
    }
    const callerActor = opp.actors.find((a) => a.userId === userId);
    if (!callerActor) {
      return { error: 'Not authorized to start chat for this opportunity', status: 403 };
    }
    if (!matchesSelectedIntentScope(opp, userId, options?.intentId)) {
      return { error: 'Opportunity not found', status: 404 };
    }

    const counterpart = resolveCounterpart(opp.actors, userId);
    if (!counterpart) {
      return { error: 'Opportunity has no counterpart to chat with', status: 400 };
    }

    const alreadyCommitted = (opp.committedActorIds ?? []).includes(userId);
    const applied = alreadyCommitted
      ? { ok: true as const, status: opp.status, introduction: false }
      : await recordOpportunityEvent(opportunityId, { type: 'committed', actorUserId: userId });
    if (!applied.ok) return { error: applied.error, status: 409 };
    if (!alreadyCommitted) {
      emitOpportunityTransitionBestEffort({ id: opportunityId, status: applied.status });
    }
    const updated = alreadyCommitted ? opp : await this.db.getOpportunity(opportunityId);
    if (!updated) return { error: 'Failed to accept opportunity', status: 500 };
    this.schedulePresentationPreload(updated, updated.actors.map((actor) => actor.userId), options?.intentId);
    const opportunity = await this.presentOpportunityForViewer(updated, userId, options?.intentId);

    let conversation: { id: string };
    try {
      conversation = await this.db.getOrCreateDM(userId, counterpart.userId);
    } catch (err) {
      startChatLogger.error('getOrCreateDM failed after the caller committed', {
        opportunityId, userId, counterpartUserId: counterpart.userId, error: err,
      });
      return { error: 'Failed to resolve conversation for this opportunity', status: 500 };
    }
    const provenance = buildMatchProvenance(opp, applied.introduction ? undefined : userId);
    await appendMatchProvenance(this.db, conversation.id, provenance).catch((err: unknown) => {
      startChatLogger.error('appendMatchProvenance failed (non-blocking)', {
        conversationId: conversation.id, opportunityId, userId, error: err,
      });
    });
    await this.db.unhideConversation(userId, conversation.id).catch((err) => {
      startChatLogger.error('unhideConversation failed (non-blocking)', {
        conversationId: conversation.id, userId, error: err,
      });
    });
    if (applied.introduction) {
      await this.unhideForBoth(conversation.id, userId, counterpart.userId);
      await this.negotiations.closeForOpportunities([opportunityId]).catch((err) => {
        startChatLogger.error('closeForOpportunities failed (non-blocking)', { opportunityId, userId, error: err });
      });
    }
    return { conversationId: conversation.id, counterpartUserId: counterpart.userId, opportunity };
  }

  /**
   * The match a person link opens: the viewer's opportunity with that peer,
   * open ones first. Ids only, no presentation.
   *
   * @param userId - The viewer
   * @param peerUserId - The person the link names
   * @returns The opportunity id, or null when they share none the viewer can see
   */
  async findOpportunityIdWithPeer(userId: string, peerUserId: string): Promise<string | null> {
    const order = ['pending', 'negotiating', 'accepted', 'rejected', 'expired'] as const;
    const rows = await this.db.findOpportunitiesByActors([userId, peerUserId], { includeIntroducers: true, statuses: [...order] });
    const best = rows
      .filter((opp) => canUserSeeOpportunity(opp.actors, opp.status, userId))
      .sort((a, b) => order.indexOf(a.status as typeof order[number]) - order.indexOf(b.status as typeof order[number]))[0];
    return best?.id ?? null;
  }

  /**
   * Get chat context for a conversation between two users.
   * Returns opportunities shared between them that opened the chat: accepted
   * ones, plus pending ones either side already committed to (startChat opens
   * the DM on one side's accept, before the opportunity turns accepted).
   *
   * @param userId - The authenticated user ID
   * @param peerUserId - The peer user ID
   * @returns Opportunity cards and peer info for chat context
   */
  async getChatContext(userId: string, peerUserId: string) {
    logger.verbose('Getting chat context', { userId, peerUserId });

    const [allRows, peerUser] = await Promise.all([
      this.db.findOpportunitiesByActors([userId, peerUserId], { includeIntroducers: true, statuses: ['accepted', 'pending'] }),
      this.db.getUser(peerUserId),
    ]);

    const pendingIds = allRows.filter((opp) => opp.status === 'pending').map((opp) => opp.id);
    const commits = await committedActorIdsByOpportunity(pendingIds);
    const rows = allRows.filter((opp) => opp.status === 'accepted'
      || (commits.get(opp.id) ?? []).some((id) => id === userId || id === peerUserId));

    // The two sentences say what each person is after, not where the match stands,
    // so one cached copy serves it before and after both accept.
    // Graceful fallback if Redis unavailable.
    let cachedResults: (ChatCardCached | null)[] = [];
    try {
      const cacheKeys = rows.map((opp) =>
        buildApiChatContextCacheKey(opp.id, userId)
      );
      cachedResults = await this.cache.mget<ChatCardCached>(cacheKeys);
    } catch (e) {
      logger.warn('getChatContext cache read failed, skipping', { error: e });
      cachedResults = rows.map(() => null);
    }

    const opportunityCards = await Promise.all(
      rows.map(async (opp, idx) => {
        // Return cached result if available
        const cached = cachedResults[idx];
        if (cached) {
          return {
            ...cached,
            status: opp.status,
            acceptedAt: opp.updatedAt instanceof Date ? opp.updatedAt.toISOString() : (opp.updatedAt ?? null),
          };
        }
        const accepted = opp.status === 'accepted';

        try {
          const presenterInput = await this.gatherPresentationContext(
            this.db as unknown as PresenterDatabase,
            opp,
            userId,
          );
          presenterInput.opportunityStatus = opp.status;
          presenterInput.matchReasoning += `\n\nCONTEXT: This is shown inside an active chat between the two parties. ${accepted ? 'Both already accepted.' : 'One of them accepted and opened the chat.'}`;
          // One sentence per person, the same shape for both of them.
          const presented = await this.getPresenter().presentChatContext(presenterInput);
          const card: ChatCardCached = {
            opportunityId: opp.id,
            headline: presented.headline,
            // Kept as one string for clients that only read the summary.
            personalizedSummary: `${presented.viewerSide} ${presented.otherSide}`,
            contextSides: { viewer: presented.viewerSide, peer: presented.otherSide },
            createdAt: opp.createdAt instanceof Date ? opp.createdAt.toISOString() : String(opp.createdAt),
            narratorRemark: '',
            peerName: peerUser?.name ?? 'Someone',
            peerAvatar: peerUser?.avatar ?? null,
            acceptedAt: opp.updatedAt instanceof Date ? opp.updatedAt.toISOString() : (opp.updatedAt ?? null),
            status: opp.status,
          };
          try {
            await this.cache.set(
              buildApiChatContextCacheKey(opp.id, userId),
              card,
              { ttl: CHAT_CACHE_TTL },
            );
          } catch {
            // Cache write failure is non-critical
          }
          return card;
        } catch (err) {
          logger.warn('getChatContext presenter failed, skipping card', { error: err, opportunityId: opp.id });
          return null;
        }
      }),
    );

    return { opportunities: opportunityCards.filter((card): card is ChatCardCached => card !== null) };
  }



  /**
   * Check if user has permission to create opportunities in a network.
   *
   * @param creatorId - User creating the opportunity
   * @param parties - Parties involved
   * @param networkId - The network ID
   * @returns Permission result
   */
  private async checkCreatePermission(
    creatorId: string,
    parties: Array<{ userId: string }>,
    networkId: string
  ): Promise<{ allowed: boolean }> {
    const isOwner = await this.db.isNetworkOwner(networkId, creatorId);
    const isSelfIncluded = parties.some((p) => p.userId === creatorId);

    if (isOwner) return { allowed: true };

    const isMember = await this.db.isNetworkMember(networkId, creatorId);
    if (!isMember) return { allowed: false };
    if (isSelfIncluded) return { allowed: true };

    return { allowed: true };
  }
}

export const opportunityService = new OpportunityService();
