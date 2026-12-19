import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { Controller, Get, UseGuards } from '../lib/router/router.decorators';
import { isStewardFrame, isStewardRawFrame } from '../lib/steward/steward-key';
import { presentUserEvent, readUserEventPage } from '../lib/user-events';
import { AgentConversationError, ConversationService } from '../services/conversation.service';
import { stewardService } from '../services/steward.service';

/**
 * The authenticated user's single realtime channel.
 *
 * It is not a conversation resource: the same stream carries conversation
 * messages and the notification frames (`opportunity.*`, `negotiation.*`,
 * `intent.lifecycle`) that agents and desktop toasts read. Consumers
 * discriminate on `type` and ignore what they do not handle.
 */
@Controller('/events')
export class EventsController {
  constructor(private readonly conversationService: ConversationService) {}

  /**
   * GET /events/log — one page of the same feed, oldest first.
   *
   * Does not join a consumer group and does not acknowledge. `after` is the
   * last `eventId` the caller has. `limit` defaults to 100 and stops at 100.
   *
   * @param req - The HTTP request, read for `after` and `limit`
   * @param user - Authenticated user from AuthGuard
   * @returns `{ events, next }`. `next` is the last id when the page is full.
   */
  @Get('/log')
  @UseGuards(AuthGuard)
  async log(req: Request, user: AuthenticatedUser) {
    const params = new URL(req.url).searchParams;
    const after = params.get('after') || undefined;
    const raw = params.get('limit');
    const parsed = raw == null ? 100 : Number(raw);
    const limit = Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 100) : 100;
    try {
      const page = await readUserEventPage(user.id, after, limit);
      const stewardNetworkId = user.stewardNetworkId;
      if (stewardNetworkId === undefined) return Response.json(page);
      // A steward key reads only its network's events. `next` still comes from
      // the unfiltered page, so paging moves past what it may not see.
      return Response.json({
        events: page.events.filter((frame) => isStewardFrame(frame, stewardNetworkId)),
        next: page.next,
      });
    } catch {
      return Response.json({ error: 'Event stream is temporarily unavailable' }, { status: 503 });
    }
  }

  /**
   * GET /events — open the user's SSE channel.
   *
   * Every frame carries its stream id, so a client resumes where it stopped by
   * reconnecting with `Last-Event-ID` (or `?after=`). An agent that passes
   * `?consumer=<agentId>` instead keeps its offset server-side.
   *
   * @param req - The HTTP request, read for the resume offset and consumer name
   * @param user - Authenticated user from AuthGuard
   * @returns SSE event stream
   */
  @Get('')
  @UseGuards(AuthGuard)
  async subscribe(req: Request, user: AuthenticatedUser) {
    const params = new URL(req.url).searchParams;
    const stewardNetworkId = user.stewardNetworkId;
    const stewardApiKeyId = user.apiKeyId;
    let subscription;
    try {
      subscription = await this.conversationService.openEventStream(user.id, {
        after: req.headers.get('Last-Event-ID') ?? params.get('after') ?? undefined,
        consumer: params.get('consumer') ?? undefined,
        stewardNetworkId,
      });
    } catch (error: unknown) {
      if (error instanceof AgentConversationError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      return Response.json({ error: 'Event stream is temporarily unavailable' }, { status: 503 });
    }

    const encoder = new TextEncoder();
    let keepaliveInterval: ReturnType<typeof setInterval> | null = null;
    let cancelled = false;

    const readableStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`));

        subscription.onMessage(({ id, data }) => {
          // A steward key sees only its network's events. Skipped entries are
          // still acknowledged by the stream, so its offset moves past them.
          if (stewardNetworkId !== undefined && !isStewardRawFrame(data, stewardNetworkId)) return;
          try {
            controller.enqueue(encoder.encode(`id: ${id}\ndata: ${presentUserEvent(id, data)}\n\n`));
          } catch { /* stream closed */ }
        });

        // A steward key's stream ends once the key is revoked or the steward
        // is switched off. Checked on each keepalive, so it outlives a disable
        // by at most one interval. A failed check also closes it; the client
        // reconnects and authenticates again.
        let checking = false;
        const stillLive = async (): Promise<boolean> => {
          if (stewardNetworkId === undefined) return true;
          if (!stewardApiKeyId) return false;
          try {
            return await stewardService.isKeyLive(stewardNetworkId, stewardApiKeyId);
          } catch {
            return false;
          }
        };

        keepaliveInterval = setInterval(() => {
          try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { clearInterval(keepaliveInterval!); }
          if (stewardNetworkId === undefined || checking) return;
          checking = true;
          void stillLive().then(async (live) => {
            checking = false;
            if (live || cancelled) return;
            cancelled = true;
            if (keepaliveInterval) clearInterval(keepaliveInterval);
            await subscription.cleanup();
            try { controller.close(); } catch { /* already closed */ }
          });
        }, 15000);
      },
      async cancel() {
        if (cancelled) return;
        cancelled = true;
        if (keepaliveInterval) clearInterval(keepaliveInterval);
        await subscription.cleanup();
      },
    });

    return new Response(readableStream, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' },
    });
  }
}
