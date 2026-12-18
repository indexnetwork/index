import type { WrappedService } from '../services/wrapped.service';
import { Controller, Get, UseGuards } from '../lib/router/router.decorators';
import { AuthGuard } from '../guards/auth.guard';
import type { AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';

const logger = log.controller.from('wrapped');

/**
 * WrappedController: the signed-in person's character for the year.
 *
 * There is no id in the path on purpose: a Wrapped is only ever the caller's
 * own, so nobody can ask for someone else's.
 */
@Controller('/wrapped')
export class WrappedController {
  constructor(private readonly wrapped: WrappedService) {}

  /**
   * GET /wrapped — the caller's Wrapped.
   *
   * @param _req - Unused; the session names the person.
   * @param user - The authenticated person.
   * @returns Their character with its picture, or a null character.
   */
  @Get('')
  @UseGuards(AuthGuard)
  async getWrapped(_req: Request, user: AuthenticatedUser) {
    try {
      const wrapped = await this.wrapped.forUser(user.id);
      logger.verbose('Wrapped read', { userId: user.id, character: Boolean(wrapped.character), picture: Boolean(wrapped.character?.image) });
      return Response.json({ wrapped });
    } catch (error) {
      logger.error('Wrapped failed', { userId: user.id, error: error instanceof Error ? error.message : String(error) });
      return Response.json({ error: 'Failed to build your Wrapped' }, { status: 500 });
    }
  }
}
