/**
 * Conversation service — typed API client for the conversations endpoints.
 */

/** Well-known conversation id for the caller's own agent DM. */
export const AGENT_DM_ID = 'agent';

export interface ConversationSummary {
  id: string;
  participants: { participantId: string; participantType: 'user' | 'agent'; name: string | null; avatar: string | null; ownerName?: string | null }[];
  lastMessage: { parts: unknown[]; senderId: string; createdAt: string } | null;
  metadata: { title?: string; shareToken?: string } | null;
  /** Viewer-scoped opportunity intent provenance, latest first. */
  via: Array<{ intentId: string; opportunityId: string; title: string }>;
  /** Number of counterpart messages newer than this viewer's read cursor. */
  unreadCount: number;
  lastMessageAt: string | null;
  createdAt: string;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  senderId: string;
  role: 'user' | 'agent';
  /** Durable conversation-session binding for sectioned history reads. */
  sessionId?: string | null;
  parts: unknown[];
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface PrincipalQuestion {
  id: string;
  question: string;
  options?: string[];
  scope: 'intent' | 'match';
  /** `wants` completes "looking for …": the most distinctive part of their intent, once written. */
  matches: { opportunityId: string; counterparty: { id: string; name: string | null; wants?: string } }[];
}

export interface PersonalAgentState {
  status: 'external' | 'hosted';
  /** Every question still waiting on the owner, oldest first. */
  questions: PrincipalQuestion[];
}

export interface ConversationHistory {
  conversationId: string;
  messages: ConversationMessage[];
  agent?: PersonalAgentState;
}

/** One session slice of a conversation's history, with a cursor to the previous session. */
export interface SuggestedTimeSlot {
  start: string;
  end: string;
  label: string;
}

export interface SuggestedTimes {
  slots: SuggestedTimeSlot[];
  timeZone: string;
  text: string;
}

export interface ConversationSessionHistory {
  messages: ConversationMessage[];
  sessionId: string | null;
  hasPreviousSession: boolean;
  previousSessionCursor: string | null;
}

export const createConversationService = (api: ReturnType<typeof import('../lib/api').useAuthenticatedAPI>) => ({
  /** List all conversations for the authenticated user. */
  getConversations: async (): Promise<ConversationSummary[]> => {
    const response = await api.get<{ conversations: ConversationSummary[] }>('/conversations');
    return response.conversations;
  },

  /**
   * Get messages for a conversation. `intentId` filters the agent DM to the
   * messages tagged with that intent, and nothing else.
   *
   * The resolved id comes back with them: `AGENT_DM_ID` is the only way to
   * address the caller's own agent DM, and this is where it becomes a real one.
   */
  getMessages: async (conversationId: string, opts?: { limit?: number; before?: string; intentId?: string }): Promise<ConversationHistory> => {
    const params = new URLSearchParams();
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.before) params.set('before', opts.before);
    if (opts?.intentId) params.set('intentId', opts.intentId);
    const qs = params.toString();
    return api.get<ConversationHistory>(`/conversations/${conversationId}/messages${qs ? `?${qs}` : ''}`);
  },

  /**
   * Get one session's messages for a conversation, newest session first.
   * `beforeSessionId` pages back to the session preceding that cursor.
   */
  getSessionHistory: async (conversationId: string, opts?: { beforeSessionId?: string }): Promise<ConversationSessionHistory> => {
    const params = new URLSearchParams({ sessionHistory: 'true' });
    if (opts?.beforeSessionId) params.set('beforeSessionId', opts.beforeSessionId);
    return api.get<ConversationSessionHistory>(`/conversations/${conversationId}/messages?${params.toString()}`);
  },

  /** Send a message to a conversation. */
  sendMessage: async (conversationId: string, parts: unknown[], opts?: { metadata?: Record<string, unknown>; questionId?: string | null }): Promise<ConversationMessage> => {
    const response = await api.post<{ message: ConversationMessage }>(`/conversations/${conversationId}/messages`, { parts, metadata: opts?.metadata, questionId: opts?.questionId });
    return response.message;
  },

  /**
   * Answer several of the agent's questions in one write, so the wake they
   * trigger sees all of them.
   */
  sendAnswers: async (intentId: string, answers: { questionId: string; text: string }[]): Promise<ConversationMessage[]> => {
    const response = await api.post<{ messages: ConversationMessage[] }>('/conversations/agent/answers', { intentId, answers });
    return response.messages;
  },

  /**
   * Read the caller's connected calendar MCP on demand and return suggested
   * slots for the next 7 days. Nothing is stored; share a time by sending a
   * normal chat message.
   */
  suggestTimes: async (conversationId: string): Promise<SuggestedTimes> => {
    return api.post<SuggestedTimes>(`/conversations/${conversationId}/suggest-times`, {});
  },

  /** Get or create a DM conversation with a peer user. */
  getOrCreateDm: async (peerUserId: string): Promise<ConversationSummary> => {
    const response = await api.post<{ conversation: ConversationSummary }>('/conversations/dm', { peerUserId });
    return response.conversation;
  },

  /** Mark a conversation read for the current viewer. */
  markConversationRead: async (conversationId: string): Promise<void> => {
    await api.post(`/conversations/${conversationId}/read`);
  },

  /** Hide (soft-delete) a conversation. */
  hideConversation: async (conversationId: string): Promise<void> => {
    await api.delete(`/conversations/${conversationId}`);
  },
});
