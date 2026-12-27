import { log } from '../lib/log';
import { getNetworkPulseSummary, SUMMARY_MIN_MEMBERS } from '../lib/network-pulse-summary';
import { executeSendEmail } from '../lib/email/transport.helper';
import { inviteRequestApprovedTemplate } from '../lib/email/templates';
import { indexEarlyNetworkId, takesInviteRequests } from '../lib/index-early';
import { ChatDatabaseAdapter, userDatabaseAdapter } from '../adapters/database.adapter';
import { handleDatabaseAdapter, type HandleCheck } from '../adapters/handle.database.adapter';
import { hasIntro } from '../adapters/profile-hold.database.adapter';
import { ContextInjectionSchema, validateNetworkMetadata } from '../schemas/network.validation';

const logger = log.service.from("NetworkService");

/**
 * Every open invite page polls its counts every few seconds. Viewers of one
 * invite link share a result this fresh, and a single query while one is running.
 * Keyed by share code (or `public:<id>` for an open network's own page), so a
 * rotated code stops being served within the TTL.
 */
const SHARE_PULSE_TTL_MS = 2_500;
type SharePulse = Awaited<ReturnType<ChatDatabaseAdapter['getNetworkShareCounts']>> | null;
const sharePulseCache = new Map<string, { at: number; value: Promise<SharePulse> }>();

/**
 * NetworkService
 *
 * Manages network/community operations.
 * Uses ChatDatabaseAdapter for database operations.
 *
 * RESPONSIBILITIES:
 * - List networks for users
 * - Get single network details
 * - Manage network memberships
 */
/** A refused network link name: 400 when it breaks a rule, 409 when someone holds it. */
export class NetworkKeyError extends Error {
  readonly status: 400 | 409;
  constructor(check: Exclude<HandleCheck, { kind: 'ok' }>) {
    super(check.kind === 'invalid' ? check.error : 'That link name is taken');
    this.name = 'NetworkKeyError';
    this.status = check.kind === 'invalid' ? 400 : 409;
  }
}

/** Index Early, and where one person stands with it. */
export interface IndexEarlyAccess {
  network: { id: string; title: string; key: string | null; imageUrl: string | null } | null;
  /** A blocked request reads as `waitlisted`, a declined one as `pending`. */
  status: 'member' | 'pending' | 'waitlisted' | 'none';
}

/**
 * A decline is never shown to the person who asked: their request reads as
 * still waiting, the way a declined connection request does elsewhere. A
 * waitlisted one (blocked included, already mapped by the adapter) is shown
 * as waitlisted.
 */
function standingShown(standing: 'member' | 'pending' | 'waitlisted' | 'declined' | 'none'): IndexEarlyAccess['status'] {
  return standing === 'declined' ? 'pending' : standing;
}

/** The part of a network's invite card a join page shows. */
function inviteCardShown(card: { id: string; title: string; key: string | null; imageUrl: string | null }): NonNullable<IndexEarlyAccess['network']> {
  return { id: card.id, title: card.title, key: card.key ?? null, imageUrl: card.imageUrl ?? null };
}

/** Asked for an invite where none can be asked for. */
export class InviteRequestsClosedError extends Error {
  constructor() {
    super('This network is not taking invite requests');
    this.name = 'InviteRequestsClosedError';
  }
}

export class NetworkService {
  constructor(private adapter = new ChatDatabaseAdapter()) {}

  /**
   * Get all networks that a user is a member of.
   */
  async getNetworksForUser(userId: string) {
    logger.verbose('Getting networks for user', { userId });
    return this.adapter.getNetworksForUser(userId);
  }

  /**
   * Create a new network with the requesting user as owner.
   */
  async createNetwork(userId: string, data: { title: string; prompt?: string; imageUrl?: string | null; joinPolicy?: 'anyone' | 'invite_only'; metadata?: Record<string, unknown> }) {
    const validatedMetadata = validateNetworkMetadata(data.metadata ?? {});
    logger.verbose('Creating network', { userId, title: data.title });
    const index = await this.adapter.createNetwork({
      ...data,
      metadata: validatedMetadata,
    });
    // Add the creating user as the owner
    await this.adapter.addMemberToNetwork(index.id, userId, 'owner');
    // Every network gets a shareable index.network/<key> link; the owner can change it.
    await handleDatabaseAdapter.assignNetworkKey(index.id, data.title);
    // Fetch the full network details with user and member count
    const fullNetwork = await this.adapter.getNetworkDetail(index.id, userId);
    if (!fullNetwork) {
      throw new Error('Failed to create network');
    }
    return fullNetwork;
  }

  /**
   * Get a public network by ID (no auth required). Returns null if not public.
   */
  async getPublicNetworkById(networkId: string) {
    logger.verbose('Getting public network by id', { networkId });
    return this.adapter.getPublicNetworkDetail(networkId);
  }

  /**
   * Get a single network by ID with owner info and member count.
   * Only members of the network can view it.
   */
  async getNetworkById(networkId: string, userId: string) {
    logger.verbose('Getting network by id', { networkId });
    return this.adapter.getNetworkDetail(networkId, userId);
  }

  /**
   * Update network settings (title, prompt, permissions). Owner-only.
   */
  async updateNetwork(networkId: string, userId: string, data: { title?: string; key?: string | null; prompt?: string | null; imageUrl?: string | null; joinPolicy?: 'anyone' | 'invite_only'; metadata?: Record<string, unknown>; contextInjection?: { discovery: boolean } }) {
    logger.verbose('Updating network', { networkId, userId });
    const { key, ...settings } = data;
    // The link name goes first and fails the whole update, like a username does.
    if (key !== undefined) {
      if (!(await this.adapter.isNetworkOwner(networkId, userId))) {
        throw new Error('Access denied: Not an owner of this network');
      }
      const claimed = await handleDatabaseAdapter.claimNetworkKey(networkId, key);
      if (claimed.kind !== 'ok') throw new NetworkKeyError(claimed);
    }
    data = settings;
    const validatedMetadata = data.metadata !== undefined
      ? validateNetworkMetadata(data.metadata)
      : undefined;
    const validatedContextInjection = data.contextInjection !== undefined
      ? ContextInjectionSchema.parse(data.contextInjection)
      : undefined;
    return this.adapter.updateNetworkSettings(networkId, userId, { ...data, metadata: validatedMetadata, contextInjection: validatedContextInjection });
  }

  /**
   * Update network permissions. Owner-only.
   */
  async updatePermissions(networkId: string, userId: string, data: { joinPolicy?: 'anyone' | 'invite_only'; requireAdminApproval?: boolean; contextInjection?: { discovery: boolean } }) {
    const validatedContextInjection = data.contextInjection !== undefined
      ? ContextInjectionSchema.parse(data.contextInjection)
      : undefined;
    logger.verbose('Updating permissions', { networkId, userId });
    return this.adapter.updateNetworkSettings(networkId, userId, {
      ...data,
      contextInjection: validatedContextInjection,
    });
  }

  /**
   * Rotate a network's invitation link, issuing a fresh code. Owner-only.
   * Works regardless of join policy; previously shared links stop resolving.
   * @param networkId - The network whose invitation link should be rotated
   * @param userId - The caller; must be an owner of the network
   * @returns The updated network with the new invitation code
   * @throws Error if the network is personal or the caller is not an owner
   */
  async regenerateInvitationLink(networkId: string, userId: string) {
    logger.verbose('Regenerating invitation link', { networkId, userId });
    return this.adapter.regenerateInvitationLink(networkId, userId);
  }

  /**
   * Add a member to a network. Owner-only.
   */
  async addMember(networkId: string, userId: string, requestingUserId: string, role: 'owner' | 'member' = 'member') {
    logger.verbose('Adding member', { networkId, userId, role });
    return this.adapter.addMemberForOwner(networkId, userId, requestingUserId, role);
  }

  /**
   * Update a member's role (owner ↔ member). Owner-only.
   * @throws Error if the network is personal, member not found, or last owner.
   */
  async updateMemberRole(networkId: string, targetUserId: string, requestingUserId: string, role: 'owner' | 'member') {
    logger.verbose('Updating member role', { networkId, targetUserId, role });
    return this.adapter.updateMemberRole(networkId, targetUserId, requestingUserId, role);
  }

  /**
   * Remove a member from a network. Owner-only.
   */
  async removeMember(networkId: string, memberId: string, userId: string) {
    logger.verbose('Removing member', { networkId, memberId, userId });
    return this.adapter.removeMemberForOwner(networkId, memberId, userId);
  }

  /**
   * Soft-delete a network. Owner-only.
   */
  async deleteNetwork(networkId: string, userId: string) {
    logger.verbose('Deleting network', { networkId, userId });

    const isOwner = await this.adapter.isNetworkOwner(networkId, userId);
    if (!isOwner) throw new Error('Access denied: Not an owner of this network');
    await this.adapter.deleteNetworkForOwner(networkId, userId);
  }

  /**
   * Get the roster of a network. Any current member can call this; emails are
   * only ever the caller's own.
   */
  async getMembers(networkId: string, userId: string) {
    logger.verbose('Getting members for member', { networkId, userId });
    const raw = await this.adapter.getNetworkMembersForMember(networkId, userId);
    return raw.map(m => ({
      id: m.userId,
      name: m.name,
      email: m.email,
      avatar: m.avatar,
      emailVerified: m.emailVerified,
      permissions: m.permissions,
      createdAt: m.joinedAt,
    }));
  }

  /**
   * List the active intents shared in a network, across all members. Any
   * current member can call this; the adapter refuses non-members.
   */
  async getNetworkIntents(networkId: string, userId: string, options: { page: number; limit: number }) {
    logger.verbose('Getting network intents', { networkId, userId, ...options });
    return this.adapter.getNetworkIntentsForMember(networkId, userId, {
      limit: options.limit,
      offset: (options.page - 1) * options.limit,
    });
  }

  /**
   * Get all members from every network the signed-in user is a member of (deduplicated).
   * Used for mentionable users / @mentions.
   */
  async getMembersFromMyNetworks(userId: string) {
    logger.verbose('Getting members from user networks', { userId });
    const raw = await this.adapter.getMembersFromUserNetworks(userId);
    return raw.map(m => ({
      id: m.userId,
      name: m.name,
      avatar: m.avatar,
    }));
  }

  /**
   * Search people the user shares a network with, for the add-member box.
   * @param excludeNetworkId - Leave out people already in this network.
   */
  async searchUsers(userId: string, q: string, excludeNetworkId?: string) {
    return this.adapter.searchUsersInUserNetworks(userId, q, excludeNetworkId);
  }

  /**
   * Get networks shared between the current user and a target user.
   * @param currentUserId - Authenticated user ID.
   * @param targetUserId - Profile user ID to compare memberships with.
   * @returns Shared networks with member counts.
   */
  async getSharedNetworks(currentUserId: string, targetUserId: string) {
    logger.verbose('Getting shared networks', { currentUserId, targetUserId });
    return this.adapter.getSharedNetworks(currentUserId, targetUserId);
  }

  /**
   * Get public networks that the user has not joined (for discovery).
   * Everyone sees the featured ones; staff also see the rest, to pick from.
   */
  async getPublicNetworks(userId: string, opts: { includeUnfeatured?: boolean } = {}) {
    logger.verbose('Getting public networks for user', { userId, includeUnfeatured: !!opts.includeUnfeatured });
    return this.adapter.getPublicNetworksNotJoined(userId, opts);
  }

  /**
   * Feature or unfeature a network in discovery. Staff-only; the controller checks.
   * @returns false when the network doesn't exist
   */
  async setFeatured(networkId: string, featured: boolean) {
    logger.verbose('Setting network featured', { networkId, featured });
    return this.adapter.setNetworkFeatured(networkId, featured);
  }

  /**
   * Get a network by its invitation share code (public, no auth required).
   * @param code - The invitation share code from the URL
   * @returns The network with owner info and member count, or null if not found.
   *   Counts and the written summary are separate requests so this one stays fast.
   */
  async getNetworkByShareCode(code: string) {
    logger.verbose('Getting network by share code');
    return this.adapter.getNetworkByShareCode(code);
  }

  /**
   * Counts for the invite page. Separate from the network lookup so the page
   * can render before these scans finish.
   */
  async getNetworkSharePulse(code: string) {
    return this.cachedPulse(code, () => this.adapter.getNetworkByShareCode(code)
      .then((network) => (network ? this.adapter.getNetworkShareCounts(network.id) : null)));
  }

  /**
   * The same counts for an open network, by id, for its own link's page. Null
   * for invite-only networks: their numbers stay behind the invite.
   */
  async getPublicNetworkPulse(networkId: string) {
    return this.cachedPulse(`public:${networkId}`, () => this.adapter.getPublicNetworkDetail(networkId)
      .then((network) => (network ? this.adapter.getNetworkShareCounts(network.id) : null)));
  }

  private cachedPulse(key: string, load: () => Promise<SharePulse>) {
    const cached = sharePulseCache.get(key);
    if (cached && Date.now() - cached.at < SHARE_PULSE_TTL_MS) return cached.value;
    const value = load();
    sharePulseCache.set(key, { at: Date.now(), value });
    // A failed scan must not be served to the next viewer.
    value.catch(() => {
      if (sharePulseCache.get(key)?.value === value) sharePulseCache.delete(key);
    });
    for (const [k, entry] of sharePulseCache) {
      if (Date.now() - entry.at >= SHARE_PULSE_TTL_MS) sharePulseCache.delete(k);
    }
    return value;
  }


  /**
   * The aggregate "what people are looking for" line. A cache miss waits on
   * the model, so the page asks for this after it has already rendered.
   */
  async getNetworkShareSummary(code: string) {
    const network = await this.adapter.getNetworkByShareCode(code);
    if (!network) return null;
    return this.summaryFor(network);
  }

  /** The same line for an open network, by id. Null for invite-only networks. */
  async getPublicNetworkSummary(networkId: string) {
    const network = await this.adapter.getPublicNetworkDetail(networkId);
    if (!network) return null;
    return this.summaryFor(network);
  }

  private async summaryFor(network: { id: string; title: string; _count: { members: number } }) {
    if (network._count.members < SUMMARY_MIN_MEMBERS) return { summary: null };
    const intents = await this.adapter.getNetworkShareSummaryIntents(network.id);
    const { summary } = await getNetworkPulseSummary(network.id, {
      networkTitle: network.title,
      intents,
      negotiations: [],
    });
    return { summary };
  }

  /**
   * Accept an invitation to join a network using the invitation code.
   * @param code - The invitation share code
   * @param userId - The authenticated user accepting the invitation
   * @returns The network, membership info, and whether user was already a member
   * @throws Error if the invitation code is invalid or the network is not found
   */
  async acceptInvitation(code: string, userId: string) {
    logger.verbose('Accepting invitation', { userId });
    return this.adapter.acceptNetworkInvitation(code, userId);
  }

  /**
   * The network someone in no network is held at, and where they stand with it.
   * A network they already asked to join (by its link or a request) comes first,
   * so they wait on that one. Otherwise it is Index Early, which is invite-only:
   * a person asks, and its owners let them in.
   *
   * @param userId - Who is asking.
   * @returns `network: null` when there is nothing to wait on or ask for (Index
   *   Early is not configured, or is not taking requests) and the person is not in it.
   */
  async getIndexEarlyAccess(userId: string): Promise<IndexEarlyAccess> {
    const networkId = indexEarlyNetworkId();
    const card = networkId ? await this.adapter.getNetworkInviteCard(networkId) : null;
    const status = card ? standingShown(await this.adapter.getJoinStanding(card.id, userId)) : 'none';
    const takes = !!card && takesInviteRequests(card.id, card.permissions);
    if (card && (status === 'member' || (status === 'pending' && takes))) return { network: inviteCardShown(card), status };
    const waiting = await this.adapter.getWaitingNetworkCard(userId);
    if (waiting) return { network: inviteCardShown(waiting), status: 'pending' };
    if (!card || !takes) return { network: null, status: 'none' };
    return { network: inviteCardShown(card), status };
  }

  /**
   * Ask for an invite to Index Early. Lands in the owners' approval queue,
   * the same one an invitation link feeds. Asking again changes nothing.
   *
   * @param userId - Who is asking.
   * @throws InviteRequestsClosedError when Index Early is not taking requests.
   */
  async requestIndexEarlyInvite(userId: string): Promise<IndexEarlyAccess> {
    const networkId = indexEarlyNetworkId();
    const card = networkId ? await this.adapter.getNetworkInviteCard(networkId) : null;
    if (!card || !takesInviteRequests(card.id, card.permissions)) throw new InviteRequestsClosedError();
    const standing = await this.adapter.requestNetworkInvite(card.id, userId);
    logger.verbose('Invite requested', { userId, networkId: card.id, standing });
    const status = standingShown(standing);
    return { network: { id: card.id, title: card.title, key: card.key ?? null, imageUrl: card.imageUrl ?? null }, status };
  }

  /**
   * Join Index Early by themselves, for someone who signed up through an AI
   * assistant (MCP) and never opens the web app, where this join otherwise
   * happens. Once they are in no network, wait on no other one, and have both
   * an intro and an intent, file the same request the web app files; the
   * steward decides. Never throws.
   *
   * @param userId - Who just wrote an intent or an intro.
   * @returns Where they stand with Index Early afterwards, or null when nothing was filed.
   */
  async joinIndexEarlyIfAlone(userId: string): Promise<IndexEarlyAccess['status'] | null> {
    try {
      const networkId = indexEarlyNetworkId();
      if (!networkId || await this.adapter.isInAnyNetwork(userId)) return null;
      if (await this.adapter.getWaitingNetworkCard(userId)) return null;
      const user = await this.adapter.getUser(userId);
      if (!user || !hasIntro(user.intro)) return null;
      if ((await this.adapter.getActiveIntents(userId)).length === 0) return null;
      const card = await this.adapter.getNetworkInviteCard(networkId);
      if (!card || !takesInviteRequests(card.id, card.permissions)) return null;
      const standing = await this.adapter.requestNetworkInvite(card.id, userId);
      logger.info('Joined Index Early by themselves', { userId, networkId: card.id, standing });
      return standingShown(standing);
    } catch (error) {
      logger.warn('Joining Index Early by themselves failed', { userId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * List the people waiting for approval to join a network. Owner-only.
   * @param networkId - The network whose queue to read
   * @param userId - The caller; must be an owner of the network
   * @returns Pending and waitlisted requesters with name, email, and `status`
   * @throws Error if the caller is not an owner
   */
  async getJoinRequests(networkId: string, userId: string) {
    logger.verbose('Getting join requests', { networkId, userId });
    const raw = await this.adapter.getNetworkJoinRequests(networkId, userId);
    return raw.map(r => ({
      id: r.userId,
      name: r.name,
      email: r.email,
      avatar: r.avatar,
      status: r.status,
      requestedAt: r.requestedAt,
    }));
  }

  /**
   * Approve or decline a pending join request. Owner-only.
   * @param networkId - The network being joined
   * @param targetUserId - The person who asked to join
   * @param userId - The caller; must be an owner of the network
   * @param decision - Whether to approve or decline the request
   * @throws Error if the caller is not an owner or the request is not pending
   */
  async reviewJoinRequest(networkId: string, targetUserId: string, userId: string, decision: 'approve' | 'decline') {
    logger.verbose('Reviewing join request', { networkId, targetUserId, decision });
    const result = await this.adapter.reviewNetworkJoinRequest(networkId, targetUserId, userId, decision);
    if (decision === 'approve') void this.emailApprovedInviteRequest(networkId, targetUserId);
    return result;
  }

  /**
   * Someone waiting to be let in (by a request or an invitation link) hears
   * nothing until an owner decides, so the approval reaches them by email.
   * Never fails the review.
   */
  private async emailApprovedInviteRequest(networkId: string, userId: string): Promise<void> {
    try {
      const card = await this.adapter.getNetworkInviteCard(networkId);
      if (!card) return;
      const user = await userDatabaseAdapter.findById(userId);
      if (!user?.email || user.deletedAt) return;
      const homeUrl = (process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '');
      const rendered = inviteRequestApprovedTemplate({ networkName: card.title, homeUrl });
      await executeSendEmail({ to: user.email, subject: rendered.subject, html: rendered.html, text: rendered.text });
    } catch (error) {
      logger.error('Failed to email approved invite request', { networkId, userId, error: String(error) });
    }
  }

  /**
   * Join a public network. With its steward on, this files a request instead
   * and the network is not returned until the steward lets them in.
   * @returns The outcome, and the network once joined.
   */
  async joinPublicNetwork(networkId: string, userId: string) {
    logger.verbose('Joining public network', { networkId, userId });
    const result = await this.adapter.joinPublicNetwork(networkId, userId);
    if (result.status === 'pending' || result.status === 'waitlisted') {
      return { status: result.status, network: null };
    }
    return { status: result.status, network: await this.adapter.getNetworkDetail(networkId, userId) };
  }

  /**
   * Leave a network. Members (non-owners) can leave.
   */
  async leaveNetwork(networkId: string, userId: string) {
    logger.verbose('Leaving network', { networkId, userId });
    await this.adapter.leaveNetwork(networkId, userId);
  }

  /**
   * Get current user's member settings (permissions and ownership status).
   */
  async getMemberSettings(networkId: string, userId: string) {
    logger.verbose('Getting member settings', { networkId, userId });
    const settings = await this.adapter.getMemberSettings(networkId, userId);
    if (!settings) {
      throw new Error('Not a member of this network');
    }
    return settings;
  }

  /**
   * Compose the /networks overview payload for the current member: their intents
   * in the network. Members only: membership is asserted up front so the
   * current-user scoped read does not run for a non-member. Intents go through
   * the honest, uncapped getNetworkIntentsForMemberOwn.
   */
  async getNetworkOverview(networkId: string, userId: string) {
    logger.verbose('Getting network overview', { networkId, userId });
    const isMember = await this.adapter.isNetworkMember(networkId, userId);
    if (!isMember) {
      throw new Error('Access denied: Not a member of this network');
    }
    const intents = await this.adapter.getNetworkIntentsForMemberOwn(networkId, userId);
    return { intents };
  }

  /**
   * Resolve an network identifier (UUID or key) to a UUID.
   * @param idOrKey - UUID or human-readable key
   * @returns The network UUID, or null if not found
   */
  async resolveNetworkId(idOrKey: string): Promise<string | null> {
    logger.verbose('Resolving network ID or key', { idOrKey });
    return this.adapter.resolveNetworkId(idOrKey);
  }

  /**
   * Check whether a user holds the `'owner'` permission on a network.
   * Delegates to the adapter's permission-based check (network_members.permissions).
   *
   * @param networkId - The network ID
   * @param userId - The user ID to check
   * @returns `true` if the user is an owner, `false` otherwise
   */
  async isNetworkOwner(networkId: string, userId: string): Promise<boolean> {
    return this.adapter.isNetworkOwner(networkId, userId);
  }

}

export const networkService = new NetworkService();
