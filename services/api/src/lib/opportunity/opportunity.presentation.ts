import type { OpportunityCard, OpportunityIntroducer, OpportunityStatus, PeerChat, PriorOpportunity } from '@indexnetwork/protocol';

/** Cacheable lifecycle statuses for async presenter preload (not negotiating). */
export const CACHEABLE_PRESENTATION_STATUSES: OpportunityStatus[] = [
  'pending',
  'accepted',
  'rejected',
  'expired',
];

export function isOpportunityPresentationCacheable(status: OpportunityStatus): boolean {
  return CACHEABLE_PRESENTATION_STATUSES.includes(status);
}

/** Unified presenter card returned by every opportunity REST surface. */
export interface PresentedOpportunity {
  opportunityId: string;
  status: OpportunityStatus;
  createdAt?: string;
  updatedAt?: string;
  expiresAt?: string | null;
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
  /** The member who introduced this pair and their note to both people. Absent when nobody did. */
  introducer?: OpportunityIntroducer;
  presentationPending?: boolean;
  /** This viewer already committed. Status can still be pending until the other person accepts. */
  viewerCommitted?: boolean;
  personalizedSummary?: string;
  /** Chat context only: one third-person sentence per person. */
  contextSides?: { viewer: string; peer: string };
  narratorRemark?: string;
  acceptedAt?: string | null;
  /** An earlier opportunity with this person (accepted, or the viewer already said yes). */
  priorOpportunity?: PriorOpportunity | null;
  /** The direct-message chat with this person, when one exists. */
  peerChat?: PeerChat | null;
}

export interface PresentedOpportunityList {
  opportunities: PresentedOpportunity[];
  /** totalMatching and hasMore are set only for a per-opportunity list. */
  meta: { totalOpportunities: number; totalMatching?: number; hasMore?: boolean };
}

export interface ChatContextCardInput {
  opportunityId: string;
  headline: string;
  personalizedSummary: string;
  narratorRemark: string;
  peerName: string;
  peerAvatar: string | null;
  acceptedAt: string | null;
  peerUserId?: string;
  status?: OpportunityStatus;
  createdAt?: string;
  contextSides?: { viewer: string; peer: string };
}

export function cardToPresentedOpportunity(item: OpportunityCard): PresentedOpportunity {
  return {
    opportunityId: item.opportunityId,
    status: item.status ?? 'pending',
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.expiresAt ?? null,
    peer: {
      userId: item.userId,
      name: item.name,
      avatar: item.avatar,
    },
    viewerRole: item.viewerRole,
    headline: item.headline,
    mainText: item.mainText,
    cta: item.cta,
    primaryActionLabel: item.primaryActionLabel,
    secondaryActionLabel: item.secondaryActionLabel,
    mutualIntentsLabel: item.mutualIntentsLabel,
    narratorChip: item.narratorChip,
    ...(item.introducer ? { introducer: item.introducer } : {}),
    presentationPending: item.presentationPending,
    viewerCommitted: item.viewerCommitted === true,
    personalizedSummary: item.mainText,
    narratorRemark: item.narratorChip?.text ?? '',
    priorOpportunity: item.priorOpportunity ?? null,
    peerChat: item.peerChat ?? null,
  };
}

export function chatCardToPresentedOpportunity(card: ChatContextCardInput): PresentedOpportunity {
  return {
    opportunityId: card.opportunityId,
    status: card.status ?? 'accepted',
    createdAt: card.createdAt,
    updatedAt: card.acceptedAt ?? undefined,
    peer: {
      userId: card.peerUserId ?? '',
      name: card.peerName,
      avatar: card.peerAvatar,
    },
    headline: card.headline,
    mainText: card.personalizedSummary,
    cta: card.headline,
    primaryActionLabel: '',
    secondaryActionLabel: '',
    mutualIntentsLabel: '',
    personalizedSummary: card.personalizedSummary,
    narratorRemark: card.narratorRemark,
    acceptedAt: card.acceptedAt,
    contextSides: card.contextSides,
  };
}
