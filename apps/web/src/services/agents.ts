import { useAuthenticatedAPI } from '../lib/api';

export interface Agent {
  id: string;
  ownerId: string;
  name: string;
  type: 'external' | 'system';
  status: 'active' | 'inactive';
  notifyOnOpportunity: boolean;
  dailySummaryEnabled: boolean;
  handleNegotiations: boolean;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** An MCP agent (Grok, Claude, Cursor...) signed in to the user's Index. */
export interface AgentConnection {
  clientId: string;
  name: string | null;
  icon: string | null;
  connectedAt: string;
  lastActiveAt: string;
}

/** The discovery budget of the agent taking your turns (GET /agent-budget); only the fields the web reads. */
export interface AgentBudget {
  /** False where the platform doesn't run budgets; then nothing is ever held back. */
  enabled: boolean;
  monthlyCents: number;
  spentCents: number;
}

/** An agent that took the seat itself over MCP (Grok Bot and the like), rather than one registered by hand. */
export function isMcpSeatAgent(agent: Agent): boolean {
  return typeof agent.metadata?.mcpClientId === "string";
}

/** Which outside host an MCP-linked agent is: a Dot woken over MCP Events, or Grok Bot's webhook routine. */
export function seatHostOf(agent: Agent): "grok" | "dots" | null {
  if (!isMcpSeatAgent(agent)) return null;
  return agent.metadata?.seatHost === "events" ? "dots" : "grok";
}

export const createAgentsService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  list: async (): Promise<Agent[]> => {
    const response = await api.get<{ agents?: Agent[] } | Agent[]>('/agents');
    if (Array.isArray(response)) {
      return response;
    }

    return Array.isArray(response.agents) ? response.agents : [];
  },

  get: async (agentId: string): Promise<Agent> => {
    const response = await api.get<{ agent: Agent }>(`/agents/${agentId}`);
    return response.agent;
  },

  create: async (name: string): Promise<Agent> => {
    const response = await api.post<{ agent: Agent }>('/agents', { name });
    return response.agent;
  },

  update: async (
    agentId: string,
    updates: { name?: string; status?: 'active' | 'inactive'; notifyOnOpportunity?: boolean; dailySummaryEnabled?: boolean; handleNegotiations?: boolean },
  ): Promise<Agent> => {
    const response = await api.patch<{ agent: Agent }>(`/agents/${agentId}`, updates);
    return response.agent;
  },

  delete: async (agentId: string): Promise<void> => {
    await api.delete<void>(`/agents/${agentId}`);
  },

  /** What the agent taking your turns may spend on discovery, and what it has spent. */
  budget: async (): Promise<AgentBudget> => api.get<AgentBudget>('/agent-budget'),

  listConnections: async (): Promise<AgentConnection[]> => {
    const response = await api.get<{ connections?: AgentConnection[] }>('/agents/connections');
    return Array.isArray(response.connections) ? response.connections : [];
  },

  /** Connections plus when any agent last called your Index over MCP (ms). A reconnecting agent adds no connection; lastCallAt still moves. */
  connectionActivity: async (): Promise<{ connections: AgentConnection[]; lastCallAt: number | null }> => {
    const response = await api.get<{ connections?: AgentConnection[]; lastCallAt?: number | null }>('/agents/connections');
    return {
      connections: Array.isArray(response.connections) ? response.connections : [],
      lastCallAt: typeof response.lastCallAt === 'number' ? response.lastCallAt : null,
    };
  },

  revokeConnection: async (clientId: string): Promise<void> => {
    await api.delete<void>(`/agents/connections/${encodeURIComponent(clientId)}`);
  },
});
