import { SessionOnlyGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Post, UseGuards } from '../lib/router/router.decorators';
import { StewardError, stewardService } from '../services/steward.service';

const logger = log.controller.from('steward');

/**
 * A network's steward, switched on and off by an owner. Both routes take only
 * the owner's own session, never an API key: a key, the steward's included,
 * cannot start or stop a steward.
 */
@Controller('/networks')
export class StewardController {
  /**
   * POST /networks/:id/steward/enable — switch the steward on.
   * @returns `{ conversationId }`, the steward's chat with the owners.
   */
  @Post('/:id/steward/enable')
  @UseGuards(SessionOnlyGuard)
  async enable(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const result = await stewardService.enable(params.id, user.id);
      logger.verbose('Steward enabled', { networkId: params.id });
      return Response.json(result);
    } catch (err: unknown) {
      if (err instanceof StewardError) return Response.json({ error: err.message }, { status: err.status });
      throw err;
    }
  }

  /**
   * POST /networks/:id/steward/disable — switch the steward off.
   */
  @Post('/:id/steward/disable')
  @UseGuards(SessionOnlyGuard)
  async disable(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      await stewardService.disable(params.id, user.id);
      logger.verbose('Steward disabled', { networkId: params.id });
      return Response.json({ success: true });
    } catch (err: unknown) {
      if (err instanceof StewardError) return Response.json({ error: err.message }, { status: err.status });
      throw err;
    }
  }
}
