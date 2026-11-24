import { z } from 'zod';

import { AuthGuard, isSessionAuthenticated, type AuthenticatedUser } from '../guards/auth.guard';
import { RuntimeConflictError } from '../lib/agent/runtime-errors';
import { Controller, Get, Post, Patch, Delete, UseGuards } from '../lib/router/router.decorators';
import { log } from '../lib/log';
import { AvailabilityConnectionError, availabilityConnectionService } from '../services/availability-connection.service';
import { agentService } from '../services/agent.service';
import { AGENT_DM_ID, AgentConversationError, ConversationService, type PrincipalMessage } from '../services/conversation.service';

type RouteParams = Record<string, string>;

const logger = log.controller.from('conversation');

/**
 * HTTP controller for conversation REST API endpoints.
 * Thin layer: parses requests, delegates to ConversationService, formats responses.
 */
@Controller('/conversations')
export class ConversationController {
  constructor(
    private readonly conversationService: ConversationService,
  ) {}

  /**
   * GET /conversations — list all conversations for the authenticated user.
   *
   * @param _req - The HTTP request object (unused)
   * @param user - Authenticated user from AuthGuard
   * @returns JSON with conversations array
   */
  @Get('')
  @UseGuards(AuthGuard)
  async getConversations(_req: Request, user: AuthenticatedUser) {
    try {
      const conversations = await this.conversationService.getConversations(user.id);
      return Response.json({ conversations });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('getConversations failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * POST /conversations — create a new conversation with participants.
   *
   * @param req - Must include `participants` array in JSON body
   * @param user - Authenticated user from AuthGuard
   * @returns JSON with created conversation
   */
  @Post('')
  @UseGuards(AuthGuard)
  async createConversation(req: Request, user: AuthenticatedUser) {
    let body: { participants?: { participantId: string; participantType: 'user' | 'agent' }[] };
    try {
      body = (await req.json()) as { participants?: { participantId: string; participantType: 'user' | 'agent' }[] };
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (!Array.isArray(body.participants) || body.participants.length === 0) {
      return Response.json({ error: 'participants array is required' }, { status: 400 });
    }

    const callerIncluded = body.participants.some(
      (p) => p.participantId === user.id && p.participantType === 'user',
    );
    if (!callerIncluded) {
      return Response.json(
        { error: 'Authenticated user must be included in participants' },
        { status: 400 },
      );
    }

    try {
      const users = body.participants.filter((p) => p.participantType === 'user');
      const conversation = body.participants.length === 2 && users.length === 2
        ? await this.conversationService.getOrCreateDm(users[0].participantId, users[1].participantId)
        : await this.conversationService.createConversation(body.participants);
      return Response.json({ conversation }, { status: 201 });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('createConversation failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * GET /conversations/:id/messages — get messages for a conversation.
   * Accepts full UUID or short ID prefix.
   *
   * @param req - Optional query params: limit, before, intentId
   * @param user - Authenticated user from AuthGuard
   * @param params - Route params containing the conversation ID or prefix
   * @returns JSON with messages array
   */
  @Get('/:id/messages')
  @UseGuards(AuthGuard)
  async getMessages(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const rawId = params?.id;
    if (!rawId) {
      return Response.json({ error: 'Conversation ID required' }, { status: 400 });
    }

    const resolved = await this.conversationService.resolveId(rawId, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const conversationId = resolved.id;

    const url = new URL(req.url);
    const limit = url.searchParams.get('limit') ? parseInt(url.searchParams.get('limit')!, 10) : undefined;
    const before = url.searchParams.get('before') ?? undefined;
    const intentId = url.searchParams.get('intentId') ?? undefined;
    const beforeSessionId = url.searchParams.get('beforeSessionId') ?? undefined;
    const sessionHistory = url.searchParams.get('sessionHistory') === 'true' || beforeSessionId !== undefined;

    try {
      if (sessionHistory) {
        const history = await this.conversationService.getSessionHistory(conversationId, {
          userId: user.id,
          beforeSessionId,
        });
        return Response.json({
          messages: history.messages,
          sessionId: history.session?.id ?? null,
          hasPreviousSession: history.hasPreviousSession,
          previousSessionCursor: history.hasPreviousSession ? history.session?.id ?? null : null,
        });
      }
      const messages = await this.conversationService.getMessages(conversationId, { limit, before, intentId, userId: user.id });
      // The id is echoed because `agent` resolves to a conversation the caller
      // has no other way to name.
      const agent = intentId && await this.conversationService.isAgentDm(conversationId)
        ? await this.conversationService.agentState(user.id, intentId) : undefined;
      return Response.json({ conversationId, messages, agent });
    } catch (err: unknown) {
      if (err instanceof AgentConversationError) return Response.json({ error: err.message }, { status: err.status });
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      logger.error('getMessages failed', { userId: user.id, conversationId, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * POST /conversations/:id/read — mark a conversation read for the caller.
   * Accepts full UUID or short ID prefix.
   */
  @Post('/:id/read')
  @UseGuards(AuthGuard)
  async markConversationRead(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const rawId = params?.id;
    if (!rawId) {
      return Response.json({ error: 'Conversation ID required' }, { status: 400 });
    }

    const resolved = await this.conversationService.resolveId(rawId, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const conversationId = resolved.id;

    try {
      await this.conversationService.markConversationRead(user.id, conversationId);
      return Response.json({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      logger.error('markConversationRead failed', { userId: user.id, conversationId, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * POST /conversations/:id/messages — send a message in a conversation.
   * Accepts `agent`, a full UUID, or a short ID prefix.
   *
   * An agent-bound API key writing into its owner's agent DM speaks as the
   * agent, and must say which intent it is speaking about; every other
   * credential speaks as the authenticated user. A session token therefore
   * cannot post as the agent.
   *
   * @param req - Must include `parts` array in JSON body; optional `metadata`
   * @param user - Authenticated user from AuthGuard
   * @param params - Route params containing the conversation ID or prefix
   * @returns JSON with created message
   */
  @Post('/:id/messages')
  @UseGuards(AuthGuard)
  async sendMessage(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const rawId = params?.id;
    if (!rawId) {
      return Response.json({ error: 'Conversation ID required' }, { status: 400 });
    }

    const resolved = await this.conversationService.resolveId(rawId, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const conversationId = resolved.id;

    let body: { parts?: unknown[]; metadata?: Record<string, unknown>; questionId?: string | null };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (!Array.isArray(body.parts) || body.parts.length === 0) {
      return Response.json({ error: 'parts array is required' }, { status: 400 });
    }

    // A key-authenticated caller writing into an agent DM writes as the
    // owner's negotiator. The key names no agent, so the selection is what
    // decides — with no negotiator chosen, the write stays a user message.
    const agentDm = await this.conversationService.isAgentDm(conversationId);
    const asAgent = !isSessionAuthenticated(req)
      && agentDm
      && await agentService.getSelectedNegotiator(user.id) !== null;

    if (asAgent && typeof body.metadata?.intentId !== 'string') {
      return Response.json({ error: 'metadata.intentId is required' }, { status: 400 });
    }

    try {
      if (agentDm && !asAgent) {
        if (typeof body.metadata?.intentId !== 'string') throw new AgentConversationError('metadata.intentId is required.', 400);
        if (body.questionId !== undefined && body.questionId !== null && typeof body.questionId !== 'string') throw new AgentConversationError('questionId must name the displayed question.', 400);
        const parts = body.parts as { kind?: string; text?: string }[];
        if (!parts.every((part) => part && part.kind === 'text' && typeof part.text === 'string')) throw new AgentConversationError('Personal-agent messages must contain text.', 400);
        const text = parts.map((part) => part.text).join('\n').trim();
        if (!text) throw new AgentConversationError('Message text is required.', 400);
        const message = await this.conversationService.sendOwnerInput({ userId: user.id, intentId: body.metadata.intentId,
          conversationId, text, questionId: body.questionId ?? null });
        return Response.json({ message }, { status: 201 });
      }
      const msg = asAgent
        ? await this.conversationService.sendAgentMessage(
          conversationId, body.parts, { metadata: body.metadata }
        )
        : await this.conversationService.sendMessage(
          conversationId, user.id, 'user', body.parts, { metadata: body.metadata }
        );
      return Response.json({ message: msg }, { status: 201 });
    } catch (err: unknown) {
      if (err instanceof AgentConversationError) return Response.json({ error: err.message }, { status: err.status });
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      logger.error('sendMessage failed', { userId: user.id, conversationId, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }


  /**
   * POST /conversations/:id/suggest-times — read the caller's connected
   * calendar MCP on demand and return free windows for the next 7 days.
   * Availability is computed in memory and is not stored. The client may
   * send a normal chat message if the user chooses to share a time.
   */
  @Post('/:id/suggest-times')
  @UseGuards(AuthGuard)
  async suggestTimes(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const rawId = params?.id;
    if (!rawId) {
      return Response.json({ error: 'Conversation ID required' }, { status: 400 });
    }
    const resolved = await this.conversationService.resolveId(rawId, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const conversationId = resolved.id;
    if (await this.conversationService.isAgentDm(conversationId)) {
      return Response.json({ error: 'Suggest times in a chat with a person, not your agent.' }, { status: 400 });
    }

    try {
      const suggestion = await availabilityConnectionService.suggestSlots(user.id);
      return Response.json({
        slots: suggestion.slots,
        timeZone: suggestion.timeZone,
        text: suggestion.text,
      });
    } catch (err: unknown) {
      if (err instanceof AvailabilityConnectionError) {
        return Response.json({ error: err.message, code: err.status === 409 ? 'no_connection' : 'availability_error' }, { status: err.status });
      }
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      logger.error('suggestTimes failed', { userId: user.id, conversationId });
      return Response.json({ error: 'Could not read availability.' }, { status: 500 });
    }
  }

  /**
   * POST /conversations/dm — get or create a DM conversation with a peer.
   *
   * @param req - Must include `peerUserId` in JSON body
   * @param user - Authenticated user from AuthGuard
   * @returns JSON with conversation
   */
  @Post('/dm')
  @UseGuards(AuthGuard)
  async getOrCreateDm(req: Request, user: AuthenticatedUser) {
    let body: { peerUserId?: string };
    try {
      body = (await req.json()) as { peerUserId?: string };
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (!body.peerUserId) {
      return Response.json({ error: 'peerUserId is required' }, { status: 400 });
    }

    try {
      const conversation = await this.conversationService.getOrCreateDm(user.id, body.peerUserId);
      // Return the same viewer-scoped summary shape as GET /conversations so
      // a thread opened directly can render match provenance immediately.
      const summary = (await this.conversationService.getConversations(user.id))
        .find((candidate) => candidate.id === conversation.id);
      return Response.json({ conversation: summary ?? conversation });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('getOrCreateDm failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * POST /conversations/agent/h2a — an external executor publishes questions and messages.
   *
   * @param req - `agentId` query fence plus `{ intentId, entries }`.
   * @param user - Authenticated owner (session token).
   * @returns Success when the entries are on the agent DM.
   */
  @Post('/agent/h2a')
  @UseGuards(AuthGuard)
  async publishH2A(req: Request, user: AuthenticatedUser) {
    const agentId = new URL(req.url).searchParams.get('agentId');
    if (!agentId || !z.string().uuid().safeParse(agentId).success) {
      return Response.json({ error: 'agentId must be a UUID' }, { status: 400 });
    }
    let body: { intentId?: string; entries?: PrincipalMessage[] };
    try {
      body = await req.json() as typeof body;
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }
    if (typeof body.intentId !== 'string' || !Array.isArray(body.entries)) {
      return Response.json({ error: 'intentId and entries are required' }, { status: 400 });
    }
    try {
      await this.conversationService.publishH2A({
        userId: user.id, intentId: body.intentId, agentId, entries: body.entries,
      });
      return Response.json({ ok: true });
    } catch (err: unknown) {
      if (err instanceof AgentConversationError) return Response.json({ error: err.message }, { status: err.status });
      if (err instanceof RuntimeConflictError) {
        return Response.json({ error: 'The selected negotiation executor changed; stop this work' }, { status: 409 });
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.error('publishH2A failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * POST /conversations/agent/answers — the owner answers several of their
   * agent's questions at once.
   *
   * One request so the answers land together: written as one batch, they reach
   * the agent as a single state to decide from.
   *
   * @param req - `{ intentId, answers: [{ questionId, text }] }`.
   * @param user - Authenticated owner (session token).
   * @returns The persisted messages.
   */
  @Post('/agent/answers')
  @UseGuards(AuthGuard)
  async answerQuestions(req: Request, user: AuthenticatedUser) {
    let body: { intentId?: string; answers?: { questionId?: unknown; text?: unknown }[] };
    try {
      body = await req.json() as typeof body;
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }
    if (typeof body.intentId !== 'string' || !Array.isArray(body.answers) || !body.answers.length) {
      return Response.json({ error: 'intentId and a non-empty answers array are required' }, { status: 400 });
    }
    const answers = body.answers.map((answer) => ({
      questionId: typeof answer?.questionId === 'string' ? answer.questionId : '',
      text: typeof answer?.text === 'string' ? answer.text.trim() : '',
    }));
    if (answers.some((answer) => !answer.questionId || !answer.text)) {
      return Response.json({ error: 'Every answer needs a questionId and text' }, { status: 400 });
    }

    const resolved = await this.conversationService.resolveId(AGENT_DM_ID, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    try {
      const messages = await this.conversationService.answerQuestions({
        userId: user.id, intentId: body.intentId, conversationId: resolved.id, answers,
      });
      return Response.json({ messages }, { status: 201 });
    } catch (err: unknown) {
      if (err instanceof AgentConversationError) return Response.json({ error: err.message }, { status: err.status });
      const message = err instanceof Error ? err.message : String(err);
      logger.error('answerQuestions failed', { userId: user.id, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * PATCH /conversations/:id/metadata — update metadata for a conversation.
   * Accepts full UUID or short ID prefix.
   *
   * @param req - Must include `metadata` object in JSON body
   * @param user - Authenticated user from AuthGuard
   * @param params - Route params containing the conversation ID or prefix
   * @returns JSON with success status
   */
  @Patch('/:id/metadata')
  @UseGuards(AuthGuard)
  async updateMetadata(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const rawId = params?.id;
    if (!rawId) {
      return Response.json({ error: 'Conversation ID required' }, { status: 400 });
    }

    const resolved = await this.conversationService.resolveId(rawId, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const conversationId = resolved.id;

    let body: { metadata?: Record<string, unknown> };
    try {
      body = (await req.json()) as { metadata?: Record<string, unknown> };
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (!body.metadata || typeof body.metadata !== 'object') {
      return Response.json({ error: 'metadata object is required' }, { status: 400 });
    }

    try {
      await this.conversationService.updateMetadata(conversationId, body.metadata, user.id);
      return Response.json({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      logger.error('updateMetadata failed', { userId: user.id, conversationId, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * DELETE /conversations/:id — hide a conversation for the authenticated user.
   * Accepts full UUID or short ID prefix.
   *
   * @param _req - The HTTP request object (unused)
   * @param user - Authenticated user from AuthGuard
   * @param params - Route params containing the conversation ID or prefix
   * @returns JSON with success status
   */
  @Delete('/:id')
  @UseGuards(AuthGuard)
  async hideConversation(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const rawId = params?.id;
    if (!rawId) {
      return Response.json({ error: 'Conversation ID required' }, { status: 400 });
    }

    const resolved = await this.conversationService.resolveId(rawId, user.id);
    if ('error' in resolved) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const conversationId = resolved.id;

    try {
      await this.conversationService.hideConversation(user.id, conversationId);
      return Response.json({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      logger.error('hideConversation failed', { userId: user.id, conversationId, error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  }

}
