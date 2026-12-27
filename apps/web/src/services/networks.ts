import { useMemo } from 'react';
import { useAuthenticatedAPI, apiClient } from '../lib/api';
import { Network, PaginatedResponse, APIResponse, CreateNetworkRequest, UpdateNetworkRequest } from '../types';
import type { NetworkDashboardData } from '@/lib/network-dashboard';

// Re-export types for convenience
export type { Network };

// Member interface for API responses
export interface Member {
  id: string;
  name: string;
  email: string;
  avatar?: string | null;
  intro?: string | null;
  location?: string | null;
  socials?: Array<{ id: string; userId: string; label: string; value: string }>;
  permissions: string[];
  metadata?: Record<string, string | string[]> | null;
  createdAt?: string;
  updatedAt?: string;
}

/** Outcome of opening an invite link: joined now, already in, or waiting for an owner. */
export type AcceptInvitationStatus = 'joined' | 'already_member' | 'pending' | 'waitlisted';

/** Index Early, the invite-only network people ask to join, and where the viewer stands with it. */
export type PublicJoinStatus = 'joined' | 'already_member' | 'pending' | 'waitlisted';

export interface IndexEarlyAccess {
  network: { id: string; title: string; key: string | null; imageUrl: string | null } | null;
  /**
   * A declined request reads as `pending`: a decline is never shown to the
   * person who asked. A waitlisted (or blocked) one reads as `waitlisted`.
   */
  status: 'member' | 'pending' | 'waitlisted' | 'none';
}

// A person waiting for an owner to approve their link join
/** One message in a network's steward chat. `role` is `agent` for the steward, `user` for an owner. */
export interface StewardChatMessage {
  id: string;
  senderId: string;
  role: 'user' | 'agent';
  parts: { kind: string; text?: string }[];
  createdAt: string;
  /** On a steward decision line: who it is about and why, while their account exists. */
  about?: {
    userId: string;
    name: string;
    decision: string | null;
    reason: string | null;
    /** Who here they match, on what: their intent, the member, and the member's intent. */
    matches: { wants: string; with: { userId: string; name: string }; theirs: string }[];
  };
}

export interface JoinRequest {
  id: string;
  name: string;
  email: string;
  avatar?: string | null;
  requestedAt: string;
}

// Response interface for getMembers with pagination
export interface GetMembersResponse {
  members: Member[];
  metadataKeys: string[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

const MY_MEMBERS_RECENT_CACHE_TTL_MS = 1500;
const myMembersInFlight = new Map<string, Promise<{ members: Member[] }>>();
const myMembersRecent = new Map<string, { data: { members: Member[] }; timestamp: number }>();

export const createNetworksService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  // Get all networks the signed-in user is a member of
  getNetworks: async (): Promise<PaginatedResponse<Network>> => {
    const response = await api.get<APIResponse<Network>>('/networks');
    return {
      data: response.networks || [],
      pagination: response.pagination || { current: 1, total: 0, count: 0, totalCount: 0 }
    };
  },

  // Get networks shared between the current user and a target user
  getSharedNetworks: async (userId: string): Promise<Array<{ id: string; title: string; key?: string | null; _count: { members: number } }>> => {
    const response = await api.get<{ networks: Array<{ id: string; title: string; key?: string | null; _count: { members: number } }> }>(`/networks/shared/${userId}`);
    return response.networks || [];
  },

  // Discover public networks (anyone can join). Everyone gets the featured ones;
  // staff (canFeature) get every public network, to pick which are featured.
  discoverPublicNetworks: async (page: number = 1, limit: number = 10): Promise<PaginatedResponse<Network & { isMember?: boolean; isOwner?: boolean; featured?: boolean }> & { canFeature: boolean }> => {
    const response = await api.get<APIResponse<Network & { isMember?: boolean; isOwner?: boolean; featured?: boolean }> & { canFeature?: boolean }>(`/networks/discovery/public?page=${page}&limit=${limit}`);
    return {
      data: response.networks || [],
      pagination: response.pagination || { current: 1, total: 0, count: 0, totalCount: 0 },
      canFeature: !!response.canFeature,
    };
  },

  // Staff only: show or hide a public network under "discover".
  setNetworkFeatured: async (networkId: string, featured: boolean): Promise<{ id: string; featured: boolean }> => {
    return api.patch<{ id: string; featured: boolean }>(`/networks/${networkId}/featured`, { featured });
  },

  // Get single network by ID
  getNetwork: async (id: string): Promise<Network> => {
    const response = await api.get<APIResponse<Network>>(`/networks/${id}`);
    if (!response.network) {
      throw new Error('Network not found');
    }
    return response.network;
  },

  // Get network by share code (public access)
  getNetworkByShareCode: async (code: string): Promise<Network> => {
    const response = await api.get<APIResponse<Network>>(`/networks/share/${code}`);
    if (!response.network) {
      throw new Error('Network not found');
    }
    return response.network;
  },

  // Upload network image (returns URL to use in create/update)
  uploadNetworkImage: async (file: File): Promise<string> => {
    const result = await api.uploadFile<{ imageUrl?: string }>('/storage/network-images', file, undefined, 'image');
    if (!result?.imageUrl) {
      throw new Error('Failed to upload network image');
    }
    return result.imageUrl;
  },

  // Create new network
  createNetwork: async (data: CreateNetworkRequest): Promise<Network> => {
    const response = await api.post<APIResponse<Network>>('/networks', data);
    if (!response.network) {
      throw new Error('Failed to create network');
    }
    return response.network;
  },

  // Update network
  updateNetwork: async (id: string, data: UpdateNetworkRequest): Promise<Network> => {
    const response = await api.put<APIResponse<Network>>(`/networks/${id}`, data);
    if (!response.network) {
      throw new Error('Failed to update network');
    }
    return response.network;
  },

  // Delete network
  deleteNetwork: async (id: string): Promise<void> => {
    await api.delete(`/networks/${id}`);
  },

  // Member Management
  // Add member to network with specific permissions
  addMember: async (networkId: string, userId: string, permissions: string[]): Promise<Member> => {
    const response = await api.post<{ member: Member; message: string }>(`/networks/${networkId}/members`, {
      userId,
      permissions
    });
    if (!response.member) {
      throw new Error('Failed to add member');
    }
    return response.member;
  },

  // Remove member from network
  removeMember: async (networkId: string, userId: string): Promise<void> => {
    await api.delete(`/networks/${networkId}/members/${userId}`);
  },

  // Update member permissions
  updateMemberPermissions: async (networkId: string, userId: string, permissions: string[]): Promise<Member> => {
    const response = await api.patch<{ member: Member; message: string }>(`/networks/${networkId}/members/${userId}`, {
      permissions
    });
    if (!response.member) {
      throw new Error('Failed to update member permissions');
    }
    return response.member;
  },

  // Get members of a network
  getMembers: async (
    networkId: string,
    options?: {
      searchQuery?: string;
      page?: number;
      limit?: number;
      metadataFilters?: Record<string, string[]>;
    }
  ): Promise<GetMembersResponse> => {
    const params = new URLSearchParams();

    if (options?.searchQuery) {
      params.append('q', options.searchQuery);
    }

    if (options?.page) {
      params.append('page', options.page.toString());
    }

    if (options?.limit) {
      params.append('limit', options.limit.toString());
    }

    // Add metadata filters
    if (options?.metadataFilters) {
      for (const [key, values] of Object.entries(options.metadataFilters)) {
        values.forEach(value => params.append(key, value));
      }
    }

    const url = `/networks/${networkId}/members${params.toString() ? `?${params.toString()}` : ''}`;
    const response = await api.get<GetMembersResponse>(url);

    return {
      members: response.members || [],
      metadataKeys: response.metadataKeys || [],
      pagination: response.pagination || { page: 1, limit: 20, total: 0, totalPages: 0 }
    };
  },

  // Get all members from every network the signed-in user is a member of (deduplicated). For @mentions.
  getMyMembers: async (): Promise<{ members: Member[] }> => {
    const cacheKey = '/networks/my-members';
    const now = Date.now();
    const recent = myMembersRecent.get(cacheKey);
    if (recent && now - recent.timestamp < MY_MEMBERS_RECENT_CACHE_TTL_MS) {
      return recent.data;
    }

    const inFlight = myMembersInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const request = api
      .get<{ members: Pick<Member, 'id' | 'name' | 'avatar'>[] }>(cacheKey)
      .then((response) => {
        const mapped = {
          members: (response.members || []).map(m => ({
            ...m,
            email: '',
            permissions: [],
            metadata: null,
            createdAt: undefined,
            updatedAt: undefined,
          } as Member))
        };
        myMembersRecent.set(cacheKey, { data: mapped, timestamp: Date.now() });
        return mapped;
      })
      .finally(() => {
        myMembersInFlight.delete(cacheKey);
      });

    myMembersInFlight.set(cacheKey, request);
    return request;
  },

  // Permissions Management
  // Update network permissions (joinPolicy)
  updatePermissions: async (networkId: string, permissions: { joinPolicy?: 'anyone' | 'invite_only'; requireAdminApproval?: boolean }): Promise<Network> => {
    const response = await api.patch<APIResponse<Network>>(`/networks/${networkId}/permissions`, permissions);
    if (!response.network) {
      throw new Error('Failed to update permissions');
    }
    return response.network;
  },

  /** Switch a private network's steward on. Returns the id of the steward's chat. */
  enableSteward: (networkId: string): Promise<{ conversationId: string }> =>
    api.post<{ conversationId: string }>(`/networks/${networkId}/steward/enable`, {}),

  /** Switch a network's steward off. */
  disableSteward: async (networkId: string): Promise<void> => {
    await api.post(`/networks/${networkId}/steward/disable`, {});
  },

  /** The steward chat, oldest first; with `after`, only what came after that message. */
  getStewardChat: async (networkId: string, after?: string): Promise<StewardChatMessage[]> => {
    const query = after ? `?after=${encodeURIComponent(after)}` : '';
    const response = await api.get<{ messages?: StewardChatMessage[] }>(`/networks/${networkId}/steward/chat${query}`);
    return response.messages ?? [];
  },

  /** The network's members by name and role, as the steward routes list them; used to name who wrote in the steward chat. */
  getStewardMembers: async (networkId: string): Promise<{ userId: string; name: string; role: 'owner' | 'admin' | 'member' }[]> => {
    const response = await api.get<{ members?: { userId: string; name: string; role: 'owner' | 'admin' | 'member' }[] }>(`/networks/${networkId}/steward/members`);
    return response.members ?? [];
  },

  /** Say something in the steward chat. */
  postStewardChat: (networkId: string, text: string): Promise<{ messageId: string }> =>
    api.post<{ messageId: string }>(`/networks/${networkId}/steward/chat`, { text }),

  // Regenerate invitation link for private networks
  regenerateInvitationLink: async (networkId: string): Promise<Network> => {
    const response = await api.patch<APIResponse<Network>>(`/networks/${networkId}/regenerate-invitation`);
    if (!response.network) {
      throw new Error('Failed to regenerate invitation link');
    }
    return response.network;
  },

  // User Search
  // Search users for adding as members
  searchUsers: async (query: string, networkId?: string): Promise<{ id: string; name: string; email: string; avatar?: string }[]> => {
    const params = new URLSearchParams({ q: query });
    if (networkId) {
      params.append('networkId', networkId);
    }
    const response = await api.get<{ users: { id: string; name: string; email: string; avatar?: string }[] }>(`/networks/search-users?${params.toString()}`);
    return response.users || [];
  },

  // Join a public network
  // Join a public network. With its steward on, this asks instead: status is
  // pending (or waitlisted) and there is no network until the steward lets them in.
  joinNetwork: async (networkId: string): Promise<{ status: PublicJoinStatus; network: Network | null; membership?: Member; alreadyMember?: boolean }> => {
    const response = await api.post<{
      status?: PublicJoinStatus;
      network: Network | null;
      membership?: Member;
      alreadyMember?: boolean;
    }>(`/networks/${networkId}/join`);
    return {
      status: response.status ?? (response.alreadyMember ? 'already_member' : 'joined'),
      network: response.network,
      membership: response.membership,
      alreadyMember: response.alreadyMember
    };
  },

  // Accept invitation: joins, enters an existing membership, or waits for an owner
  acceptInvitation: async (code: string): Promise<{ status: AcceptInvitationStatus; network: Network }> => {
    const response = await api.post<{
      status: AcceptInvitationStatus;
      network: Network;
    }>(`/networks/invitation/${code}/accept`);
    return {
      status: response.status,
      network: response.network,
    };
  },

  /**
   * Index Early for someone without an invitation: the network to ask, and
   * where their request stands. `network` is null when there is nothing to ask for.
   */
  getIndexEarlyAccess: async (): Promise<IndexEarlyAccess> => {
    return api.get<IndexEarlyAccess>('/networks/index-early/access');
  },

  /** Ask for an invite to Index Early. Its owners approve it; asking again changes nothing. */
  requestIndexEarlyInvite: async (): Promise<IndexEarlyAccess> => {
    return api.post<IndexEarlyAccess>('/networks/index-early/request', {});
  },

  // List people waiting for approval to join a network (owner only)
  listJoinRequests: async (networkId: string): Promise<JoinRequest[]> => {
    const response = await api.get<{ requests: JoinRequest[] }>(`/networks/${networkId}/join-requests`);
    return response.requests || [];
  },

  // Approve or decline a pending join request (owner only)
  reviewJoinRequest: async (networkId: string, userId: string, decision: 'approve' | 'decline'): Promise<void> => {
    await api.post(`/networks/${networkId}/join-requests/${userId}/review`, { decision });
  },

  // Get current user's member settings (including permissions)
  getCurrentUserMemberSettings: async (networkId: string): Promise<{ permissions: string[]; isOwner: boolean }> => {
    const response = await api.get<{ permissions: string[]; isOwner: boolean }>(`/networks/${networkId}/member-settings`);
    return {
      permissions: response.permissions || [],
      isOwner: response.isOwner || false
    };
  },

  // Get current user's overview for a network: their intents
  /** A member's view of the network dashboard; works for invite-only networks too. */
  /** Share the network's dashboard with anyone, or with members only. Owners only. */
  setNetworkDashboardSharing: async (networkId: string, isPublic: boolean): Promise<boolean> => {
    const response = await api.patch<{ sharing?: { public: boolean } }>(`/networks/${networkId}/dashboard/sharing`, { public: isPublic });
    return response.sharing?.public ?? isPublic;
  },

  /** @param query - The period, as `rangeQuery` writes it. */
  getNetworkDashboard: async (networkId: string, query = ''): Promise<NetworkDashboardData> => {
    const response = await api.get<{ dashboard?: NetworkDashboardData }>(`/networks/${networkId}/dashboard${query ? `?${query}` : ''}`);
    if (!response.dashboard) throw new Error('Network not found');
    return response.dashboard;
  },

  getNetworkOverview: async (networkId: string): Promise<{
    intents: Array<{ id: string; payload: string; summary?: string | null; createdAt: string; userId: string; userName: string }>;
  }> => {
    const response = await api.get<{
      intents: Array<{ id: string; payload: string; summary?: string | null; createdAt: string; userId: string; userName: string }>;
    }>(`/networks/${networkId}/overview`);
    return {
      intents: response.intents || [],
    };
  },

  // Invite a single member to a network by email
  inviteMember: async (networkId: string, email: string, name?: string): Promise<{ user: { id: string; email: string }; created: boolean; alreadyMember: boolean }> => {
    return api.post(`/networks/${networkId}/members/invite`, { email, name });
  },
});

// Non-authenticated service for public endpoints
export const networksService = {
  // Get network by share code (public access, no auth required)
  getNetworkByShareCode: async (code: string): Promise<Network> => {
    const response = await apiClient.getPublic<APIResponse<Network>>(`/networks/share/${code}`);
    if (!response.network) {
      throw new Error('Network not found');
    }
    return response.network;
  },

  /** Counts for the invite page. Loaded after the network so the page can render first. */
  getNetworkSharePulse: async (code: string): Promise<{ members: number; intents: number; negotiations: number; agents: number; lastActivityAt: string | null }> => {
    const response = await apiClient.getPublic<{ pulse?: { members: number; intents: number; negotiations: number; agents: number; lastActivityAt: string | null } }>(`/networks/share/${code}/pulse`);
    if (!response.pulse) throw new Error('Network not found');
    return response.pulse;
  },

  /** Written overview for the invite page. A cache miss waits on the model. */
  getNetworkShareSummary: async (code: string): Promise<string | null> => {
    const response = await apiClient.getPublic<{ summary?: string | null }>(`/networks/share/${code}/summary`);
    return response.summary ?? null;
  },

  /** The invite page's counts for an open network, by id, for its own link's page. */
  getPublicNetworkPulse: async (networkId: string): Promise<{ members: number; intents: number; negotiations: number; agents: number; lastActivityAt: string | null }> => {
    const response = await apiClient.getPublic<{ pulse?: { members: number; intents: number; negotiations: number; agents: number; lastActivityAt: string | null } }>(`/networks/public/${networkId}/pulse`);
    if (!response.pulse) throw new Error('Network not found');
    return response.pulse;
  },

  /** A network's stats when its owners share them publicly, signed in or not. @param query - The period, as `rangeQuery` writes it. */
  getPublicNetworkDashboard: async (networkId: string, query = ''): Promise<NetworkDashboardData> => {
    const response = await apiClient.getPublic<{ dashboard?: NetworkDashboardData }>(`/networks/public/${networkId}/dashboard${query ? `?${query}` : ''}`);
    if (!response.dashboard) throw new Error('Network not found');
    return response.dashboard;
  },

  /** The invite page's written overview for an open network, by id. */
  getPublicNetworkSummary: async (networkId: string): Promise<string | null> => {
    const response = await apiClient.getPublic<{ summary?: string | null }>(`/networks/public/${networkId}/summary`);
    return response.summary ?? null;
  },
};

// Hook for using networks service with proper error handling
export function useNetworkService() {
  const api = useAuthenticatedAPI();
  return useMemo(() => createNetworksService(api), [api]);
}
