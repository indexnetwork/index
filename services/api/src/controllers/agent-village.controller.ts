import { EVENT_CONTENT_TYPE, EventRefused, readEventBody } from '../lib/agent-village/events';
import { log } from '../lib/log';
import { Controller, Post } from '../lib/router/router.decorators';
import { agentVillageService } from '../services/agent-village.service';

const logger = log.controller.from('agent-village');

const answer = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * Agent Village's events (POST /api/agent-village/events): joined a collective,
 * left one, or delete this person, as Security Event Tokens signed by the
 * account service (lib/agent-village/events.ts). Answered as its own
 * deployments answer: 202 once acted on (a repeat or an unknown person too),
 * 400 or 415 for a refusal, 500 so that the service tries again.
 */
@Controller('/agent-village')
export class AgentVillageController {
  @Post('/events')
  async events(req: Request) {
    if (!agentVillageService.issuer()) return answer(404);
    if (req.headers.get('content-type')?.split(';')[0]?.trim() !== EVENT_CONTENT_TYPE) {
      logger.warn('Agent Village event refused', { reason: 'content_type' });
      return answer(415);
    }
    try {
      const { event, outcome } = await agentVillageService.handleEvent(await readEventBody(req));
      logger.info('Agent Village event', { kind: event.kind, outcome });
      return answer(202);
    } catch (error) {
      if (error instanceof EventRefused) {
        logger.warn('Agent Village event refused', { reason: error.reason });
        return answer(400);
      }
      logger.error('Agent Village event failed', { error: error instanceof Error ? error.message : String(error) });
      return answer(500);
    }
  }
}
