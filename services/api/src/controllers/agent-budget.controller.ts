import { z } from 'zod';

import { AuthGuard, SessionOnlyGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Get, Patch, UseGuards } from '../lib/router/router.decorators';
import { agentBudgetService, MAX_MONTHLY_CENTS } from '../services/agent-budget.service';

const logger = log.controller.from('agent-budget');

const updateSchema = z.object({ monthlyCents: z.number().int().min(0).max(MAX_MONTHLY_CENTS) }).strict();

/**
 * The owner's agent budget. Any of the owner's credentials can read it, so an
 * external agent can pace itself; only the owner's own session can change it,
 * so no agent can raise what it may spend.
 */
@Controller('/agent-budget')
export class AgentBudgetController {
  /** The cap, what this month and today spent, and each intent's record. */
  @Get('')
  @UseGuards(AuthGuard)
  async get(_req: Request, user: AuthenticatedUser) {
    try {
      return Response.json(await agentBudgetService.status(user.id));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('get failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /** Set the monthly cap, in US cents. */
  @Patch('')
  @UseGuards(SessionOnlyGuard)
  async update(req: Request, user: AuthenticatedUser) {
    const parsed = updateSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json({ error: `monthlyCents must be a whole number of cents from 0 to ${MAX_MONTHLY_CENTS}` }, { status: 400 });
    }
    try {
      return Response.json(await agentBudgetService.setMonthly(user.id, parsed.data.monthlyCents));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('update failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }
}
