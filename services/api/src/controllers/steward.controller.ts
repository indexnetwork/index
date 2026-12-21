import { AuthGuard, SessionOnlyGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Delete, Get, Post, UseGuards } from '../lib/router/router.decorators';
import type { NetworkJoinRequestStatus } from '../schemas/database.schema';
import { StewardError, stewardService, type StewardActor, type StewardDecision } from '../services/steward.service';

const logger = log.controller.from('steward');

const LISTED_STATUSES: readonly NetworkJoinRequestStatus[] = ['pending', 'waitlisted', 'blocked'];
const DECISIONS: readonly StewardDecision[] = ['admit', 'waitlist', 'block'];
/** Longest steward chat message, and longest decision reason, in characters. */
const MAX_TEXT = 8000;
const MAX_REASON = 1000;

/** A refused request as JSON, for StewardError; anything else is rethrown. */
function stewardErrorResponse(err: unknown): Response {
  if (err instanceof StewardError) return Response.json({ error: err.message }, { status: err.status });
  throw err;
}

/** Read a JSON body, or an empty object when there is none or it is not JSON. */
async function readBody(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => ({}));
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

/** Clear the caller for this network's steward routes. */
function actorFor(user: AuthenticatedUser, networkId: string): Promise<StewardActor> {
  return stewardService.authorize(networkId, {
    userId: user.id,
    ...(user.stewardNetworkId !== undefined && { stewardNetworkId: user.stewardNetworkId }),
    ...(user.apiKeyId !== undefined && { apiKeyId: user.apiKeyId }),
  });
}

/**
 * A network's steward. Enable and disable take only an owner's own session,
 * never an API key: a key, the steward's included, cannot start or stop a
 * steward. The action routes take the steward's own key for this network, or
 * the session of an owner or admin.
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

  /**
   * GET /networks/:id/steward/join-requests?status=pending|waitlisted|blocked
   * @returns `{ requests }`; without `status`, pending and waitlisted.
   */
  @Get('/:id/steward/join-requests')
  @UseGuards(AuthGuard)
  async joinRequests(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const status = new URL(req.url, 'http://localhost').searchParams.get('status');
      if (status !== null && !LISTED_STATUSES.includes(status as NetworkJoinRequestStatus)) {
        return Response.json({ error: "status must be 'pending', 'waitlisted' or 'blocked'" }, { status: 400 });
      }
      const actor = await actorFor(user, params.id);
      const requests = await stewardService.listJoinRequests(actor.network.id, (status ?? undefined) as NetworkJoinRequestStatus | undefined);
      // The account flag is for the steward's spam check only; an owner's or admin's session never sees it.
      if (actor.callerRole !== 'steward') return Response.json({ requests: requests.map(({ shadowbanned: _flag, ...request }) => request) });
      return Response.json({ requests });
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * GET /networks/:id/steward/members — current members, by name.
   * @returns `{ networkTitle, members: { userId, name, role, joinedAt }[] }`; role is `owner`, `admin` or `member`; joinedAt is `YYYY-MM-DD`.
   */
  @Get('/:id/steward/members')
  @UseGuards(AuthGuard)
  async members(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const actor = await actorFor(user, params.id);
      return Response.json(await stewardService.listMembers(actor));
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * POST /networks/:id/steward/trial-match `{ userId, since? }` — who an
   * applicant would meet here. Persists nothing. With `since` (ISO time),
   * only counterpart intents created or linked into the network after it are
   * screened: a recheck screens only people it has not screened before.
   * @returns `{ matches: { reason }[], intentCount, checkedAt }`; 503 when no screen could run.
   */
  @Post('/:id/steward/trial-match')
  @UseGuards(AuthGuard)
  async trialMatch(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await readBody(req);
      if (typeof body.userId !== 'string' || !body.userId) return Response.json({ error: 'userId is required' }, { status: 400 });
      let since: Date | undefined;
      if (body.since !== undefined && body.since !== null) {
        since = typeof body.since === 'string' ? new Date(body.since) : undefined;
        if (!since || Number.isNaN(since.getTime())) return Response.json({ error: 'since must be an ISO time' }, { status: 400 });
      }
      const actor = await actorFor(user, params.id);
      return Response.json(await stewardService.trialMatch(actor.network.id, body.userId, since));
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * POST /networks/:id/steward/decide `{ userId, decision, reason }`.
   * @returns `{ status }`: `member`, `waitlisted` or `blocked`.
   */
  @Post('/:id/steward/decide')
  @UseGuards(AuthGuard)
  async decide(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await readBody(req);
      if (typeof body.userId !== 'string' || !body.userId) return Response.json({ error: 'userId is required' }, { status: 400 });
      if (!DECISIONS.includes(body.decision as StewardDecision)) {
        return Response.json({ error: "decision must be 'admit', 'waitlist' or 'block'" }, { status: 400 });
      }
      if (typeof body.reason !== 'string' || body.reason.length > MAX_REASON) {
        return Response.json({ error: `reason is required, at most ${MAX_REASON} characters` }, { status: 400 });
      }
      const actor = await actorFor(user, params.id);
      const result = await stewardService.decide(actor, body.userId, body.decision as StewardDecision, body.reason.trim());
      logger.verbose('Steward decision', { networkId: params.id, decision: body.decision });
      return Response.json(result);
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * POST /networks/:id/steward/undo `{ userId }` — take back an admit or a block.
   * @returns `{ status: 'waitlisted' }`.
   */
  @Post('/:id/steward/undo')
  @UseGuards(AuthGuard)
  async undo(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await readBody(req);
      if (typeof body.userId !== 'string' || !body.userId) return Response.json({ error: 'userId is required' }, { status: 400 });
      const actor = await actorFor(user, params.id);
      return Response.json(await stewardService.undo(actor, body.userId));
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * DELETE /networks/:id/steward/members/:memberId `{ block, reason }` —
   * remove a member as the owner; with `block`, they cannot come back.
   * @returns `{ ok: true }`.
   */
  @Delete('/:id/steward/members/:memberId')
  @UseGuards(AuthGuard)
  async removeMember(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await readBody(req);
      if (body.block !== undefined && typeof body.block !== 'boolean') return Response.json({ error: 'block must be a boolean' }, { status: 400 });
      if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > MAX_REASON)) {
        return Response.json({ error: `reason must be text, at most ${MAX_REASON} characters` }, { status: 400 });
      }
      const actor = await actorFor(user, params.id);
      await stewardService.removeMember(actor, params.memberId, {
        block: body.block === true,
        reason: typeof body.reason === 'string' ? body.reason.trim() : '',
      });
      return Response.json({ ok: true });
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * GET /networks/:id/steward/chat?after=messageId
   * @returns `{ messages }`, oldest first.
   */
  @Get('/:id/steward/chat')
  @UseGuards(AuthGuard)
  async getChat(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const after = new URL(req.url, 'http://localhost').searchParams.get('after') || undefined;
      const actor = await actorFor(user, params.id);
      return Response.json({ messages: await stewardService.getChat(actor, after) });
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }

  /**
   * POST /networks/:id/steward/chat `{ text, metadata? }`
   * @returns `{ messageId }`.
   */
  @Post('/:id/steward/chat')
  @UseGuards(AuthGuard)
  async postChat(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > MAX_TEXT) return Response.json({ error: `text is required, at most ${MAX_TEXT} characters` }, { status: 400 });
      const metadata = body.metadata;
      if (metadata !== undefined && (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata))) {
        return Response.json({ error: 'metadata must be an object' }, { status: 400 });
      }
      const actor = await actorFor(user, params.id);
      const result = await stewardService.postChat(actor, text, metadata as Record<string, unknown> | undefined);
      return Response.json(result, { status: 201 });
    } catch (err: unknown) {
      return stewardErrorResponse(err);
    }
  }
}
