import { createDecide, screens, type Decide } from '@indexnetwork/agent';

import { agentDatabaseAdapter, type AgentRegistryStore } from '../adapters/agent.database.adapter';
import { chatDatabaseAdapter, conversationDatabaseAdapter, intentDatabaseAdapter, userDatabaseAdapter, type ConversationDatabaseAdapter } from '../adapters/database.adapter';
import { embedderAdapter } from '../adapters/embedder.adapter';
import { StewardAlreadyOnError, stewardDatabaseAdapter, type StewardDatabaseAdapter, type StewardNetworkRow, type StewardWiring } from '../adapters/steward.database.adapter';
import { background } from '../lib/background';
import { queueMessageEmails } from '../lib/email/message-email.job';
import { executeSendEmail } from '../lib/email/transport.helper';
import { inviteRequestApprovedTemplate, networkStewardAdmittedTemplate } from '../lib/email/templates';
import { takesInviteRequests } from '../lib/index-early';
import { log } from '../lib/log';
import { publishStewardEvent, publishStewardMessage } from '../lib/steward/steward-events';
import { createStewardKey, revokeStewardKey, revokeStewardKeysForNetwork } from '../lib/steward/steward-key';
import { callStewardService, unregisterSteward } from '../lib/steward/steward-service-client';
import type { NetworkJoinRequestStatus } from '../schemas/database.schema';

const logger = log.service.from('StewardService');

/** Screen calls one trial match may make, across all of the applicant's intents. */
const TRIAL_SCREEN_CAP = 20;
/** Nearest intents read per applicant intent. */
const TRIAL_SEARCH_LIMIT = 10;
/** Distinct people screened per applicant intent. */
const TRIAL_PEOPLE_PER_INTENT = 5;
/** Screens one trial match runs at the same time. */
const TRIAL_CONCURRENCY = 5;
/** Longest one trial match may take; screens not finished by then are not a match. */
const TRIAL_BUDGET_MS = 20_000;
/** Longest the closing network fit check may take, after the screens. */
const TRIAL_FIT_MS = 15_000;
/** Steward chat messages returned when the caller names no cursor. */
const CHAT_PAGE = 50;

/** Who is calling a steward action: the steward's own key, or an owner's (or admin's) session. */
export interface StewardCaller {
  userId: string;
  /** Set for a steward key: the network it belongs to. */
  stewardNetworkId?: string;
  /** Set for any API key. */
  apiKeyId?: string;
}

/** A caller cleared to act on one network's steward routes. */
export interface StewardActor {
  network: StewardNetworkRow;
  /** The owner owner-only actions run as: the steward's owner for its key, else the caller or an owner. */
  actingUserId: string;
  /** The caller's own user id. */
  callerUserId: string;
  /** What the caller is: the steward's key, or an owner's or admin's session. */
  callerRole: 'steward' | 'owner' | 'admin';
  decidedBy: 'owner' | 'steward';
}

/** One person the applicant would meet here, in one plain line. */
export interface TrialMatch {
  reason: string;
  /** The applicant's intent that matched. */
  intentId: string;
  /** The member it matched, and their intent. */
  counterpartUserId: string;
  counterpartIntentId: string;
}

export interface TrialMatchResult {
  matches: TrialMatch[];
  intentCount: number;
  /** Set when pair matches were found but the person does not fit this network: why, in a few words. */
  notFit?: string;
  /** ISO time the check started; pass it as the next recheck's `since`. */
  checkedAt: string;
}

export type StewardDecision = 'admit' | 'waitlist' | 'block';

let trialDecideModel: Decide | null = null;

/** The decision model trial matches screen with, made on first use. */
function trialDecide(): Decide {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new StewardError('Trial matches are not available right now', 503);
  trialDecideModel ??= createDecide({
    apiKey,
    headers: { 'HTTP-Referer': 'https://index.network/steward', 'X-Title': 'Index Network Steward' },
  });
  return trialDecideModel;
}

/** One line of at most `max` characters, without trailing punctuation. */
function oneLine(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim().replace(/[.!?;:,\s]+$/, '');
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * Why a trial match is one, from the two statements alone: what the applicant
 * wrote, and what the member here wrote for this network. No names, no scores.
 */
function trialMatchReason(applicantStatement: string, counterpartStatement: string): string {
  return `Looking for: ${oneLine(applicantStatement)}. Someone here: ${oneLine(counterpartStatement)}.`;
}

/** Why someone with matches is still kept waiting, by the network fit check's answer. */
const NOT_FIT: Record<string, string> = {
  off_purpose: "Doesn't fit what this network is for",
  thin: 'Too little in their profile to tell',
  shallow: 'The matches are only on the surface',
};

/**
 * The closing check of a trial match: pair screens found people here this
 * person would talk to, but do they fit this network as a whole? Weighs who
 * they are (bio, location, every intent) against the network's purpose and
 * the members they matched. One decision call; no names go in.
 * @returns `null` when they fit, else why not
 */
async function networkFit(
  decide: Decide,
  input: {
    network: { title: string; purpose: string | null };
    applicant: { bio: string | null; location: string | null; intents: string[] };
    matched: Array<{ bio: string | null; location: string | null; intent: string }>;
  },
  signal: AbortSignal,
): Promise<string | null> {
  // Without a written purpose the members are the network: judge against them alone.
  const hasPurpose = !!input.network.purpose?.trim();
  const { choice } = await decide({
    state: input,
    question: 'A person asked to join this network. Pair checks found members here they would talk to. '
      + (hasPurpose
        ? 'Looking at who they are (bio, location, all their intents) next to what the network is for and who they matched, '
        : 'The network has no written purpose, so judge by the members they matched. Looking at who they are (bio, location, all their intents) next to those members, ')
      + 'do they belong in this network?',
    options: {
      fits: 'They belong: who they are and what they want fit this network and the people they matched.',
      ...(hasPurpose ? { off_purpose: 'What they want has little to do with what this network is for, even if some members overlap.' } : {}),
      thin: 'Their profile and intents are too thin or vague to tell who they are.',
      shallow: 'The matches share only broad words (AI, founders, networking); nothing specific ties them together.',
    },
    signal,
  });
  return choice === 'fits' ? null : NOT_FIT[choice] ?? NOT_FIT.off_purpose!;
}

/** Map the network adapter's thrown messages to steward errors. */
function asStewardError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('Access denied')) throw new StewardError(message, 403);
  if (message.includes('not found') || message.includes('Not found')) throw new StewardError(message, 404);
  if (message.startsWith('Cannot ')) throw new StewardError(message, 409);
  throw error;
}

/** A refused steward change, carrying the HTTP status the controller answers with. */
export class StewardError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'StewardError';
  }
}

/**
 * StewardService
 *
 * Switches a network's steward on and off, and keeps it attached to an owner
 * as roles change. The steward acts for one owner with a key scoped to this
 * one network; its chat with the owners is a conversation whose id is kept in
 * `networks.permissions.steward`.
 */
export class StewardService {
  constructor(
    private readonly db: StewardDatabaseAdapter = stewardDatabaseAdapter,
    private readonly agents: AgentRegistryStore = agentDatabaseAdapter,
    private readonly conversations: ConversationDatabaseAdapter = conversationDatabaseAdapter,
  ) {}

  /**
   * Switch the steward on for a network, public or private, acting for the caller.
   * In a private network it decides link joins; in a public one, every join.
   * Re-enabling reuses the steward conversation. If anything fails, including
   * registration with the steward service, everything made here is undone and
   * the network's steward settings go back to what they were.
   * @param networkId - The network.
   * @param userId - The caller; must be an owner.
   * @returns The steward conversation.
   * @throws StewardError when the caller is not an owner, the steward is
   *   already on, or the steward service fails.
   */
  async enable(networkId: string, userId: string): Promise<{ conversationId: string }> {
    const network = await this.db.getNetwork(networkId);
    if (!network) throw new StewardError('Network not found', 404);
    const owners = await this.db.listOwnerIds(networkId);
    if (!owners.includes(userId)) {
      throw new StewardError('Only an owner of this network can switch its steward on', 403);
    }
    const previous = network.permissions.steward;
    if (previous?.enabled) throw new StewardError('The steward is already on for this network', 409);
    const previousApproval = network.permissions.requireAdminApproval === true;

    const undo: Array<() => Promise<unknown>> = [];
    try {
      // The steward's agent belongs to the owner it acts for.
      const reusable = previous?.agentId ? await this.agents.getAgent(previous.agentId) : null;
      let agentId: string;
      if (reusable && reusable.ownerId === userId) {
        agentId = reusable.id;
      } else {
        const agent = await this.agents.createAgent({
          ownerId: userId,
          name: 'Steward',
          type: 'system',
          metadata: { stewardNetworkId: networkId },
        });
        agentId = agent.id;
        undo.push(() => this.agents.deleteAgent(agent.id));
      }

      // Owners and admins sit in the steward chat.
      const seated = await this.db.listOwnerAndAdminIds(networkId);
      const participants = [
        ...seated.map((id) => ({ participantId: id, participantType: 'user' as const })),
        { participantId: agentId, participantType: 'agent' as const },
      ];
      let conversationId: string;
      if (previous?.conversationId && await this.db.conversationExists(previous.conversationId)) {
        conversationId = previous.conversationId;
        await this.db.addParticipants(conversationId, participants);
        if (agentId !== previous.agentId) {
          undo.push(() => this.db.removeParticipants(conversationId, [agentId]));
        }
      } else {
        const conversation = await this.conversations.createConversation(participants);
        conversationId = conversation.id;
        undo.push(() => this.conversations.deleteConversation(conversation.id));
      }

      const key = await createStewardKey(userId, networkId);
      undo.push(() => revokeStewardKey(key.id));

      const steward: StewardWiring = { enabled: true, agentId, ownerUserId: userId, conversationId, apiKeyId: key.id };
      try {
        await this.db.writeSteward(networkId, steward, true, { onlyIfOff: true });
      } catch (error: unknown) {
        if (error instanceof StewardAlreadyOnError) throw new StewardError(error.message, 409);
        throw error;
      }
      undo.push(() => this.db.writeSteward(networkId, previous ?? null, previousApproval));

      try {
        await callStewardService('POST', '/stewards', {
          networkId,
          ownerUserId: userId,
          agentId,
          apiKey: key.key,
          conversationId,
        });
      } catch (error: unknown) {
        // A timed-out call may still have registered; take it back.
        if (error instanceof Error && error.name === 'TimeoutError') undo.push(() => unregisterSteward(networkId));
        logger.error('Steward registration failed', { networkId, error: error instanceof Error ? error.message : String(error) });
        throw new StewardError('The steward could not be started. It stays off; try again later.', 502);
      }
      undo.push(() => unregisterSteward(networkId));

      // An earlier steward agent of another owner is retired now that this one is live.
      if (previous?.agentId && previous.agentId !== agentId) {
        await this.db.removeParticipants(conversationId, [previous.agentId]);
        await this.agents.deleteAgent(previous.agentId);
      }

      logger.info('Steward enabled', { networkId, agentId, conversationId });
      return { conversationId };
    } catch (error: unknown) {
      for (const step of undo.reverse()) {
        try {
          await step();
        } catch (undoError: unknown) {
          logger.error('Steward enable rollback step failed', { networkId, error: String(undoError) });
        }
      }
      throw error;
    }
  }

  /**
   * Switch the steward off. Its key stops working at once. The ids are kept
   * so switching it back on reuses the conversation. Pending and waitlisted
   * requests stay as they are, for the owners to review.
   * @param networkId - The network.
   * @param userId - The caller; must be an owner.
   * @throws StewardError when the network is missing or the caller is not an owner.
   */
  async disable(networkId: string, userId: string): Promise<void> {
    const network = await this.db.getNetwork(networkId);
    if (!network) throw new StewardError('Network not found', 404);
    const owners = await this.db.listOwnerIds(networkId);
    if (!owners.includes(userId)) {
      throw new StewardError('Only an owner of this network can switch its steward off', 403);
    }
    await this.switchOff(networkId, network.permissions.steward);
  }

  /**
   * A member just became an owner: let them into the steward conversation.
   * Never throws; the role change it follows has already happened.
   * @param networkId - The network.
   * @param userId - The new owner.
   */
  async onOwnerAdded(networkId: string, userId: string): Promise<void> {
    try {
      const steward = (await this.db.getNetwork(networkId))?.permissions.steward;
      if (!steward?.conversationId) return;
      await this.db.addParticipants(steward.conversationId, [{ participantId: userId, participantType: 'user' }]);
    } catch (error: unknown) {
      logger.error('Failed to add owner to steward conversation', { networkId, userId, error: String(error) });
    }
  }

  /**
   * Someone stopped being an owner or admin (demoted, removed, or left). They
   * leave the steward conversation. If the steward acted for them, it moves to another
   * owner, with a new key and registration in the same conversation; with no
   * other owner, or when the move fails, it switches off. Never throws.
   *
   * A move is not a disable: the steward service is never told to forget. The
   * new registration is a POST that replaces the old one, so its cursor and
   * memory stay. The old key is revoked only once the new one is registered,
   * so the old intake never sees a refused key (which would make it forget).
   * @param networkId - The network.
   * @param userId - The former owner.
   */
  async onOwnerLost(networkId: string, userId: string): Promise<void> {
    try {
      const steward = (await this.db.getNetwork(networkId))?.permissions.steward;
      if (!steward) return;
      await this.db.removeParticipants(steward.conversationId, [userId]);
      if (!steward.enabled || steward.ownerUserId !== userId) return;

      const nextOwner = (await this.db.listOwnerIds(networkId)).find((id) => id !== userId);
      if (!nextOwner) {
        await this.switchOff(networkId, steward);
        return;
      }
      // Off (its key now refused on every steward route), but still registered.
      await this.db.writeSteward(networkId, { ...steward, enabled: false });
      try {
        await this.enable(networkId, nextOwner);
      } catch (error: unknown) {
        logger.error('Steward could not move to another owner; switching it off', { networkId, error: String(error) });
        await this.switchOff(networkId, { ...steward, enabled: true });
        return;
      }
      await revokeStewardKey(steward.apiKeyId);
      logger.info('Steward moved to another owner', { networkId });
    } catch (error: unknown) {
      logger.error('Failed to move the steward after an owner change', { networkId, userId, error: String(error) });
    }
  }

  /**
   * Revoke the steward's keys, mark it off, and tell the steward service to
   * forget the network. Only for a real disable, never for a move to another
   * owner. The service call is best effort: with the keys gone the steward
   * can do nothing, and its intake forgets on its own once the key is refused.
   */
  private async switchOff(networkId: string, steward: StewardWiring | undefined): Promise<void> {
    if (!steward?.enabled) return;
    await revokeStewardKey(steward.apiKeyId);
    // Also any key a concurrent or interrupted enable left behind.
    await revokeStewardKeysForNetwork(networkId);
    await this.db.writeSteward(networkId, { ...steward, enabled: false });
    await unregisterSteward(networkId);
    logger.info('Steward disabled', { networkId });
    // A public network goes back to letting anyone in: whoever was still
    // waiting on the steward joins now. Blocked people stay out.
    try {
      const after = await this.db.getNetwork(networkId);
      if (after?.permissions.joinPolicy === 'anyone') await chatDatabaseAdapter.admitPendingJoinRequests(networkId);
    } catch (error: unknown) {
      logger.error('Failed to admit the waiting queue after the steward switched off', { networkId, error: String(error) });
    }
  }

  /**
   * Whether a steward key is still its network's live key. An open event
   * stream asks this on every keepalive and closes once it is false.
   * @param networkId - The steward's network.
   * @param apiKeyId - The key the stream was opened with.
   */
  async isKeyLive(networkId: string, apiKeyId: string): Promise<boolean> {
    return this.db.isStewardKeyLive(networkId, apiKeyId);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Steward actions
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Clear a caller for one network's steward routes. The steward's own live
   * key for this network passes and acts as its owner; a session passes when
   * its user is an owner or admin here. Any other key, a steward key for
   * another network, and everyone else are refused.
   * @param networkId - The network in the route.
   * @param caller - Who is calling.
   * @returns The network and who the actions run as.
   * @throws StewardError 404 when the network is missing, 403 when refused.
   */
  async authorize(networkId: string, caller: StewardCaller): Promise<StewardActor> {
    const network = await this.db.getNetwork(networkId);
    if (!network) throw new StewardError('Network not found', 404);
    const steward = network.permissions.steward;

    if (caller.stewardNetworkId !== undefined) {
      if (caller.stewardNetworkId !== networkId || !steward?.enabled || steward.apiKeyId !== caller.apiKeyId) {
        throw new StewardError("This key does not belong to this network's steward", 403);
      }
      return { network, actingUserId: steward.ownerUserId, callerUserId: caller.userId, callerRole: 'steward', decidedBy: 'steward' };
    }
    if (caller.apiKeyId !== undefined) {
      throw new StewardError("Only the network's steward or an owner's session can do this", 403);
    }

    const permissions = await this.db.getMemberPermissions(networkId, caller.userId);
    if (!permissions?.includes('owner') && !permissions?.includes('admin')) {
      throw new StewardError('Only an owner or admin of this network can do this', 403);
    }
    if (permissions.includes('owner')) {
      return { network, actingUserId: caller.userId, callerUserId: caller.userId, callerRole: 'owner', decidedBy: 'owner' };
    }
    // An admin's owner-level actions run as the steward's owner, else the first owner.
    const owners = await this.db.listOwnerIds(networkId);
    const actingUserId = steward?.ownerUserId && owners.includes(steward.ownerUserId) ? steward.ownerUserId : owners[0];
    if (!actingUserId) throw new StewardError('This network has no owner to act for', 409);
    return { network, actingUserId, callerUserId: caller.userId, callerRole: 'admin', decidedBy: 'owner' };
  }

  /**
   * Join requests waiting on a decision, or those in one state.
   * @param networkId - The network.
   * @param status - One state to list; without it, pending and waitlisted.
   */
  async listJoinRequests(networkId: string, status?: NetworkJoinRequestStatus) {
    const statuses: NetworkJoinRequestStatus[] = status ? [status] : ['pending', 'waitlisted'];
    const rows = await this.db.listJoinRequests(networkId, statuses);
    const now = Date.now();
    const intents = await Promise.all(rows.map((row) => this.db.listShareableStatements(row.userId)));
    return rows.map((row, index) => ({
      userId: row.userId,
      name: row.name,
      bio: row.bio,
      status: row.status,
      source: row.source,
      reason: row.reason,
      createdAt: row.createdAt,
      accountAgeDays: Math.max(0, Math.floor((now - row.accountCreatedAt.getTime()) / 86_400_000)),
      shadowbanned: row.shadowbanned,
      intents: intents[index] ?? [],
    }));
  }

  /**
   * Current members by name, so the steward can tell who an owner means (the
   * join day tells two people with one name apart), and whether a chat message
   * comes from a current owner or admin. Only ids, names, roles and join days:
   * nothing about what anyone does here.
   * @param actor - From {@link authorize}.
   * @returns The network's title and its members.
   */
  async listMembers(actor: StewardActor): Promise<{ networkTitle: string; members: { userId: string; name: string; role: 'owner' | 'admin' | 'member'; joinedAt: string }[] }> {
    const members = await this.db.listMemberNames(actor.network.id);
    return { networkTitle: actor.network.title, members };
  }

  /**
   * Who an applicant would meet here, without anything happening. Each of the
   * applicant's shareable intents is searched against this network's
   * network-visible intents; the nearest five people per intent are screened
   * with the decision model, five at a time, and every `reach` is a match.
   * Writes nothing: no opportunities, no negotiations, no messages. At most
   * {@link TRIAL_SCREEN_CAP} screens per trial, within {@link TRIAL_BUDGET_MS}.
   *
   * Fails closed: a screen whose model call fails, or that has not finished
   * when the budget runs out, is not a match (the shared `screens` default of
   * reaching on failure is for negotiations, not for letting someone in).
   * @param networkId - The network.
   * @param applicantId - Someone with a join request here.
   * @param since - Only counterpart intents created or linked into the network after this; a recheck's way to screen only people it has not screened before.
   * @returns One plain line per match, how many intents were tried, and when the check started (the next recheck's `since`).
   * @throws StewardError 404 when the person has no join request here, 503 when no decision model is configured or every screen failed.
   */
  async trialMatch(networkId: string, applicantId: string, since?: Date): Promise<TrialMatchResult> {
    const checkedAt = new Date();
    if (!await this.db.getJoinRequest(networkId, applicantId)) {
      throw new StewardError('This person has not asked to join this network', 404);
    }
    const applicant = await this.db.getPerson(applicantId);
    if (!applicant) throw new StewardError('This person has not asked to join this network', 404);

    const intents = await this.db.listShareableIntents(applicantId);
    if (intents.length === 0) return { matches: [], intentCount: 0, checkedAt: checkedAt.toISOString() };

    const decide = trialDecide();
    const budget = AbortSignal.timeout(TRIAL_BUDGET_MS);
    const user = { id: applicant.id, name: applicant.name, intro: applicant.intro, location: applicant.location, timezone: applicant.timezone };

    // Who to screen, per intent, up to the cap.
    const work: Array<{ intent: { id: string; statement: string }; userId: string; counterpart: Awaited<ReturnType<typeof intentDatabaseAdapter.listCounterpartyCandidates>>[number] }> = [];
    for (const intent of intents) {
      if (work.length >= TRIAL_SCREEN_CAP || budget.aborted) break;
      const found = await embedderAdapter.searchIntentCandidates(intent.embedding, {
        networkScope: [networkId],
        excludeUserId: applicantId,
        limit: TRIAL_SEARCH_LIMIT,
        minScore: 0,
        ...(since ? { since } : {}),
      });
      const people = new Set<string>();
      const picked = found.filter((candidate) => {
        if (people.size >= TRIAL_PEOPLE_PER_INTENT || people.has(candidate.userId)) return false;
        people.add(candidate.userId);
        return true;
      });
      if (picked.length === 0) continue;
      const details = new Map(
        (await intentDatabaseAdapter.listCounterpartyCandidates(intent.id, picked.map((candidate) => candidate.id)))
          .map((row) => [row.id, row]),
      );
      for (const candidate of picked) {
        if (work.length >= TRIAL_SCREEN_CAP) break;
        const counterpart = details.get(candidate.id);
        if (counterpart) work.push({ intent: { id: intent.id, statement: intent.statement }, userId: candidate.userId, counterpart });
      }
    }
    if (work.length === 0) return { matches: [], intentCount: intents.length, checkedAt: checkedAt.toISOString() };

    // Screen five at a time. A failed model call is recorded and is not a match.
    const verdicts: Array<'match' | 'no' | 'failed' | undefined> = new Array(work.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (let index = next++; index < work.length && !budget.aborted; index = next++) {
        const { intent, counterpart } = work[index]!;
        let failed = false;
        const recorded: Decide = (args) => decide(args).catch((error: unknown) => {
          failed = true;
          throw error;
        });
        const verdict = await screens(
          { user, intent, principalConversation: [], decide: recorded, signal: budget },
          { statement: counterpart.statement, bio: counterpart.bio, location: counterpart.location, name: counterpart.name, joined: counterpart.joined },
        );
        if (budget.aborted) return; // finished after the budget: not counted
        verdicts[index] = failed ? 'failed' : verdict === 'reach' ? 'match' : 'no';
      }
    };
    const workers = Promise.all(Array.from({ length: Math.min(TRIAL_CONCURRENCY, work.length) }, worker));
    // Screens still running when the budget ends count as not a match.
    await Promise.race([workers, new Promise<void>((resolve) => budget.addEventListener('abort', () => resolve(), { once: true }))]);

    const finished = verdicts.filter((verdict) => verdict === 'match' || verdict === 'no').length;
    const failed = verdicts.filter((verdict) => verdict === 'failed').length;
    if (finished === 0) {
      logger.warn('Trial match had no finished screen', { networkId, screens: work.length, failed });
      throw new StewardError('Trial matches are not available right now', 503);
    }

    const matches: TrialMatch[] = [];
    const matched = new Set<string>();
    work.forEach(({ intent, userId, counterpart }, index) => {
      if (verdicts[index] !== 'match' || matched.has(userId)) return;
      matched.add(userId);
      matches.push({ reason: trialMatchReason(intent.statement, counterpart.statement), intentId: intent.id, counterpartUserId: userId, counterpartIntentId: counterpart.id });
    });

    // Pair matches say they would talk; the fit check says whether they belong here.
    let notFit: string | null = null;
    if (matches.length > 0) {
      const purpose = await this.db.getNetworkPurpose(networkId);
      const matchedWork = work.filter((_, index) => verdicts[index] === 'match');
      try {
        notFit = await networkFit(decide, {
          network: { title: purpose?.title ?? '', purpose: purpose?.prompt ?? null },
          applicant: { bio: applicant.intro, location: applicant.location, intents: intents.map((intent) => intent.statement) },
          matched: matchedWork.slice(0, 5).map(({ counterpart }) => ({ bio: counterpart.bio ?? null, location: counterpart.location ?? null, intent: counterpart.statement })),
        }, AbortSignal.timeout(TRIAL_FIT_MS));
      } catch (error: unknown) {
        // No fit answer is no admit; the steward waitlists and rechecks later.
        logger.warn('Network fit check failed', { networkId, error: error instanceof Error ? error.message : String(error) });
        throw new StewardError('Trial matches are not available right now', 503);
      }
    }

    logger.info('Trial match', { networkId, intentCount: intents.length, screens: work.length, finished, failed, matches: matches.length, notFit, incremental: since !== undefined });
    if (notFit) return { matches: [], intentCount: intents.length, notFit, checkedAt: checkedAt.toISOString() };
    return { matches, intentCount: intents.length, checkedAt: checkedAt.toISOString() };
  }

  /**
   * Decide a join request. `admit` goes through the owner's approve path and
   * emails a person let in from the waitlist; `waitlist` and `block` record
   * the status with who decided and why. An admit keeps the request row as
   * an `admitted` record of who decided and why, which is what makes it
   * undoable. Only someone with a join request here can be decided: a
   * blocked request is admitted only after an undo.
   * @param actor - From {@link authorize}.
   * @param userId - The applicant.
   * @param decision - What to do.
   * @param reason - Why, for the owners.
   * @returns The applicant's status afterwards: `member`, `waitlisted` or `blocked`.
   * @throws StewardError 404 without a join request, 409 when the request is not in a state the decision applies to, 409 "Nothing to decide." for a deleted account.
   */
  async decide(actor: StewardActor, userId: string, decision: StewardDecision, reason: string): Promise<{ status: 'member' | 'waitlisted' | 'blocked' }> {
    const networkId = actor.network.id;
    // A deleted account is never let in, waitlisted or blocked.
    if ((await userDatabaseAdapter.findById(userId))?.deletedAt) throw new StewardError('Nothing to decide.', 409);
    const request = await this.db.getJoinRequest(networkId, userId);
    const prior = request?.status;
    // An `admitted` record outside a membership is stale: no request.
    if (!prior || (prior === 'admitted' && !await this.db.getMemberPermissions(networkId, userId))) {
      throw new StewardError('This person has not asked to join this network', 404);
    }
    if (prior !== 'pending' && prior !== 'waitlisted') {
      const why = prior === 'blocked' ? 'This request is blocked; undo it before deciding again'
        : prior === 'admitted' ? 'This person is already a member'
          : 'This request was already declined';
      throw new StewardError(why, 409);
    }

    if (decision === 'admit') {
      try {
        // The owner's approve path. It clears the request row; the admit is
        // written back as the record beside the new membership.
        await chatDatabaseAdapter.reviewNetworkJoinRequest(networkId, userId, actor.actingUserId, 'approve');
      } catch (error: unknown) {
        asStewardError(error);
      }
      await this.db.upsertJoinRequest(networkId, userId, { status: 'admitted', decidedBy: actor.decidedBy, reason },
        request ? { source: request.source, createdAt: request.createdAt } : undefined);
      void this.emailAdmitted(actor.network, userId, prior);
      logger.info('Join request admitted', { networkId, userId, decidedBy: actor.decidedBy, prior });
      return { status: 'member' };
    }

    const status = decision === 'waitlist' ? 'waitlisted' : 'blocked';
    const updated = await this.db.decideJoinRequest(networkId, userId, ['pending', 'waitlisted'], {
      status,
      decidedBy: actor.decidedBy,
      reason,
    });
    if (!updated) throw new StewardError('This request changed meanwhile; read it again', 409);
    logger.info('Join request decided', { networkId, userId, status, decidedBy: actor.decidedBy });
    return { status };
  }

  /**
   * Take back the steward's admit, or a block. A member whose `admitted`
   * record says the steward let them in is removed and put on the waitlist;
   * a blocked request goes back to the waitlist. Either way the steward hears
   * `network.intent_added` for the applicant, so it checks them again.
   * Nothing else can be undone: not an owner's admit, not any other member.
   * @param actor - From {@link authorize}.
   * @param userId - The person.
   * @throws StewardError 409 "Nothing to undo." otherwise.
   */
  async undo(actor: StewardActor, userId: string): Promise<{ status: 'waitlisted' }> {
    const networkId = actor.network.id;
    const decision = { status: 'waitlisted' as const, decidedBy: actor.decidedBy, reason: null };
    const [permissions, request] = await Promise.all([
      this.db.getMemberPermissions(networkId, userId),
      this.db.getJoinRequest(networkId, userId),
    ]);

    const stewardAdmit = permissions !== null && request?.status === 'admitted' && request.decidedBy === 'steward'
      && !permissions.includes('owner') && !permissions.includes('admin');
    if (stewardAdmit) {
      try {
        // Removal also clears the `admitted` record.
        await chatDatabaseAdapter.removeMemberForOwner(networkId, userId, actor.actingUserId);
      } catch (error: unknown) {
        asStewardError(error);
      }
      await this.db.upsertJoinRequest(networkId, userId, decision);
    } else if (permissions === null && request?.status === 'blocked') {
      const updated = await this.db.decideJoinRequest(networkId, userId, ['blocked'], decision);
      if (!updated) throw new StewardError('Nothing to undo.', 409);
    } else {
      throw new StewardError('Nothing to undo.', 409);
    }

    logger.info('Steward decision undone', { networkId, userId, decidedBy: actor.decidedBy });
    void publishStewardEvent(networkId, 'network.intent_added', { applicantId: userId });
    return { status: 'waitlisted' };
  }

  /**
   * Remove a member, as the owner. With `block`, a blocked join request is
   * recorded so they cannot come back in. Owners are never removed here; the
   * steward's key and an admin's session remove plain members only, never
   * an admin.
   * @param actor - From {@link authorize}.
   * @param memberId - The member.
   * @param options - Whether to block, and why.
   * @throws StewardError 404 when they are not a member, 403 for an owner, or an admin removed by anyone but an owner.
   */
  async removeMember(actor: StewardActor, memberId: string, options: { block: boolean; reason: string }): Promise<void> {
    const networkId = actor.network.id;
    const permissions = await this.db.getMemberPermissions(networkId, memberId);
    if (!permissions) throw new StewardError('Member not found', 404);
    if (permissions.includes('owner')) throw new StewardError('An owner cannot be removed', 403);
    if (permissions.includes('admin') && actor.callerRole !== 'owner') {
      throw new StewardError('Only an owner can remove an admin', 403);
    }
    try {
      await chatDatabaseAdapter.removeMemberForOwner(networkId, memberId, actor.actingUserId);
    } catch (error: unknown) {
      asStewardError(error);
    }
    if (options.block) {
      await this.db.upsertJoinRequest(networkId, memberId, { status: 'blocked', decidedBy: actor.decidedBy, reason: options.reason });
    }
    // A removed admin no longer sits in the steward chat.
    if (permissions.includes('admin')) await this.onOwnerLost(networkId, memberId);
    logger.info('Member removed by steward route', { networkId, memberId, block: options.block, decidedBy: actor.decidedBy });
  }

  /**
   * Read the steward chat. A decision line carries `about: { userId, name,
   * decision, reason, matches: { wants, with, theirs }[] }` while its
   * person's account exists; a match shows while both people and both
   * intents do.
   * @param actor - From {@link authorize}.
   * @param after - Only messages after this one, oldest first.
   * @throws StewardError 409 when the network has no steward chat.
   */
  async getChat(actor: StewardActor, after?: string) {
    const conversationId = this.chatId(actor);
    const messages = await this.conversations.getMessages(conversationId, after ? { after, limit: 100 } : { limit: CHAT_PAGE });
    // A decision line names its person, and who they matched, when read, not
    // when written: a deleted account or intent drops out of the chat with it.
    type Meta = { kind?: unknown; userId?: unknown; decision?: unknown; reason?: unknown; matches?: unknown };
    const decisionOf = (message: (typeof messages)[number]) => {
      const meta = message.metadata as Meta | null;
      if (meta?.kind !== 'decision' || typeof meta.userId !== 'string') return null;
      const matches = Array.isArray(meta.matches)
        ? (meta.matches as Array<Record<string, unknown>>).filter((m) =>
          typeof m?.intentId === 'string' && typeof m.counterpartUserId === 'string' && typeof m.counterpartIntentId === 'string') as Array<{ intentId: string; counterpartUserId: string; counterpartIntentId: string }>
        : [];
      return {
        userId: meta.userId,
        decision: typeof meta.decision === 'string' ? meta.decision : null,
        reason: typeof meta.reason === 'string' ? meta.reason : null,
        matches,
      };
    };
    const decisions = messages.map(decisionOf);
    const userIds = new Set<string>();
    const intentIds = new Set<string>();
    for (const d of decisions) {
      if (!d) continue;
      userIds.add(d.userId);
      for (const m of d.matches) {
        userIds.add(m.counterpartUserId);
        intentIds.add(m.intentId);
        intentIds.add(m.counterpartIntentId);
      }
    }
    const [names, statements] = await Promise.all([this.db.namesOf([...userIds]), this.db.statementsOf([...intentIds])]);
    return messages.map((message, index) => {
      const d = decisions[index];
      const name = d ? names.get(d.userId) : undefined;
      if (!d || !name) return message;
      const matches = d.matches.flatMap((m) => {
        const withName = names.get(m.counterpartUserId);
        const wants = statements.get(m.intentId);
        const theirs = statements.get(m.counterpartIntentId);
        return withName && wants && theirs ? [{ wants, with: { userId: m.counterpartUserId, name: withName }, theirs }] : [];
      });
      return { ...message, about: { userId: d.userId, name, decision: d.decision, reason: d.reason, matches } };
    });
  }

  /**
   * Post into the steward chat: the steward's key posts as the steward agent,
   * a session as its user, which the steward then hears as `network.steward_message`.
   * @param actor - From {@link authorize}.
   * @param text - The message.
   * @param metadata - Optional metadata kept with the message.
   * @returns The new message's id.
   * @throws StewardError 409 when the network has no steward chat. An owner or admin missing from the chat is seated first.
   */
  async postChat(actor: StewardActor, text: string, metadata?: Record<string, unknown>): Promise<{ messageId: string }> {
    const conversationId = this.chatId(actor);
    const parts = [{ kind: 'text', text }];
    if (actor.decidedBy === 'steward') {
      const agentId = actor.network.permissions.steward!.agentId;
      if (!await this.conversations.isParticipant(conversationId, agentId)) {
        throw new StewardError('The steward is not in its chat', 409);
      }
      const message = await this.conversations.createMessage({ conversationId, senderId: agentId, role: 'agent', parts, metadata });
      return { messageId: message.id };
    }
    // Owners and admins belong in the steward chat; seat one who is missing
    // (an admin from before admins were seated at enable).
    await this.db.addParticipants(conversationId, [{ participantId: actor.callerUserId, participantType: 'user' }]);
    const message = await this.conversations.createMessage({ conversationId, senderId: actor.callerUserId, role: 'user', parts, metadata });
    // As the conversation routes do for any user message: the other owners get
    // their message emails, and the steward hears it on its owner's stream.
    background('message-email', () => queueMessageEmails(conversationId, actor.callerUserId));
    void publishStewardMessage(conversationId, message.id);
    return { messageId: message.id };
  }

  /** The steward chat's conversation id. */
  private chatId(actor: StewardActor): string {
    const conversationId = actor.network.permissions.steward?.conversationId;
    if (!conversationId) throw new StewardError('This network has no steward chat', 409);
    return conversationId;
  }

  /**
   * Tell someone let in that they are in. Someone let in from the waitlist
   * gets the steward's admitted email; a pending invite request gets what an
   * owner's approval sends (only for a network that takes requests; a link
   * joiner is told on the invite page). Never throws.
   */
  private async emailAdmitted(network: StewardNetworkRow, userId: string, prior: 'pending' | 'waitlisted'): Promise<void> {
    try {
      // Someone who asked to join a public network waited on the steward too.
      if (prior === 'pending' && network.permissions.joinPolicy !== 'anyone' && !takesInviteRequests(network.id, network.permissions)) return;
      const user = await userDatabaseAdapter.findById(userId);
      if (!user?.email || user.deletedAt) return;
      const base = (process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '');
      const rendered = prior === 'waitlisted'
        ? networkStewardAdmittedTemplate({
          networkTitle: network.title,
          networkUrl: `${base}/networks/${encodeURIComponent(network.id)}`,
        })
        : inviteRequestApprovedTemplate({ networkName: network.title, homeUrl: base });
      await executeSendEmail({ to: user.email, subject: rendered.subject, html: rendered.html, text: rendered.text });
    } catch (error: unknown) {
      logger.error('Failed to email admitted applicant', { networkId: network.id, userId, error: String(error) });
    }
  }
}

export const stewardService = new StewardService();
