import { AgentBudgetDatabaseAdapter, budgetEnabled, MAX_MONTHLY_CENTS, type AgentBudgetStatus } from '../adapters/agent-budget.database.adapter';

export type { AgentBudgetStatus };
export { budgetEnabled, MAX_MONTHLY_CENTS };

/** What an owner lets their agent spend, and what it has spent. */
export class AgentBudgetService {
  /** @param userId - The owner. @returns The cap, this month's and today's spend, and each intent's record. */
  status(userId: string): Promise<AgentBudgetStatus> {
    return AgentBudgetDatabaseAdapter.status(userId);
  }

  /** @param userId - The owner. @param monthlyCents - The new monthly cap in US cents. @returns The budget after the change. */
  async setMonthly(userId: string, monthlyCents: number): Promise<AgentBudgetStatus> {
    await AgentBudgetDatabaseAdapter.setMonthly(userId, monthlyCents);
    return this.status(userId);
  }
}

export const agentBudgetService = new AgentBudgetService();
