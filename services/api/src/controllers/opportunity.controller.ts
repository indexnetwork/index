import { z } from 'zod';

import { isSignedAction } from '../lib/app-link';
import { isBotUserAgent } from '../lib/bot-agent';
import { opportunityService } from '../services/opportunity.service';
import type { OpportunityPageService, PageFile } from '../services/opportunity-page.service';
import { recordActivity } from '../services/dormancy.service';
import { introducerService } from '../services/introducer.service';
import { intentService } from '../services/intent.service';
import { userService } from '../services/user.service';
import { negotiationService, negotiationTurnSchema as submitTurnSchema, type NegotiationResumeRejection, type SubmitTurnRejection } from '../services/negotiation.service';
import { Controller, Delete, Get, Post, Patch, UseGuards } from '../lib/router/router.decorators';
import { AuthGuard } from '../guards/auth.guard';
import type { AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { parseMultipartFile } from '../lib/multipart';
import { FILE_SIZE_LIMITS } from '../lib/uploads.config';
import { RuntimeConflictError } from '../lib/agent/runtime-errors';
import { parseListOpportunitiesQuery } from '../services/opportunity.list-query';
import { parseClientEvent } from '../lib/opportunity/opportunity-event.policy';

const logger = log.controller.from('opportunity');

const uuidQuerySchema = z.string().uuid();

const pageConsentSchema = z.object({ agree: z.boolean() }).strict();
const pageNoteSchema = z.object({ text: z.string().trim().min(1).max(4000), public: z.boolean() }).strict();
const pageItemSchema = z.object({ public: z.boolean() }).strict();

/** The opportunity page ships off: its routes answer 404 unless OPPORTUNITY_PAGE_ENABLED is "true". */
const pageEnabled = () => process.env.OPPORTUNITY_PAGE_ENABLED === 'true';
const pageOff = () => Response.json({ error: 'Not found' }, { status: 404 });

/** Sends a page file as a download. */
function fileResponse(file: PageFile): Response {
  const ascii = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  return new Response(new Uint8Array(file.buffer), {
    headers: {
      'Content-Type': file.mimeType,
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
}

const openIntentOpportunitySchema = z.object({
  networkId: z.string().uuid(),
  intents: z.tuple([z.string().uuid(), z.string().uuid()]),
  context: z.string().trim().min(1).max(2000),
}).strict();

const openOpportunitySchema = z.union([openIntentOpportunitySchema, z.object({
  networkId: z.string().uuid(), intentId: z.string().uuid(), counterpartyUserId: z.string().uuid(),
  context: z.string().trim().min(1).max(2000),
}).strict()]);

const OPEN_REFUSALS = {
  not_member: { status: 403, error: 'You are not a member of this network' },
  not_seated: { status: 409, error: 'Participants must be eligible in this network and supplied intents must be active and shared' },
  own_intent: { status: 403, error: 'An introducer owns neither intent, and the two owners must differ' },
} as const;

/** How each refusal to take a turn reads on the wire. */
const REJECTION_RESPONSES: Record<SubmitTurnRejection, { status: number; error: string }> = {
  not_found: { status: 404, error: 'No negotiation for this opportunity' },
  not_a_seat: { status: 403, error: 'You do not hold a seat in this negotiation' },
  already_settled: { status: 409, error: 'This negotiation has already settled' },
  not_your_turn: { status: 403, error: 'It is not your turn' },
  counter_is_first: { status: 400, error: 'counter needs a turn to answer; use propose' },
  accept_without_offer: { status: 400, error: 'accept needs a standing propose from the other seat; answer a counter by proposing again' },
  propose_over_offer: { status: 400, error: 'a proposal from the other seat is already standing; counter, accept or decline it' },
  intent_inactive: { status: 409, error: 'An intent in this negotiation is paused or removed' },
  invalid_turn: { status: 400, error: 'Invalid negotiation action or message' },
  raced: { status: 409, error: 'The other seat moved first; re-read the negotiation' },
  budget_exhausted: { status: 402, error: "Your agent's budget cannot cover this turn now: the month, today, its open proposals or your inbox is full" },
  owner_dormant: { status: 409, error: 'Index holds this seat while its owner is away; it resumes when they are back' },
};

/** How each refusal to resume reads on the wire. */
const RESUME_REJECTION_RESPONSES: Record<NegotiationResumeRejection, { status: number; error: string }> = {
  not_found: REJECTION_RESPONSES.not_found,
  not_a_seat: REJECTION_RESPONSES.not_a_seat,
  already_settled: REJECTION_RESPONSES.already_settled,
  intent_inactive: REJECTION_RESPONSES.intent_inactive,
  not_paused: { status: 409, error: 'This negotiation is not paused; a seat already has the turn' },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Route params when path has :id or :networkId */
type RouteParams = Record<string, string>;

/**
 * OpportunityController: REST API for opportunities.
 * Uses OpportunityService for all business logic and graph operations.
 */
@Controller('/opportunities')
export class OpportunityController {
  constructor(private readonly pages: OpportunityPageService) {}

  /**
   * GET /opportunities — list opportunities for the authenticated user.
   * Always returns presenter-built cards. Use peerUserId for accepted chat context.
   * Intent-scoped lists live at GET /intents/:id/opportunities.
   */
  @Get('')
  @UseGuards(AuthGuard)
  async listOpportunities(req: Request, user: AuthenticatedUser, _params?: RouteParams) {
    const url = new URL(req.url, `http://${req.headers.get('host') || 'localhost'}`);
    const query = parseListOpportunitiesQuery(url);
    if (query instanceof Response) return query;

    const result = await opportunityService.presentOpportunitiesForViewer(user.id, query);

    if ('error' in result) {
      logger.error('listOpportunities failed', { userId: user.id, error: result.error });
      return Response.json({ error: result.error }, { status: 500 });
    }

    logger.verbose('Opportunities listed', { userId: user.id, count: result.opportunities.length });
    return Response.json(result);
  }

  /**
   * POST /opportunities — open an opportunity between two intents the caller
   * owns neither of. The caller holds no seat.
   */
  @Post('')
  @UseGuards(AuthGuard)
  async openOpportunity(req: Request, user: AuthenticatedUser, _params?: RouteParams) {
    const parsed = openOpportunitySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return Response.json({ error: 'Validation failed', details: parsed.error.flatten() }, { status: 400 });
    }
    const { networkId, context } = parsed.data;
    const target = 'intents' in parsed.data ? parsed.data.intents
      : { intentId: parsed.data.intentId, userId: parsed.data.counterpartyUserId };
    const result = await intentService.openOpportunity(user.id, networkId, target, context);
    if (result.kind !== 'ok') {
      const refusal = OPEN_REFUSALS[result.kind];
      return Response.json({ error: refusal.error }, { status: refusal.status });
    }
    return Response.json({ opportunityId: result.opportunityId });
  }

  /** POST /opportunities/pair — open every discoverable intent pair between the caller and a peer. */
  @Post('/pair')
  @UseGuards(AuthGuard)
  async pair(req: Request, user: AuthenticatedUser, _params?: RouteParams) {
    const parsed = z.object({ peerUserId: z.string().uuid() }).strict().safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return Response.json({ error: 'Validation failed', details: parsed.error.flatten() }, { status: 400 });
    }
    const result = await intentService.pairWithUser(user.id, parsed.data.peerUserId);
    if (result.kind !== 'ok') return Response.json({ error: 'No discoverable intents in a shared network' }, { status: 404 });
    return Response.json({ opportunityIds: result.opportunityIds });
  }

  /**
   * POST /opportunities/:id/link-action — accept or decline from a signed link.
   * No session. The signature is the credential. A 409 means the action already landed.
   */
  @Post('/:id/link-action')
  async linkAction(req: Request, _user: unknown, params?: RouteParams) {
    const id = params?.id;
    if (!id) return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    if (isBotUserAgent(req.headers.get('user-agent'))) return Response.json({ error: 'Open this link in a browser' }, { status: 403 });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!isRecord(body)) return Response.json({ error: 'Invalid JSON body' }, { status: 400 });

    const action = body.action;
    const viewer = typeof body.viewer === 'string' ? body.viewer : '';
    const sig = typeof body.sig === 'string' ? body.sig : '';
    const surface = typeof body.surface === 'string' ? body.surface.trim().toLowerCase() : '';
    if (action !== 'accept' && action !== 'decline') {
      return Response.json({ error: 'Invalid action' }, { status: 400 });
    }
    if (!isSignedAction(id, viewer, action, sig)) {
      return Response.json({ error: 'Invalid link' }, { status: 403 });
    }
    // A yes or no from the email is the member themselves, signed in or not.
    recordActivity(viewer);

    const opportunity = await opportunityService.getStoredOpportunity(id);
    const userId = opportunity?.actors.find((entry) => entry.userId !== viewer)?.userId;

    const result = await opportunityService.updateOpportunityStatus(id, action === 'accept' ? 'accepted' : 'rejected', viewer);
    if ('error' in result && result.status !== 409) {
      return Response.json({ error: result.error, ...(userId ? { userId } : {}) }, { status: result.status });
    }

    const values = new Set<string>();
    if (surface) {
      for (const actor of opportunity?.actors.filter((entry) => entry.userId !== viewer) ?? []) {
        for (const value of await userService.socialValuesOnSurface(actor.userId, surface)) values.add(value);
      }
    }
    return Response.json({ values: [...values], ...(userId ? { userId } : {}) });
  }

  /**
   * GET /opportunities/page/share/:code — the shared copy of an opportunity
   * page. Public: the code is the credential, and it reads only while at
   * least one person shares it. Declared before GET /:id.
   */
  @Get('/page/share/:code')
  async getSharedPage(_req: Request, _user: unknown, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const page = await this.pages.getShared(params?.code ?? '');
    if (!page) return Response.json({ error: 'This page is not shared' }, { status: 404 });
    return Response.json(page);
  }

  /** GET /opportunities/:id/page — the opportunity page for one of its two people, written first if needed. */
  @Get('/:id/page')
  @UseGuards(AuthGuard)
  async getPage(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const result = await this.pages.getForViewer(resolved.id, user.id);
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result);
  }

  /** POST /opportunities/:id/page/consent — `{ agree }`: share the page from your side, or stop sharing it. */
  @Post('/:id/page/consent')
  @UseGuards(AuthGuard)
  async setPageConsent(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const body = pageConsentSchema.safeParse(await req.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'Expected { agree: boolean }' }, { status: 400 });
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const result = await this.pages.setConsent(resolved.id, user.id, body.data.agree);
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result);
  }

  /** GET /opportunities/page/share/:code/files/:itemId — a file marked for anyone with the link, on a shared page. */
  @Get('/page/share/:code/files/:itemId')
  async getSharedPageFile(_req: Request, _user: unknown, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const result = await this.pages.getSharedFile(params?.code ?? '', params?.itemId ?? '');
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return fileResponse(result);
  }

  /** POST /opportunities/:id/page/notes — `{ text, public }`: add a note to the page. */
  @Post('/:id/page/notes')
  @UseGuards(AuthGuard)
  async addPageNote(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const body = pageNoteSchema.safeParse(await req.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'Expected { text, public }' }, { status: 400 });
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const result = await this.pages.addNote(resolved.id, user.id, body.data.text, body.data.public);
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result);
  }

  /**
   * POST /opportunities/:id/page/files?public=1&caption=… — multipart `file`:
   * add a file to the page. Visibility and caption ride in the query string.
   */
  @Post('/:id/page/files')
  @UseGuards(AuthGuard)
  async addPageFile(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const query = new URL(req.url).searchParams;
    let file;
    try {
      file = await parseMultipartFile(req, 'file', FILE_SIZE_LIMITS.GENERAL);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Upload failed';
      return Response.json({ error: message === 'File size limit exceeded' ? 'Files can be up to 10 MB' : message }, { status: 400 });
    }
    const result = await this.pages.addFile(resolved.id, user.id, file, query.get('caption') ?? '', query.get('public') === '1');
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result);
  }

  /** PATCH /opportunities/:id/page/items/:itemId — `{ public }`: change who sees one of your items. */
  @Patch('/:id/page/items/:itemId')
  @UseGuards(AuthGuard)
  async setPageItemPublic(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const body = pageItemSchema.safeParse(await req.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'Expected { public: boolean }' }, { status: 400 });
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const result = await this.pages.setItemPublic(resolved.id, user.id, params?.itemId ?? '', body.data.public);
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result);
  }

  /** DELETE /opportunities/:id/page/items/:itemId — remove one of your items. */
  @Delete('/:id/page/items/:itemId')
  @UseGuards(AuthGuard)
  async removePageItem(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const result = await this.pages.removeItem(resolved.id, user.id, params?.itemId ?? '');
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result);
  }

  /** GET /opportunities/:id/page/items/:itemId/file — a file on the page, for either of the two. */
  @Get('/:id/page/items/:itemId/file')
  @UseGuards(AuthGuard)
  async getPageFile(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    if (!pageEnabled()) return pageOff();
    const resolved = await opportunityService.resolveId(params?.id ?? '', user.id);
    if ('error' in resolved) return Response.json({ error: resolved.error }, { status: resolved.status });
    const result = await this.pages.getFileForViewer(resolved.id, user.id, params?.itemId ?? '');
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return fileResponse(result);
  }

  /**
   * GET /opportunities/:id — get one opportunity with presentation for the viewer.
   * Accepts full UUID or short ID prefix.
   */
  @Get('/:id')
  @UseGuards(AuthGuard)
  async getOpportunity(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      logger.warn('Get opportunity missing id', { userId: user.id });
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    const url = new URL(req.url, `http://${req.headers.get('host') || 'localhost'}`);
    const presentationParam = url.searchParams.get('presentation');
    if (presentationParam && presentationParam !== 'skeleton' && presentationParam !== 'full') {
      return Response.json({ error: "Invalid presentation; allowed: 'skeleton', 'full'" }, { status: 400 });
    }
    const presentation = presentationParam === 'skeleton' ? 'skeleton' as const : undefined;

    const result = await opportunityService.getOpportunityWithPresentation(resolved.id, user.id, { presentation });

    if (!result) {
      logger.verbose('Opportunity not found', { userId: user.id, opportunityId: resolved.id });
      return Response.json({ error: 'Opportunity not found' }, { status: 404 });
    }

    if ('error' in result) {
      logger.warn('Get opportunity error', { userId: user.id, opportunityId: resolved.id, error: result.error });
      return Response.json({ error: result.error }, { status: result.status as number });
    }

    return Response.json(result);
  }

  /**
   * PATCH /opportunities/:id/status — update status without intent scope.
   * Intent-scoped updates live at PATCH /intents/:id/opportunities/:opportunityId/status.
   */
  @Patch('/:id/status')
  @UseGuards(AuthGuard)
  async updateStatus(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!isRecord(body)) return Response.json({ error: 'Invalid JSON body' }, { status: 400 });

    const rawStatus = typeof body.status === 'string' ? body.status : undefined;
    const status = rawStatus as 'pending' | 'negotiating' | 'accepted' | 'rejected' | 'expired' | undefined;
    const allowed = ['pending', 'negotiating', 'accepted', 'rejected', 'expired'];
    if (!status || !allowed.includes(status)) {
      return Response.json({ error: 'Invalid status; use one of: ' + allowed.join(', ') }, { status: 400 });
    }

    const result = await opportunityService.updateOpportunityStatus(resolved.id, status, user.id);

    if (result && 'error' in result) {
      return Response.json(
        'advisory' in result ? { error: result.error, advisory: result.advisory } : { error: result.error },
        { status: result.status as number },
      );
    }

    return Response.json(result);
  }

  /**
   * POST /opportunities/:id/start-chat — accept without intent scope.
   * Intent-scoped start-chat lives at POST /intents/:id/opportunities/:opportunityId/start-chat.
   */
  @Post('/:id/start-chat')
  @UseGuards(AuthGuard)
  async startChat(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    const result = await opportunityService.startChat(resolved.id, user.id);
    if ('error' in result) {
      return Response.json(
        'advisory' in result ? { error: result.error, advisory: result.advisory } : { error: result.error },
        { status: result.status },
      );
    }
    return Response.json(result);
  }

  /**
   * POST /opportunities/:id/events — record a client event, e.g. `{ type: 'met' }` or
   * `{ type: 'survey', data: { question, answer } }`. Any non-lifecycle type, any status;
   * the opportunity's status never changes.
   */
  @Post('/:id/events')
  @UseGuards(AuthGuard)
  async recordEvent(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const parsed = parseClientEvent(body);
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    // A report goes to the introducer, under the reporter's settings and once per seat.
    const result = parsed.event.type === 'report'
      ? await introducerService.fileReport(resolved.id, user.id, parsed.event.data)
      : await opportunityService.recordEvent(resolved.id, user.id, parsed.event);
    if ('error' in result) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    logger.verbose('Opportunity event recorded', { userId: user.id, opportunityId: resolved.id, type: parsed.event.type });
    return Response.json(result);
  }

  /**
   * GET /opportunities/:id/negotiation — the opportunity's negotiation with
   * its turn log.
   */
  @Get('/:id/negotiation')
  @UseGuards(AuthGuard)
  async readNegotiation(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    const negotiation = await negotiationService.read(resolved.id, user.id);
    if (!negotiation) return Response.json({ error: 'No negotiation for this opportunity' }, { status: 404 });
    return Response.json({ negotiation });
  }

  /**
   * POST /opportunities/:id/negotiation/resume — take the first turn of a new
   * round on a negotiation paused with nobody to move. The seat's executor
   * calls it when its owner's new context bears on this pair.
   */
  @Post('/:id/negotiation/resume')
  @UseGuards(AuthGuard)
  async resumeNegotiation(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    const agentId = new URL(req.url).searchParams.get('agentId');
    if (agentId !== null && !uuidQuerySchema.safeParse(agentId).success) {
      return Response.json({ error: 'agentId must be a UUID' }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    let result;
    try {
      result = await negotiationService.resume(resolved.id, user.id, agentId ? { userId: user.id, agentId } : undefined);
    } catch (error) {
      if (error instanceof RuntimeConflictError) {
        return Response.json({ error: 'The selected negotiation executor changed; stop this work' }, { status: 409 });
      }
      throw error;
    }
    if ('rejection' in result) {
      const response = RESUME_REJECTION_RESPONSES[result.rejection];
      logger.verbose('Resume refused', { userId: user.id, opportunityId: resolved.id, rejection: result.rejection });
      return Response.json({ error: response.error }, { status: response.status });
    }

    logger.info('Negotiation resumed', { userId: user.id, opportunityId: resolved.id });
    return Response.json({ negotiation: result });
  }

  /**
   * POST /opportunities/:id/negotiation/turns — submit one structured decision.
   */
  @Post('/:id/negotiation/turns')
  @UseGuards(AuthGuard)
  async submitTurn(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) {
      return Response.json({ error: 'Missing opportunity id' }, { status: 400 });
    }

    const agentId = new URL(req.url).searchParams.get('agentId');
    if (agentId !== null && !uuidQuerySchema.safeParse(agentId).success) {
      return Response.json({ error: 'agentId must be a UUID' }, { status: 400 });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = submitTurnSchema.safeParse(raw);
    if (!parsed.success) {
      return Response.json({ error: parsed.error.issues[0]?.message ?? 'Invalid turn' }, { status: 400 });
    }

    const resolved = await opportunityService.resolveId(id, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const opportunityId = resolved.id;

    let result;
    try {
      result = await negotiationService.submitTurn(opportunityId, user.id, parsed.data,
        agentId ? { userId: user.id, agentId } : undefined);
    } catch (error) {
      if (error instanceof RuntimeConflictError) {
        return Response.json({ error: 'The selected negotiation executor changed; stop this work' }, { status: 409 });
      }
      throw error;
    }
    if ('rejection' in result) {
      const response = REJECTION_RESPONSES[result.rejection];
      logger.verbose('Turn refused', { userId: user.id, opportunityId, rejection: result.rejection });
      return Response.json({ error: response.error }, { status: response.status });
    }

    const { replayed, ...negotiation } = result;
    logger.info(replayed ? 'Turn replayed' : 'Turn submitted', {
      userId: user.id,
      opportunityId,
      action: parsed.data.action,
      outcome: result.outcome,
    });
    return Response.json({ negotiation, ...(replayed ? { replayed: true } : {}) });
  }

}
