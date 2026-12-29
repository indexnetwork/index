import { ZodError } from 'zod';

import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Delete, Get, Patch, Post, Put, UseGuards } from '../lib/router/router.decorators';
import { isStaff } from '../lib/staff';
import { networkInvitationService } from '../services/network-invitation.service';
import { InviteRequestsClosedError, NetworkKeyError, networkService } from '../services/network.service';
import { stewardService } from '../services/steward.service';
import { networkDashboardService, parseRangeQuery } from '../services/network-dashboard.service';

const logger = log.controller.from('network');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

@Controller('/networks')
export class NetworkController {
  /**
   * List networks the authenticated user is a member of.
   */
  @Get('')
  @UseGuards(AuthGuard)
  async list(_req: Request, user: AuthenticatedUser) {
    const result = await networkService.getNetworksForUser(user.id);
    logger.verbose('Networks listed for user', { userId: user.id, count: result.networks.length });
    return Response.json(result);
  }

  /**
   * Create a new network. Authenticated users only.
   */
  @Post('')
  @UseGuards(AuthGuard)
  async create(req: Request, user: AuthenticatedUser) {
    const body = await req.json().catch(() => ({})) as {
      title?: string;
      prompt?: string;
      imageUrl?: string | null;
      joinPolicy?: 'anyone' | 'invite_only';
      metadata?: Record<string, unknown>;
    };

    if (!body.title) {
      return Response.json({ error: 'title is required' }, { status: 400 });
    }

    // Early access: direct network creation is staff-only. Everyone else goes
    // through the reviewed request flow (POST /network-requests). This is the
    // server-side enforcement behind the web UI's "request a network" gate, so
    // API/CLI clients cannot bypass it.
    if (!isStaff(user)) {
      return Response.json(
        { error: 'Network creation is in early access. Submit a request at POST /network-requests.' },
        { status: 403 },
      );
    }


    try {
      const result = await networkService.createNetwork(user.id, {
        title: body.title,
        prompt: body.prompt,
        imageUrl: body.imageUrl,
        joinPolicy: body.joinPolicy,
        metadata: body.metadata,
      });
      logger.verbose('Network created', { networkId: result.id, userId: user.id });
      return Response.json({ network: result });
    } catch (err: unknown) {
      if (err instanceof ZodError) {
        return Response.json({ error: 'Validation failed', details: err.issues }, { status: 400 });
      }
      throw err;
    }
  }

  /**
   * Search people to add to a network: anyone the signed-in user shares a
   * network with, by name or exact email, minus current members of `networkId`.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/search-users')
  @UseGuards(AuthGuard)
  async searchUsers(req: Request, user: AuthenticatedUser) {
    const url = new URL(req.url);
    const q = (url.searchParams.get('q') || '').slice(0, 200);
    const networkId = url.searchParams.get('networkId') || undefined;
    const users = await networkService.searchUsers(user.id, q, networkId);
    return Response.json({ users });
  }

  /**
   * Get all members of every network the signed-in user is a member of (deduplicated).
   * Used for mentionable users (e.g. @mentions in chat).
   */
  @Get('/my-members')
  @UseGuards(AuthGuard)
  async getMyMembers(_req: Request, user: AuthenticatedUser) {
    const members = await networkService.getMembersFromMyNetworks(user.id);
    logger.verbose('My-network members listed', { userId: user.id, count: members.length });
    return Response.json({ members });
  }

  /**
   * Get the roster of a network. Any current member.
   */
  @Get('/:id/members')
  @UseGuards(AuthGuard)
  async getMembers(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const members = await networkService.getMembers(params.id, user.id);
      logger.verbose('Members listed for network', { networkId: params.id, count: members.length });
      return Response.json({
        members,
        metadataKeys: [],
        pagination: { page: 1, limit: members.length, total: members.length, totalPages: 1 },
      });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Add a member to a network. Owner-only.
   */
  @Post('/:id/members')
  @UseGuards(AuthGuard)
  async addMember(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const body = await req.json().catch(() => ({})) as { userId?: string; permissions?: string[] };
    if (!body.userId) {
      return Response.json({ error: 'userId is required' }, { status: 400 });
    }
    try {
      let role: 'owner' | 'member' = 'member';
      if (body.permissions !== undefined) {
        if (!Array.isArray(body.permissions)) {
          return Response.json({ error: "permissions must be an array" }, { status: 400 });
        }
        const isOwnerRole = body.permissions.length === 1 && body.permissions[0] === 'owner';
        const isMemberRole = body.permissions.length === 1 && body.permissions[0] === 'member';
        if (!isOwnerRole && !isMemberRole) {
          return Response.json({ error: "permissions must be exactly ['owner'] or ['member']" }, { status: 400 });
        }
        role = isOwnerRole ? 'owner' : 'member';
      }
      const result = await networkService.addMember(params.id, body.userId, user.id, role);
      // Owner-added people get the email; self-joins (join, invite link, join requests) never reach this route.
      if (!result.alreadyMember && body.userId !== user.id) {
        await networkInvitationService.notifyAdded({ networkId: params.id, userId: body.userId, addedById: user.id });
      }
      return Response.json({ member: result.member, message: result.alreadyMember ? 'Already a member' : 'Member added' });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Update a member's role. Owner-only.
   * Accepts { permissions: ['owner'] } or { permissions: ['member'] }.
   */
  @Patch('/:id/members/:memberId')
  @UseGuards(AuthGuard)
  async updateMemberRole(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const body = await req.json().catch(() => ({})) as { permissions?: string[] };
    if (!body.permissions || !Array.isArray(body.permissions)) {
      return Response.json({ error: 'permissions array is required' }, { status: 400 });
    }
    // Strict validation: only ['owner'] or ['member'] are accepted
    const isOwnerRole = body.permissions.length === 1 && body.permissions[0] === 'owner';
    const isMemberRole = body.permissions.length === 1 && body.permissions[0] === 'member';
    if (!isOwnerRole && !isMemberRole) {
      return Response.json({ error: "permissions must be exactly ['owner'] or ['member']" }, { status: 400 });
    }
    const role = isOwnerRole ? 'owner' as const : 'member' as const;
    try {
      const result = await networkService.updateMemberRole(params.id, params.memberId, user.id, role);
      logger.verbose('Member role updated', { networkId: params.id, memberId: params.memberId, role });
      if (role === 'owner') await stewardService.onOwnerAdded(params.id, params.memberId);
      else await stewardService.onOwnerLost(params.id, params.memberId);
      return Response.json({ member: result.member, message: 'Role updated' });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      if (msg === 'Member not found') {
        return Response.json({ error: msg }, { status: 404 });
      }
      if (msg === 'Cannot demote the last owner' || msg === 'Cannot change your own role') {
        return Response.json({ error: msg }, { status: 400 });
      }
      throw err;
    }
  }

  /**
   * Remove a member from a network. Owner-only.
   */
  @Delete('/:id/members/:memberId')
  @UseGuards(AuthGuard)
  async removeMember(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      await networkService.removeMember(params.id, params.memberId, user.id);
      logger.verbose('Member removed from network', { networkId: params.id, memberId: params.memberId });
      // Owners can remove other owners; the steward may have acted for them.
      await stewardService.onOwnerLost(params.id, params.memberId);
      return Response.json({ success: true });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      if (msg === 'Member not found') {
        return Response.json({ error: msg }, { status: 404 });
      }
      if (msg === 'Cannot remove yourself from the network') {
        return Response.json({ error: msg }, { status: 400 });
      }
      throw err;
    }
  }

  /**
   * Update a network (title, prompt, permissions). Owner-only.
   */
  @Put('/:id')
  @UseGuards(AuthGuard)
  async update(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await req.json().catch(() => ({})) as {
        title?: string;
        /** The index.network/<key> link name; empty or null clears it. */
        key?: string | null;
        prompt?: string | null;
        imageUrl?: string | null;
        joinPolicy?: 'anyone' | 'invite_only';
        metadata?: Record<string, unknown>;
        contextInjection?: { discovery: boolean };
      };

      const result = await networkService.updateNetwork(params.id, user.id, body);
      logger.verbose('Network updated', { networkId: params.id });
      return Response.json({ network: result });
    } catch (err: unknown) {
      if (err instanceof NetworkKeyError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      if (err instanceof ZodError) {
        return Response.json({ error: 'Validation failed', details: err.issues }, { status: 400 });
      }
      throw err;
    }
  }

  /**
   * Update network permissions. Owner-only.
   */
  @Patch('/:id/permissions')
  @UseGuards(AuthGuard)
  async updatePermissions(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const body = await req.json().catch(() => ({})) as { joinPolicy?: 'anyone' | 'invite_only'; requireAdminApproval?: boolean; contextInjection?: { discovery: boolean } };

      const result = await networkService.updatePermissions(params.id, user.id, body);
      logger.verbose('Permissions updated for network', { networkId: params.id });
      return Response.json({ network: result });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Invite a single member to a network by email. Owner-only.
   * Idempotent: adds the user as a member and emails them to sign in. Members
   * who are already in the network get neither a second row nor a second email.
   */
  @Post('/:id/members/invite')
  @UseGuards(AuthGuard)
  async inviteMember(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      await this.assertOwner(params.id, user.id);
    } catch (err) {
      if (err instanceof Response) return err;
      throw err;
    }

    const body = await req.json().catch(() => ({})) as { email?: string; name?: string };
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (!email) {
      return Response.json({ error: 'email is required' }, { status: 400 });
    }
    if (!EMAIL_REGEX.test(email)) {
      return Response.json({ error: 'Invalid email format' }, { status: 400 });
    }

    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : undefined;

    try {
      const result = await networkInvitationService.invite({
        networkId: params.id,
        email,
        name: name || undefined,
        invitedById: user.id,
      });
      return Response.json({
        user: { id: result.user.id, email: result.user.email },
        created: result.created,
        alreadyMember: result.alreadyMember,
      }, { status: result.created ? 201 : 200 });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('email exists but is filtered out')) {
        return Response.json({ error: msg }, { status: 409 });
      }
      logger.error('Invite by email failed', { networkId: params.id, error: msg });
      return Response.json({ error: 'Invite failed' }, { status: 500 });
    }
  }

  /**
   * Rotate a network's invitation link, issuing a fresh code. Owner-only.
   * The previously shared link stops resolving once rotated.
   */
  @Patch('/:id/regenerate-invitation')
  @UseGuards(AuthGuard)
  async regenerateInvitation(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const result = await networkService.regenerateInvitationLink(params.id, user.id);
      logger.verbose('Invitation link regenerated for network', { networkId: params.id });
      return Response.json({ network: result });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return new Response(JSON.stringify({ error: msg }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (msg.includes('not found')) {
        return new Response(JSON.stringify({ error: 'Network not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw err;
    }
  }

  /**
   * Get public networks that the user has not joined (discovery).
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/discovery/public')
  @UseGuards(AuthGuard)
  async getPublicNetworks(_req: Request, user: AuthenticatedUser) {
    const staff = isStaff(user);
    const result = await networkService.getPublicNetworks(user.id, { includeUnfeatured: staff });
    logger.verbose('Public networks listed for user', { userId: user.id, count: result.networks.length });
    return Response.json({ ...result, canFeature: staff });
  }

  /**
   * Feature or unfeature a network under "discover". Staff-only.
   * IMPORTANT: This must come before routes matching /:id.
   */
  @Patch('/:id/featured')
  @UseGuards(AuthGuard)
  async setFeatured(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    if (!isStaff(user)) {
      return Response.json({ error: 'Only Index staff can feature networks' }, { status: 403 });
    }
    const body = await req.json().catch(() => ({})) as { featured?: unknown };
    if (typeof body.featured !== 'boolean') {
      return Response.json({ error: 'featured must be true or false' }, { status: 400 });
    }
    const found = await networkService.setFeatured(params.id, body.featured);
    if (!found) {
      return Response.json({ error: 'Network not found' }, { status: 404 });
    }
    logger.verbose('Network featured set', { networkId: params.id, featured: body.featured, userId: user.id });
    return Response.json({ id: params.id, featured: body.featured });
  }

  /**
   * POST /networks/shared/:userId/ensure — the networks two people share.
   * Opening a profile used to join both to Index Early when they shared none;
   * Index Early is invite-only now, so nothing is joined and `joined` is
   * always false. Kept for clients that still call it.
   * IMPORTANT: This must come before routes matching /:id.
   */
  @Post('/shared/:userId/ensure')
  @UseGuards(AuthGuard)
  async ensureSharedNetwork(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const networks = await networkService.getSharedNetworks(user.id, params.userId);
    return Response.json({ networks, joined: false });
  }

  /**
   * GET /networks/index-early/access — Index Early for someone without an
   * invitation: the network to ask, and whether they are in or waiting. A
   * declined request reads as waiting. `network` is null when there is
   * nothing to ask for.
   * IMPORTANT: This must come before routes matching /:id.
   */
  @Get('/index-early/access')
  @UseGuards(AuthGuard)
  async getIndexEarlyAccess(_req: Request, user: AuthenticatedUser) {
    return Response.json(await networkService.getIndexEarlyAccess(user.id));
  }

  /**
   * POST /networks/index-early/request — ask for an invite to Index Early.
   * The request waits in its owners' approval queue. 409 when it is not
   * taking requests.
   * IMPORTANT: This must come before routes matching /:id.
   */
  @Post('/index-early/request')
  @UseGuards(AuthGuard)
  async requestIndexEarlyInvite(_req: Request, user: AuthenticatedUser) {
    try {
      return Response.json(await networkService.requestIndexEarlyInvite(user.id));
    } catch (err: unknown) {
      if (err instanceof InviteRequestsClosedError) {
        return Response.json({ error: err.message }, { status: 409 });
      }
      throw err;
    }
  }

  /**
   * Get networks shared between the authenticated user and a target user.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/shared/:userId')
  @UseGuards(AuthGuard)
  async getSharedNetworks(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const networks = await networkService.getSharedNetworks(user.id, params.userId);
    logger.verbose('Shared networks fetched', { currentUserId: user.id, targetUserId: params.userId, count: networks.length });
    return Response.json({ networks });
  }

  /**
   * Delete (soft-delete) a network. Owner-only.
   */
  @Delete('/:id')
  @UseGuards(AuthGuard)
  async delete(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      await networkService.deleteNetwork(params.id, user.id);
      logger.verbose('Network deleted', { networkId: params.id, userId: user.id });
      return Response.json({ success: true });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Join a public network.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Post('/:id/join')
  @UseGuards(AuthGuard)
  async joinPublicNetwork(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const { status, network } = await networkService.joinPublicNetwork(params.id, user.id);
      logger.verbose('Public network join', { networkId: params.id, userId: user.id, status });
      return Response.json({ status, network, alreadyMember: status === 'already_member' });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('not found')) {
        return Response.json({ error: msg }, { status: 404 });
      }
      if (msg.includes('not public')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Get current user's member settings (permissions and ownership status).
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/:id/member-settings')
  @UseGuards(AuthGuard)
  async getMemberSettings(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const settings = await networkService.getMemberSettings(params.id, user.id);
      logger.verbose('Member settings retrieved', { networkId: params.id, userId: user.id });
      return Response.json(settings);
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Not a member')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * List the intents shared in a network, across all members. Members only.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/:id/intents')
  @UseGuards(AuthGuard)
  async getIntents(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const url = new URL(req.url);
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));

    try {
      const intents = await networkService.getNetworkIntents(params.id, user.id, { page, limit });
      return Response.json({
        intents: intents.map((intent) => ({ ...intent, createdAt: intent.createdAt.toISOString() })),
        pagination: { page, limit, count: intents.length },
      });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Get the current user's overview for a network: their intents. Members only.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/:id/overview')
  @UseGuards(AuthGuard)
  async getOverview(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const overview = await networkService.getNetworkOverview(params.id, user.id);
      logger.verbose('Network overview retrieved', { networkId: params.id, userId: user.id, intents: overview.intents.length });
      return Response.json(overview);
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied') || msg.includes('Not a member')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Leave a network. Members (non-owners) can leave.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Post('/:id/leave')
  @UseGuards(AuthGuard)
  async leaveNetwork(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      await networkService.leaveNetwork(params.id, user.id);
      logger.verbose('User left network', { networkId: params.id, userId: user.id });
      // An admin who leaves also leaves the steward chat.
      await stewardService.onOwnerLost(params.id, user.id);
      return Response.json({ success: true });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('not found') || msg.includes('not a member')) {
        return Response.json({ error: msg }, { status: 404 });
      }
      if (msg.includes('Cannot leave')) {
        return Response.json({ error: msg }, { status: 400 });
      }
      throw err;
    }
  }

  /**
   * Invite-page counts. Loaded after the network so the page is not blocked on the scans.
   * IMPORTANT: This must come before GET /share/:code and GET /:id.
   */
  @Get('/share/:code/pulse')
  async getNetworkSharePulse(_req: Request, _user: unknown, params: Record<string, string>) {
    const pulse = await networkService.getNetworkSharePulse(params.code);
    if (!pulse) {
      return Response.json({ error: 'Invalid or expired invitation link' }, { status: 404 });
    }
    return Response.json({ pulse });
  }

  /**
   * The invite page's written summary. A cache miss waits on the model, so the
   * page requests it on its own after rendering.
   */
  @Get('/share/:code/summary')
  async getNetworkShareSummary(_req: Request, _user: unknown, params: Record<string, string>) {
    const result = await networkService.getNetworkShareSummary(params.code);
    if (!result) {
      return Response.json({ error: 'Invalid or expired invitation link' }, { status: 404 });
    }
    return Response.json(result);
  }

  /**
   * Get a network by its invitation share code (no auth required).
   * Used by the /l/[code] invitation page to preview the network before authentication.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/share/:code')
  async getNetworkByShareCode(_req: Request, _user: unknown, params: Record<string, string>) {
    const network = await networkService.getNetworkByShareCode(params.code);
    if (!network) {
      return Response.json({ error: 'Invalid or expired invitation link' }, { status: 404 });
    }
    return Response.json({ network });
  }

  /**
   * Accept an invitation to join a network using the invitation code.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Post('/invitation/:code/accept')
  @UseGuards(AuthGuard)
  async acceptInvitation(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const result = await networkService.acceptInvitation(params.code, user.id);
      return Response.json(result);
    } catch (err: unknown) {
      const msg = errorMessage(err);
      const isKnownError = msg.includes('Invalid or expired invitation link');
      logger.warn('Failed to accept invitation', { error: msg, userId: user.id });
      return Response.json({ error: isKnownError ? msg : 'Failed to accept invitation' }, { status: isKnownError ? 400 : 500 });
    }
  }

  /**
   * List the people waiting for approval to join a network. Owner-only.
   */
  @Get('/:id/join-requests')
  @UseGuards(AuthGuard)
  async getJoinRequests(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const requests = await networkService.getJoinRequests(params.id, user.id);
      return Response.json({ requests });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  /**
   * Approve or decline a pending join request. Owner-only.
   */
  @Post('/:id/join-requests/:userId/review')
  @UseGuards(AuthGuard)
  async reviewJoinRequest(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const body = await req.json().catch(() => ({})) as { decision?: string };
    if (body.decision !== 'approve' && body.decision !== 'decline') {
      return Response.json({ error: "decision must be 'approve' or 'decline'" }, { status: 400 });
    }
    try {
      await networkService.reviewJoinRequest(params.id, params.userId, user.id, body.decision);
      logger.verbose('Join request reviewed', { networkId: params.id, targetUserId: params.userId, decision: body.decision });
      return Response.json({ success: true });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      if (msg.includes('Join request not found')) {
        return Response.json({ error: msg }, { status: 404 });
      }
      throw err;
    }
  }

  /**
   * An open network's counts by id, for its own link's page; the invite page's
   * pulse, without an invite. Also for a network that takes invite requests.
   * 404 for other invite-only networks.
   * IMPORTANT: This must come before GET /public/:id and GET /:id.
   */
  @Get('/public/:id/pulse')
  async getPublicNetworkPulse(_req: Request, _user: unknown, params: Record<string, string>) {
    const pulse = await networkService.getPublicNetworkPulse(params.id);
    if (!pulse) return Response.json({ error: 'Network not found' }, { status: 404 });
    return Response.json({ pulse });
  }

  /**
   * A network's live dashboard when its owners share it publicly: counts,
   * activity over time and themes, no names. 404 otherwise; members read it from
   * GET /:id/dashboard.
   * IMPORTANT: This must come before GET /public/:id and GET /:id.
   */
  @Get('/public/:id/dashboard')
  async getPublicNetworkDashboard(req: Request, _user: unknown, params: Record<string, string>) {
    return dashboardResponse(params.id, null, req);
  }

  /** The same dashboard for a member when shared publicly; for an owner either way. */
  @Get('/:id/dashboard')
  @UseGuards(AuthGuard)
  async getNetworkDashboard(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    return dashboardResponse(params.id, user.id, req);
  }

  /** Share the dashboard with anyone, or with owners only. Owner-only. Body: `{ public: boolean }`. */
  @Patch('/:id/dashboard/sharing')
  @UseGuards(AuthGuard)
  async setNetworkDashboardSharing(req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    const body = await req.json().catch(() => ({})) as { public?: unknown };
    if (typeof body.public !== 'boolean') return Response.json({ error: 'public must be true or false' }, { status: 400 });
    try {
      return Response.json({ sharing: await networkDashboardService.setPublic(params.id, user.id, body.public) });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) return Response.json({ error: msg }, { status: 403 });
      throw err;
    }
  }

  /**
   * An open network's "what people are looking for" line by id, or that of one
   * that takes invite requests. 404 for other invite-only networks.
   * IMPORTANT: This must come before GET /public/:id and GET /:id.
   */
  @Get('/public/:id/summary')
  async getPublicNetworkSummary(_req: Request, _user: unknown, params: Record<string, string>) {
    const result = await networkService.getPublicNetworkSummary(params.id);
    if (!result) return Response.json({ error: 'Network not found' }, { status: 404 });
    return Response.json(result);
  }

  /**
   * Get a public network by ID (no auth required). Only for networks with
   * joinPolicy 'anyone', and one that takes invite requests.
   * IMPORTANT: This must come before GET /:id to avoid route collision.
   */
  @Get('/public/:id')
  async getPublicNetwork(_req: Request, _user: unknown, params: Record<string, string>) {
    const network = await networkService.getPublicNetworkById(params.id);
    if (!network) {
      return Response.json({ error: 'Network not found' }, { status: 404 });
    }
    return Response.json({ network });
  }

  /**
   * Get a single network by ID or key with owner info and member count. Members-only.
   * IMPORTANT: This must come AFTER specific routes like /discovery/public and /:id/join.
   */
  @Get('/:id')
  @UseGuards(AuthGuard)
  async get(_req: Request, user: AuthenticatedUser, params: Record<string, string>) {
    try {
      const network = await networkService.getNetworkById(params.id, user.id);
      if (!network) {
        return Response.json({ error: 'Network not found' }, { status: 404 });
      }
      return Response.json({ network });
    } catch (err: unknown) {
      const msg = errorMessage(err);
      if (msg.includes('Access denied')) {
        return Response.json({ error: msg }, { status: 403 });
      }
      throw err;
    }
  }

  private async assertOwner(networkId: string, userId: string): Promise<void> {
    let network: Awaited<ReturnType<typeof networkService.getNetworkById>>;
    try {
      network = await networkService.getNetworkById(networkId, userId);
    } catch {
      throw Response.json({ error: 'Access denied' }, { status: 403 });
    }
    if (!network) {
      throw Response.json({ error: 'Network not found' }, { status: 404 });
    }
    const isOwner = await networkService.isNetworkOwner(networkId, userId);
    if (!isOwner) {
      throw Response.json({ error: 'Owner-only operation' }, { status: 403 });
    }
  }

}

/**
 * A network's stats for the period in the query (`range`, or `from` and `to`
 * with `range=custom`; `tz`). 400 for a period that can't be read, 404 when
 * the viewer may not see them.
 */
async function dashboardResponse(networkId: string, userId: string | null, req: Request): Promise<Response> {
  const query = parseRangeQuery(new URL(req.url).searchParams);
  if (!query) return Response.json({ error: 'Bad range' }, { status: 400 });
  try {
    const dashboard = await networkDashboardService.forViewer(networkId, userId, query);
    if (!dashboard) return Response.json({ error: 'Network not found' }, { status: 404 });
    return Response.json({ dashboard });
  } catch (err: unknown) {
    if (errorMessage(err) === 'Bad range') return Response.json({ error: 'Bad range' }, { status: 400 });
    throw err;
  }
}
