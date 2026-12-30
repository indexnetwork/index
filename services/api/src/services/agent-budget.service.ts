import { AgentDatabaseAdapter } from '../adapters/agent.database.adapter';
import { AgentBudgetDatabaseAdapter, budgetEnabled, HOSTED_AGENT_ID, MAX_MONTHLY_CENTS, pacingEnabled, type AgentBudgetStatus } from '../adapters/agent-budget.database.adapter';

export type { AgentBudgetStatus };
export { budgetEnabled, HOSTED_AGENT_ID, MAX_MONTHLY_CENTS, pacingEnabled };

/** What each of an owner's agents may spend, and what it has spent. */
export class AgentBudgetService {
  constructor(private readonly agents = new AgentDatabaseAdapter()) {}

  /**
   * The agent a budget call is about. Named: it must be one of the owner's
   * live agents, or the system negotiator. Unnamed: whoever takes the owner's
   * turns now — their selected external negotiator, else the hosted seat.
   *
   * @param userId - The owner.
   * @param agentId - The agent the caller named, if any.
   * @returns The agent's id, or null when it is not one of this owner's.
   */
  async resolveAgent(userId: string, agentId?: string | null): Promise<string | null> {
    if (!agentId) return (await this.agents.getSelectedNegotiator(userId))?.id ?? HOSTED_AGENT_ID;
    if (agentId === HOSTED_AGENT_ID) return agentId;
    const agent = await this.agents.getAgent(agentId);
    return agent && agent.ownerId === userId ? agent.id : null;
  }

  /** @param userId - The owner. @param agentId - The agent. @returns Its cap, its spend this month and today, and each intent's record. */
  status(userId: string, agentId: string): Promise<AgentBudgetStatus> {
    return AgentBudgetDatabaseAdapter.status(userId, agentId);
  }

  /** @param userId - The owner. @param agentId - The agent. @param monthlyCents - Its new monthly cap in US cents. @returns Its budget after the change. */
  async setMonthly(userId: string, agentId: string, monthlyCents: number): Promise<AgentBudgetStatus> {
    await AgentBudgetDatabaseAdapter.setMonthly(userId, agentId, monthlyCents);
    return this.status(userId, agentId);
  }
}

export const agentBudgetService = new AgentBudgetService();
