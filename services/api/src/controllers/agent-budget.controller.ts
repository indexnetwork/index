import { z } from 'zod';

import { AuthGuard, SessionOnlyGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Get, Patch, UseGuards } from '../lib/router/router.decorators';
import { agentBudgetService, MAX_MONTHLY_CENTS } from '../services/agent-budget.service';

const logger = log.controller.from('agent-budget');

const agentIdSchema = z.string().uuid();
const updateSchema = z.object({
  agentId: agentIdSchema.optional(),
  monthlyCents: z.number().int().min(0).max(MAX_MONTHLY_CENTS),
}).strict();

const NOT_YOURS = { error: 'No agent of yours has that id' };

/**
 * An agent's budget. Each agent an owner runs spends from its own; without an
 * `agentId` the call is about whoever takes the owner's turns now. Any of the
 * owner's credentials can read one, so an external agent can pace itself;
 * only the owner's own session can change one, so no agent can raise what it
 * may spend.
 */
@Controller('/agent-budget')
export class AgentBudgetController {
  /** `?agentId=` names the agent. Its cap, what it spent this month and today, and each intent's record. */
  @Get('')
  @UseGuards(AuthGuard)
  async get(req: Request, user: AuthenticatedUser) {
    const named = new URL(req.url).searchParams.get('agentId');
    if (named !== null && !agentIdSchema.safeParse(named).success) return Response.json({ error: 'agentId must be a UUID' }, { status: 400 });
    try {
      const agentId = await agentBudgetService.resolveAgent(user.id, named);
      if (!agentId) return Response.json(NOT_YOURS, { status: 404 });
      return Response.json(await agentBudgetService.status(user.id, agentId));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('get failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /** Set one agent's monthly cap, in US cents. */
  @Patch('')
  @UseGuards(SessionOnlyGuard)
  async update(req: Request, user: AuthenticatedUser) {
    const parsed = updateSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json({ error: `Send { monthlyCents } as whole cents from 0 to ${MAX_MONTHLY_CENTS}, and optionally the agentId it is for` }, { status: 400 });
    }
    try {
      const agentId = await agentBudgetService.resolveAgent(user.id, parsed.data.agentId);
      if (!agentId) return Response.json(NOT_YOURS, { status: 404 });
      return Response.json(await agentBudgetService.setMonthly(user.id, agentId, parsed.data.monthlyCents));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('update failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }
}
