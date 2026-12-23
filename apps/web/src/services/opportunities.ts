import { apiClient, apiUrl } from '../lib/api';
/**
 * Types and service for user opportunities (GET /opportunities).
 * Matches protocol opportunity list item shape.
 */
export interface OpportunityActor {
  userId: string;
  role: string;
  networkId?: string | null;
}

export interface OpportunityContext {
  networkId?: string | null;
  [key: string]: unknown;
}

export interface OpportunityInterpretation {
  reasoning?: string | null;
  summary?: string | null;
  [key: string]: unknown;
}

export interface OpportunityListItem {
  id: string;
  status: 'negotiating' | 'pending' | 'accepted' | 'rejected' | 'expired';
  context: OpportunityContext;
  interpretation: OpportunityInterpretation;
  actors: OpportunityActor[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface GetOpportunitiesOptions {
  status?: 'pending' | 'accepted' | 'rejected' | 'expired';
  networkId?: string;
  limit?: number;
  offset?: number;
}

/** Full lifecycle status union (see API OpportunityStatus). */
export type OpportunityLifecycleStatus =
  | 'negotiating'
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'expired';

/** Presented opportunity card from GET /opportunities and write responses. */
export interface PresentedOpportunity {
  opportunityId: string;
  status: OpportunityLifecycleStatus;
  createdAt?: string;
  updatedAt?: string;
  peer: {
    userId: string;
    name: string;
    avatar: string | null;
    /** Whether the peer has verified their email. */
    emailVerified?: boolean;
  };
  viewerRole?: string;
  headline?: string;
  mainText: string;
  cta: string;
  primaryActionLabel: string;
  secondaryActionLabel: string;
  mutualIntentsLabel: string;
  narratorChip?: { name: string; text: string; avatar?: string | null; userId?: string };
  /** The member who introduced you two, and their note to both of you. Absent when nobody did. */
  introducer?: { userId: string; name: string; avatar: string | null; context: string };
  presentationPending?: boolean;
  /** This viewer already committed. Status can still be pending until the other person accepts. */
  viewerCommitted?: boolean;
  personalizedSummary?: string;
  /** Chat context only: one third-person sentence per person. */
  contextSides?: { viewer: string; peer: string };
  narratorRemark?: string;
  acceptedAt?: string | null;
}

/** Radar card item — alias of the unified presenter card for UI components. */
export type RadarCardItem = PresentedOpportunity & {
  userId?: string;
  name?: string;
  avatar?: string | null;
};

function toRadarCardItem(card: PresentedOpportunity): RadarCardItem {
  const peer = card.peer;
  const flat = card as PresentedOpportunity & { userId?: string; name?: string; avatar?: string | null };
  return {
    ...card,
    userId: flat.userId || peer?.userId,
    name: flat.name || peer?.name || "unknown",
    avatar: flat.avatar ?? peer?.avatar ?? null,
  };
}

function toChatContextOpportunity(card: PresentedOpportunity): ChatContextOpportunity {
  return {
    opportunityId: card.opportunityId,
    headline: card.headline ?? card.cta,
    personalizedSummary: card.personalizedSummary ?? card.mainText,
    narratorRemark: card.narratorRemark ?? card.narratorChip?.text ?? '',
    peerName: card.peer.name,
    peerAvatar: card.peer.avatar,
    acceptedAt: card.acceptedAt ?? card.updatedAt ?? null,
    foundAt: card.createdAt ?? null,
    sides: card.contextSides?.viewer && card.contextSides.peer ? card.contextSides : undefined,
    status: card.status,
  };
}

export interface RadarViewResponse {
  items: RadarCardItem[];
  meta: { totalOpportunities: number };
}

export interface GetRadarViewOptions {
  identityOnly?: boolean;
  intentId?: string;
  networkId?: string;
  /** Every opportunity shared with this user, in `statuses`. */
  peerUserId?: string;
  limit?: number;
  noCache?: boolean;
  /** Explicit lifecycle filter — switches the radar view into lifecycle mode (intent radar). */
  statuses?: OpportunityLifecycleStatus[];
  /** 'skeleton' = fast LLM-free response; uncached cards flagged presentationPending. */
  presentation?: 'skeleton';
}

export type OpportunityStatus = 'negotiating' | 'pending' | 'accepted' | 'rejected' | 'expired';

export interface OpportunityStatusUpdateResponse {
  opportunity: PresentedOpportunity | null;
  counterpartUserId?: string;
}

export interface OpportunityPresentation {
  title: string;
  description: string;
  callToAction: string;
}

export interface OpportunityDetailResponse {
  id: string;
  presentation: OpportunityPresentation;
  status: OpportunityStatus;
  category?: string;
  confidence?: number;
  network?: { id: string; title: string };
  /** Present when the requested opportunity was superseded by this enriched opportunity. */
  resolvedFromOpportunityId?: string;
}

/** Single opportunity entry returned by GET /opportunities/chat-context. */
export interface ChatContextOpportunity {
  opportunityId: string;
  headline: string;
  personalizedSummary: string;
  narratorRemark: string;
  peerName: string;
  peerAvatar: string | null;
  /** ISO-8601 acceptance time (from opportunities.updatedAt). May be null for legacy rows. */
  acceptedAt: string | null;
  /** ISO-8601 time the agents found this match. */
  foundAt?: string | null;
  /** What each person is after, one sentence each: the viewer's, then the other person's. */
  sides?: { viewer: string; peer: string };
  /** `pending` when only one side has accepted so far (the chat opens on the first accept). */
  status: OpportunityStatus;
}

const RADAR_VIEW_RECENT_CACHE_TTL_MS = 1500;
const radarViewInFlight = new Map<string, Promise<RadarViewResponse>>();
const radarViewRecent = new Map<string, { data: RadarViewResponse; timestamp: number }>();

/** One kind-specific section of an opportunity page. */
export interface OpportunityPageSection {
  key: string;
  heading: string;
  text: string;
  facts: Array<{ label: string; value: string }>;
}

/** GET /opportunities/:id/page: the page the agents wrote, as one of its two people sees it. */
export interface OpportunityPageView {
  opportunityId: string;
  status: string;
  title: string;
  dek: string;
  generatedAt: string;
  /** You first, then the other person. */
  parties: [OpportunityPageParty, OpportunityPageParty];
  sides: Array<{ userId: string; text: string }>;
  sections: OpportunityPageSection[];
  stillOpen: Array<{ label: string; text: string }>;
  /** Your agent's private read; never shared. */
  read: string;
  introducer: { name: string; note: string } | null;
  turns: Array<{ own: boolean; action: string; message: string }>;
  /** Set once either of you shared it: the public copy lives at /op/:shareCode. */
  shareCode: string | null;
  /** Notes and files either of you added, oldest first. */
  items: OpportunityPageItem[];
}

/** A note or a file on an opportunity page. */
export interface OpportunityPageItem {
  id: string;
  kind: 'note' | 'file';
  /** The note, or the file's caption. */
  text: string;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  /** Also on the public copy while the page is shared; otherwise just the two of you. */
  public: boolean;
  byYou: boolean;
  byName: string;
  createdAt: string;
}

export interface OpportunityPageParty {
  userId: string;
  name: string;
  avatar: string | null;
  agreed: boolean;
}

/** GET /opportunities/page/share/:code: what anyone with the link sees. */
export interface SharedOpportunityPage {
  /** Who made it public. */
  sharedBy: string[];
  title: string;
  dek: string;
  parties: Array<{ name: string; avatar: string | null }>;
  sides: Array<{ name: string; text: string }>;
  sections: Array<{ heading: string; text: string; facts: Array<{ label: string; value: string }> }>;
  stillOpen: Array<{ label: string; text: string }>;
  foundAt: string;
  /** Notes and files marked for anyone with the link. */
  items: Array<Omit<OpportunityPageItem, 'public' | 'byYou'>>;
}

export const createOpportunitiesService = (
  api: ReturnType<typeof import('../lib/api').useAuthenticatedAPI>
) => ({
  getOpportunities: async (
    options?: GetOpportunitiesOptions
  ): Promise<PresentedOpportunity[]> => {
    const params = new URLSearchParams();
    if (options?.status) params.set('status', options.status);
    if (options?.networkId) params.set('networkId', options.networkId);
    if (options?.limit != null) params.set('limit', String(options.limit));
    if (options?.offset != null) params.set('offset', String(options.offset));
    const qs = params.toString();
    const url = qs ? `/opportunities?${qs}` : '/opportunities';
    const res = await api.get<{ opportunities: PresentedOpportunity[] }>(url);
    return res.opportunities ?? [];
  },

  getRadarView: async (
    options?: GetRadarViewOptions
  ): Promise<RadarViewResponse> => {
    const params = new URLSearchParams();
    if (options?.networkId) params.set('networkId', options.networkId);
    if (options?.peerUserId) params.set('peerUserId', options.peerUserId);
    if (options?.identityOnly) params.set('identityOnly', 'true');
    if (options?.statuses?.length) params.set('statuses', options.statuses.join(','));
    if (options?.limit != null) params.set('limit', String(options.limit));
    if (options?.noCache) params.set('noCache', '1');
    if (options?.presentation) params.set('presentation', options.presentation);
    const qs = params.toString();
    const basePath = options?.intentId
      ? `/intents/${encodeURIComponent(options.intentId)}/opportunities`
      : '/opportunities';
    const url = qs ? `${basePath}?${qs}` : basePath;

    const fetchRadar = async () => {
      const res = await api.get<{ opportunities: PresentedOpportunity[]; meta: RadarViewResponse['meta'] }>(url);
      return {
        items: (res.opportunities ?? []).map(toRadarCardItem),
        meta: res.meta ?? { totalOpportunities: res.opportunities?.length ?? 0 },
      };
    };

    // When noCache is set, skip the in-memory dedup cache entirely
    if (options?.noCache) {
      return fetchRadar();
    }

    const cacheKey = url;
    const now = Date.now();
    const recent = radarViewRecent.get(cacheKey);
    if (recent && now - recent.timestamp < RADAR_VIEW_RECENT_CACHE_TTL_MS) {
      return recent.data;
    }

    const inFlight = radarViewInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const request = fetchRadar()
      .then((res) => {
        radarViewRecent.set(cacheKey, { data: res, timestamp: Date.now() });
        return res;
      })
      .finally(() => {
        radarViewInFlight.delete(cacheKey);
      });

    radarViewInFlight.set(cacheKey, request);
    return request;
  },

  /** Open every discoverable intent pair with a peer. Rejects when none exist. */
  pairWith: async (peerUserId: string): Promise<{ opportunityIds: string[] }> => {
    return api.post<{ opportunityIds: string[] }>('/opportunities/pair', { peerUserId });
  },

  updateStatus: async (
    opportunityId: string,
    status: OpportunityStatus,
    scope?: { intentId: string },
  ): Promise<OpportunityStatusUpdateResponse> => {
    const path = scope?.intentId && !scope.intentId.startsWith("opportunity:")
      ? `/intents/${encodeURIComponent(scope.intentId)}/opportunities/${encodeURIComponent(opportunityId)}/status`
      : `/opportunities/${opportunityId}/status`;
    return api.patch<OpportunityStatusUpdateResponse>(path, { status });
  },

  getOpportunity: async (opportunityId: string): Promise<OpportunityDetailResponse> => {
    return api.get<OpportunityDetailResponse>(`/opportunities/${opportunityId}`);
  },

  /** The opportunity page, written on first open (can take a few seconds). */
  getPage: async (opportunityId: string): Promise<OpportunityPageView> =>
    api.get<OpportunityPageView>(`/opportunities/${encodeURIComponent(opportunityId)}/page`),

  /** Share the page from your side (one person is enough), or stop sharing it from your side. */
  setPageConsent: async (opportunityId: string, agree: boolean): Promise<OpportunityPageView> =>
    api.post<OpportunityPageView>(`/opportunities/${encodeURIComponent(opportunityId)}/page/consent`, { agree }),

  /** Add a note to the page; `isPublic` also puts it on the shared copy. */
  addPageNote: async (opportunityId: string, text: string, isPublic: boolean): Promise<OpportunityPageView> =>
    api.post<OpportunityPageView>(`/opportunities/${encodeURIComponent(opportunityId)}/page/notes`, { text, public: isPublic }),

  /** Add a file (up to 10 MB) to the page, with an optional caption. */
  addPageFile: async (opportunityId: string, file: File, caption: string, isPublic: boolean): Promise<OpportunityPageView> => {
    const query = new URLSearchParams({ public: isPublic ? '1' : '0', ...(caption.trim() ? { caption: caption.trim() } : {}) });
    return api.uploadFile<OpportunityPageView>(`/opportunities/${encodeURIComponent(opportunityId)}/page/files?${query}`, file);
  },

  /** Change who sees one of your notes or files. */
  setPageItemPublic: async (opportunityId: string, itemId: string, isPublic: boolean): Promise<OpportunityPageView> =>
    api.patch<OpportunityPageView>(`/opportunities/${encodeURIComponent(opportunityId)}/page/items/${encodeURIComponent(itemId)}`, { public: isPublic }),

  /** Remove one of your notes or files. */
  removePageItem: async (opportunityId: string, itemId: string): Promise<OpportunityPageView> =>
    api.delete<OpportunityPageView>(`/opportunities/${encodeURIComponent(opportunityId)}/page/items/${encodeURIComponent(itemId)}`),

  /** A file on the page, as a Blob to save. */
  getPageFile: async (opportunityId: string, itemId: string): Promise<Blob> =>
    api.getBlob(`/opportunities/${encodeURIComponent(opportunityId)}/page/items/${encodeURIComponent(itemId)}/file`),

  /**
   * Atomically accept a pending opportunity and resolve the h2h
   * conversation ID in one round-trip. Backs the Start Chat button so the
   * UI can navigate directly to the accepted human chat without a follow-up
   * lookup.
   *
   * Wraps POST /opportunities/:id/start-chat from Plan B Task 8.
   */
  startChat: async (
    opportunityId: string,
    scope?: { intentId: string },
  ): Promise<{
    conversationId?: string;
    counterpartUserId: string;
    opportunity: PresentedOpportunity;
  }> => {
    const path = scope?.intentId && !scope.intentId.startsWith("opportunity:")
      ? `/intents/${encodeURIComponent(scope.intentId)}/opportunities/${encodeURIComponent(opportunityId)}/start-chat`
      : `/opportunities/${opportunityId}/start-chat`;
    return api.post<{
      conversationId?: string;
      counterpartUserId: string;
      opportunity: PresentedOpportunity;
    }>(path, {});
  },

  /**
   * Fetch accepted (or one-side-accepted) opportunities shared between the
   * authenticated user and a peer. Used as inline context inside the h2h chat window.
   */
  getChatContext: async (
    peerUserId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ChatContextOpportunity[]> => {
    const res = await api.get<{ opportunities: PresentedOpportunity[] }>(
      `/opportunities?peerUserId=${encodeURIComponent(peerUserId)}`,
      options,
    );
    return (res.opportunities ?? []).map(toChatContextOpportunity);
  },
});

/** The shared copy of an opportunity page; no sign-in needed. */
/** Download link for a public file on a shared page; no sign-in. */
export function sharedOpportunityFileUrl(code: string, itemId: string): string {
  return apiUrl(`/api/opportunities/page/share/${encodeURIComponent(code)}/files/${encodeURIComponent(itemId)}`);
}

export async function getSharedOpportunityPage(code: string): Promise<SharedOpportunityPage> {
  return apiClient.getPublic<SharedOpportunityPage>(`/opportunities/page/share/${encodeURIComponent(code)}`);
}
