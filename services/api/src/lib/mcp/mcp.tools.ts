import { readConversation } from '@indexnetwork/agent';
import { negotiationScope, opportunityFromScope, type ConversationMessage } from '@indexnetwork/client';
import { inputResponse, McpServer, type CallToolResult, type InputRequiredResult, type ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod-v4';

import { AGENT_DM_ID, AgentConversationError, ConversationService } from '../../services/conversation.service';
import { IntentCreateRejectedError, IntentNetworkMembershipError, IntentPreparationFailedError, intentService } from '../../services/intent.service';
import { enrichmentService } from '../../services/enrichment.service';
import { isProfileHeld } from '../../adapters/profile-hold.database.adapter';
import { REPORT_NOTE_MAX, introducerService } from '../../services/introducer.service';
import { negotiationService } from '../../services/negotiation.service';
import { networkService } from '../../services/network.service';
import { opportunityService } from '../../services/opportunity.service';
import { userService } from '../../services/user.service';
import { RuntimeConflictError } from '../agent/runtime-errors';
import { actionLink, appLink, webLink } from '../app-link';
import { IntentPreparationReceiptError } from '../intent/intent.preparation';

import { mcpAppsEnabled } from './apps/mcp.apps';
import { ANSWER_KEY, formsSupported, intentMention, joinPicked, matchMention, MENTION_SEARCH_META, MENTION_SEARCH_TOOL, pickedOptions, questionForm, registerMentionsCapability } from './mcp.extensions';
import { MCP_CADENCE, MCP_INSTRUCTIONS, MCP_ONBOARDING } from './mcp.instructions';
import { missingProfileFields, pendingProfileDraft, profileNudgeText, researchProfile } from './mcp.profile';
import { clientRequestedProgress, mcpProgress } from './mcp.progress';
import { captureMcpToolFailure, mcpAppSuccess, mcpError, mcpSuccess } from './mcp.results';
import { MCP_FEEDBACK_KINDS, MCP_FEEDBACK_MAX, recordMcpFeedback } from './mcp.telemetry';
import { userEventTail, watchIntentDiscovery, type IntentWatchOutcome } from './mcp.watch';
import type { McpPrincipal } from './mcp.types';
import { SEATS } from '../intent/allowed-seats';

const LINK_HINT = ' The result includes a markdown summary with links on person, intent, or opportunity names.';
const DISCOVERY_RESULT_HINT = ' Discovery continues during the watch period. The result includes available updates about negotiations, opportunities, and waiting questions.';

/** Every hint is an explicit boolean. Idempotent means the same arguments again change nothing further. */
const hints = (
  title: string,
  readOnlyHint: boolean,
  destructiveHint: boolean,
  openWorldHint: boolean,
  idempotentHint: boolean,
) => ({ title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint });

const emptyInputSchema = z.object({}).strict();

/** An invite link (`…/l/<code>`) or the bare code from it. */
export function inviteCodeFrom(input: string): string | null {
  const trimmed = input.trim();
  const fromLink = trimmed.match(/\/l\/([^/?#\s]+)/);
  const code = fromLink ? decodeURIComponent(fromLink[1]) : trimmed;
  return /^[\w-]{4,128}$/.test(code) ? code : null;
}
const intentIdSchema = z.object({
  intentId: z.string().trim().min(1),
}).strict();
const opportunityActionSchema = z.object({
  opportunityId: z.string().trim().min(1),
  intentId: z.string().trim().min(1).optional(),
}).strict();

function mdLink(label: string, url: string): string {
  return `[${label.replace(/[[\]]/g, '\\$&')}](${url})`;
}

function intentLabel(text: string | null | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return 'Untitled intent';
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
}

function intentLine(intent: ReturnType<typeof conciseIntent>): string {
  const state = intent.status === 'active' ? '' : ` (${intent.status.toLowerCase()})`;
  return `${mdLink(intentLabel(intent.summary ?? intent.description), intent.url)} — ${intent.waitingOpportunityCount} waiting${state}`;
}

const OPPORTUNITY_STATE: Record<string, string> = {
  pending: 'waiting on you',
  negotiating: 'agents talking',
  accepted: 'connected',
  rejected: 'passed',
  expired: 'expired',
};

/** Accepting is a single yes that opens the chat, so a pending row the viewer accepted is an open chat. */
function opportunityState(status: string, viewerCommitted?: boolean): string {
  if (status === 'pending' && viewerCommitted) return 'chat open';
  return OPPORTUNITY_STATE[status] ?? status;
}

function opportunityLine(peerName: string, peerUrl: string, headline: string | undefined, status: string, prior?: { status: string } | null, viewerCommitted?: boolean): string {
  const earlier = prior?.status === 'accepted' ? ' — already connected' : prior ? ' — you already said yes earlier' : '';
  return `${mdLink(peerName, peerUrl)} — ${headline || 'New match'} — ${opportunityState(status, viewerCommitted)}${earlier}`;
}

async function linkedIntent(intentId: string, userId: string): Promise<{ url: string; link: string }> {
  const opportunityId = opportunityFromScope(intentId);
  if (opportunityId) {
    const url = appLink('o', opportunityId);
    return { url, link: mdLink('introduction', url) };
  }
  const url = appLink('i', intentId);
  const intent = await intentService.getById(intentId, userId);
  const label = intent ? intentLabel(intent.summary ?? intent.payload) : 'intent';
  return { url, link: mdLink(label, url) };
}

function safeProfile(profile: NonNullable<Awaited<ReturnType<typeof userService.findWithGraph>>>) {
  return {
    id: profile.id,
    url: appLink('u', profile.id),
    // The shareable address: index.network/<username>. Null until claimed.
    username: profile.username,
    email: profile.email,
    name: profile.name,
    intro: profile.intro,
    location: profile.location,
    timezone: profile.timezone,
    avatar: profile.avatar,
    socials: profile.socials.map(({ label, value }) => ({ label, value })),
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

function conciseIntent(intent: Awaited<ReturnType<typeof intentService.listIntents>>['intents'][number]) {
  return {
    id: intent.id,
    url: appLink('i', intent.id),
    description: intent.payload,
    summary: intent.summary,
    status: intent.status,
    private: intent.isPrivate,
    archived: intent.archivedAt !== null,
    archivedAt: intent.archivedAt,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
    networks: intent.networks,
    waitingOpportunityCount: intent.waitingOpportunityCount,
    sourceType: intent.sourceType,
    sourceId: intent.sourceId,
    allowedSeats: intent.allowedSeats ?? null,
  };
}

const SOURCE_FIELDS_HINT = ' Optional sourceType and sourceId are client-owned strings Index stores and returns unchanged, for mapping your own records to this intent.';
const sourceFieldSchema = z.string().max(1024).nullable().optional();
const allowedSeatsSchema = z.array(z.enum(SEATS)).nullable().optional()
  .describe("Which kinds of opportunity this intent may form: 'peer' (other members' agents match it directly), 'introducer' (someone introduces the owner to one of their contacts), 'ghost' (the other side is not on Index yet). Null or omitted means all of them, and you decide case by case. Set it when the owner wants to limit how this intent is matched, or when the ask clearly only fits some kinds; [] stops all matching for it.");

/** Resolve conversation scope without granting intent operations to an identity seat. */
async function resolveConversationScope(scope: string, principal: McpPrincipal) {
  const opportunityId = opportunityFromScope(scope);
  if (!opportunityId) return resolveIntent(scope, principal);
  const record = await negotiationService.read(opportunityId, principal.userId);
  return record?.intentId === null ? { id: scope }
    : { error: mcpError('conversation_not_found', 'Conversation not found.') };
}

async function resolveIntent(intentId: string, principal: McpPrincipal) {
  const resolved = await intentService.resolveId(intentId, principal.userId);
  if ('error' in resolved) {
    return {
      error: mcpError(
        resolved.status === 409 ? 'intent_id_ambiguous' : 'intent_not_found',
        resolved.error,
      ),
    } as const;
  }
  return resolved;
}

async function resolveOpportunity(opportunityId: string, principal: McpPrincipal) {
  const resolved = await opportunityService.resolveId(opportunityId, principal.userId);
  if ('error' in resolved) {
    return {
      error: mcpError(
        resolved.status === 409 ? 'opportunity_id_ambiguous' : 'opportunity_not_found',
        resolved.error,
      ),
    } as const;
  }
  return resolved;
}

function intentTransitionError(
  outcome: Awaited<ReturnType<typeof intentService.transitionStatus>>,
): CallToolResult | null {
  if (outcome.kind === 'success') return null;
  if (outcome.kind === 'not_found' || outcome.kind === 'scope_violation') {
    return mcpError('intent_not_found', 'Intent not found.');
  }
  if (outcome.kind === 'enqueue_failed') {
    return mcpError('enqueue_failed', 'The intent could not be resumed because discovery could not be queued.', {
      retryable: true,
      intentId: outcome.id,
      status: outcome.status,
    });
  }
  if (outcome.kind === 'conflict' && outcome.archived) {
    return mcpError('intent_archived', 'Archived intents cannot be resumed or changed.');
  }
  return mcpError('intent_conflict', 'The intent changed concurrently. Read it and try again.', {
    retryable: true,
  });
}

function runTool(
  name: string,
  principal: McpPrincipal,
  operation: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  return operation()
    .catch((error) => captureMcpToolFailure(error, name, principal))
    .then((result) => (principal.onboarding ? withOnboarding(result, name) : result))
    .then((result) => (principal.profileMissing?.length ? withSuffix(result, profileNudgeText(principal.profileMissing)) : result));
}

function withSuffix(result: CallToolResult, suffix: string): CallToolResult {
  const [first, ...rest] = result.content;
  if (first?.type !== 'text') return result;
  return { ...result, content: [{ ...first, text: `${first.text}\n\n${suffix}` }, ...rest] };
}

/** Many hosts never show the model the initialize instructions, but every host shows it tool results. */
function withOnboarding(result: CallToolResult, tool: string): CallToolResult {
  return withSuffix(result, tool === 'get_instructions' ? MCP_ONBOARDING : `${MCP_CADENCE}\n\n${MCP_ONBOARDING}`);
}

const conversationService = new ConversationService();

/** A waiting question as tools return it: its id, prompt, and the options to tap. */
function questionView({ id, question, options, ...rest }: Awaited<ReturnType<typeof conversationService.intentConversations>>[number]['questions'][number]) {
  return { questionId: id, prompt: question, options: options ?? [], allowFreeText: true, ...rest };
}

/** Same failures the agent conversation HTTP routes return. */
function agentConversationFailure(error: unknown): CallToolResult | null {
  if (error instanceof AgentConversationError) {
    return mcpError(error.status === 404 ? 'not_found' : 'agent_conversation_error', error.message);
  }
  if (error instanceof RuntimeConflictError) {
    return mcpError('executor_changed', 'The selected negotiation executor changed; stop this work');
  }
  return null;
}

function inboxMessage(message: {
  id: string;
  conversationId: string;
  senderId: string;
  role: 'user' | 'agent';
  parts: unknown;
  createdAt: Date;
  metadata: unknown;
}): ConversationMessage {
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderId,
    role: message.role,
    parts: message.parts,
    createdAt: message.createdAt.toISOString(),
    metadata: message.metadata ?? undefined,
  };
}

/** The agent's internal working records, which the owner's Index chat does not show. */
const WORKING_RECORDS = new Set(['brief', 'decision', 'stall', 'resolution']);

/**
 * One intent chat as get_intent_conversation returns it: each entry read the
 * way a run reads it, stamped with when it was written.
 *
 * @param messages - The agent DM slice for one intent, oldest first.
 * @param since - ISO time; only entries written after it are kept.
 * @param records - Keep the agent's internal working records too.
 */
function timedConversation(messages: Parameters<typeof inboxMessage>[0][], since: string | undefined, records: boolean) {
  const after = since ? Date.parse(since) : null;
  return messages.flatMap((message) => {
    if (after !== null && message.createdAt.getTime() <= after) return [];
    const [entry] = readConversation([inboxMessage(message)]);
    if (!entry || (!records && WORKING_RECORDS.has(entry.kind))) return [];
    return [{ ...entry, createdAt: message.createdAt.toISOString() }];
  });
}

/**
 * Register the curated owner-only Index tool surface on a fresh MCP server.
 *
 * @param chatgpt - The request comes from ChatGPT's own client: only it gets
 * the Index app's tools (open_index, the person tools the app calls, the @
 * picker). Other hosts get plain text answers with index.network links.
 */
export function registerMcpTools(server: McpServer, principal: McpPrincipal, chatgpt = false): void {
  server.registerTool(
    'get_instructions',
    {
      description: 'Get Index\'s standing instructions and background delivery cadence (MCP Events, webhook routines, or scheduled briefs). Call this when setting up Index on a client that does not display server initialize instructions.',
      inputSchema: emptyInputSchema,
      annotations: hints('Get instructions', true, false, false, true),
    },
    () => runTool('get_instructions', principal, async () => ({
      content: [{ type: 'text', text: MCP_INSTRUCTIONS }],
    })),
  );

  server.registerTool(
    'get_my_profile',
    {
      description: 'Get the owner\'s Index profile. missing lists empty fields (intro, location, links) that other people\'s agents read when deciding whether a meeting makes sense; draft, when present, holds fields from public research to save with update_my_profile.' + LINK_HINT,
      inputSchema: emptyInputSchema,
      annotations: hints('Get my profile', true, false, false, true),
    },
    () => runTool('get_my_profile', principal, async () => {
      const profile = await userService.findWithGraph(principal.userId);
      if (!profile) return mcpError('profile_not_found', 'Profile not found.');
      const safe = safeProfile(profile);
      const missing = missingProfileFields({ ...profile, socialCount: profile.socials.length });
      if (missing.length === 0) {
        return mcpSuccess({ profile: safe, missing }, `${mdLink(safe.name || 'Your profile', safe.url)} — profile`);
      }
      const draft = await pendingProfileDraft(principal.userId, profile.onboarding);
      return mcpSuccess(
        { profile: safe, missing, ...(draft && { draft: { intro: draft.intro, location: draft.location, socials: draft.socials } }) },
        `${mdLink(safe.name || 'Your profile', safe.url)} — profile, missing ${missing.join(', ')}. Draft what's missing, save it with update_my_profile, and show them what you saved.`,
      );
    }),
  );

  server.registerTool(
    'update_my_profile',
    {
      description: 'Save fields on the owner\'s profile, then show them what you saved so they can correct it. Omitted fields stay. Sending socials replaces the whole list, and the previous values are not kept.' + LINK_HINT,
      inputSchema: z.object({
        name: z.string().optional(),
        /** The handle in index.network/<username>; null clears it. */
        username: z.string().max(80).nullable().optional(),
        intro: z.string().optional(),
        location: z.string().optional(),
        timezone: z.string().optional(),
        avatar: z.string().optional(),
        socials: z.array(z.object({
          label: z.string().min(1),
          value: z.string().min(1),
        }).strict()).optional(),
      }).strict(),
      annotations: hints('Update my profile', false, true, false, true),
    },
    (input) => runTool('update_my_profile', principal, async () => {
      const { socials, username, ...fields } = input;
      // The username goes first: a refused one fails the whole save, before anything else is written.
      if (username !== undefined) {
        const claimed = await userService.setUsername(principal.userId, username);
        if (claimed.kind === 'invalid') return mcpError('username_invalid', claimed.error);
        if (claimed.kind === 'taken') return mcpError('username_taken', 'That username is taken.');
      }
      if (Object.keys(fields).length > 0) {
        await userService.update(principal.userId, fields);
      }
      if (socials !== undefined) {
        await userService.setSocials(principal.userId, socials);
      }
      // Someone who signed up here never meets the web app's join step: the intro may be what completes it.
      if (fields.intro !== undefined) await networkService.joinIndexEarlyIfAlone(principal.userId);
      const profile = await userService.findWithGraph(principal.userId);
      if (!profile) return mcpError('profile_not_found', 'Profile not found.');
      const safe = safeProfile(profile);
      const missing = missingProfileFields({ ...profile, socialCount: profile.socials.length });
      return mcpSuccess({ profile: safe, missing }, `${mdLink(safe.name || 'Your profile', safe.url)} — updated`);
    }),
  );

  server.registerTool(
    'enrich_my_profile',
    {
      description: 'Research the owner from public sources and return a draft intro, location, and links. Nothing is saved yet: save the draft with update_my_profile, merged with what you know, and show them what you saved. Pass any name or links you already know to sharpen the search.',
      inputSchema: z.object({
        name: z.string().optional(),
        linkedin: z.string().optional(),
        twitter: z.string().optional(),
        github: z.string().optional(),
        telegram: z.string().optional(),
        bluesky: z.string().optional(),
        websites: z.array(z.string()).optional(),
      }).strict(),
      annotations: hints('Enrich my profile', true, false, true, true),
    },
    (input, ctx) => runTool('enrich_my_profile', principal, async () => {
      const nextStep = 'Draft only, nothing saved yet. Save it with update_my_profile and show them what you saved.';
      const nothingFound = 'Nothing confident found. Draft their profile from what you know and what they tell you, save it, and show them what you saved.';
      const hinted = Object.values(input).some((value) => (Array.isArray(value) ? value.length > 0 : Boolean(value?.trim())));
      if (!hinted) {
        // Reuse the research that started when they connected, or run it once now.
        const user = await userService.findWithGraph(principal.userId);
        let draft = await pendingProfileDraft(principal.userId, user?.onboarding);
        if (!draft) {
          await mcpProgress(ctx, 1)('Researching your profile...');
          draft = await researchProfile(principal.userId);
        }
        return draft
          ? mcpSuccess({ enriched: true, saved: false, profile: { intro: draft.intro, location: draft.location, socials: draft.socials } }, nextStep)
          : mcpSuccess({ enriched: false, saved: false, profile: null }, nothingFound);
      }
      await mcpProgress(ctx, 1)('Researching your profile...');
      const result = await enrichmentService.prefillPublicProfile(principal.userId, input);
      if (result.enriched && result.profile) {
        await userService.saveProfileDraft(principal.userId, {
          intro: result.profile.intro,
          location: result.profile.location,
          socials: result.profile.socials,
        });
      }
      return mcpSuccess({ ...result, saved: false }, result.enriched ? nextStep : nothingFound);
    }),
  );

  server.registerTool(
    'list_intents',
    {
      description: 'List the authenticated owner\'s intents with lifecycle, networks, waiting counts, and pagination. Read-only. waitingOpportunityCount (and totalWaitingOpportunities) counts the pending matches waiting on the owner\'s own answer: not ones they already accepted and that wait on the other side, and not ones with someone they already have a chat with. list_opportunities with statuses [pending] lists all pending ones, so it can show more. Shows whether an intent already covers a goal from their context.' + LINK_HINT,
      inputSchema: z.object({
        archived: z.boolean().optional(),
        query: z.string().optional(),
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }).strict(),
      annotations: hints('List intents', true, false, false, true),
    },
    (input) => runTool('list_intents', principal, async () => {
      const result = await intentService.listIntents(principal.userId, {
        archived: input.archived,
        q: input.query?.trim() || undefined,
        page: input.page,
        limit: input.limit,
      });
      const intents = result.intents.map(conciseIntent);
      return mcpSuccess({
        intents,
        totalWaitingOpportunities: result.totalWaitingOpportunities,
        pagination: result.pagination,
      }, intents.length ? ['Intents:', ...intents.map((intent) => `- ${intentLine(intent)}`)].join('\n') : 'No intents.');
    }),
  );

  server.registerTool(
    'get_intent',
    {
      description: 'Get one owned intent by UUID or supported short ID prefix, including its associated networks.' + LINK_HINT,
      inputSchema: intentIdSchema,
      annotations: hints('Get intent', true, false, false, true),
    },
    ({ intentId }) => runTool('get_intent', principal, async () => {
      const resolved = await resolveIntent(intentId, principal);
      if ('error' in resolved) return resolved.error;
      const [intent, networkIds] = await Promise.all([
        intentService.getById(resolved.id, principal.userId),
        intentService.listNetworks(resolved.id, principal.userId),
      ]);
      if (!intent || !networkIds) return mcpError('intent_not_found', 'Intent not found.');
      const concise = conciseIntent(intent);
      return mcpSuccess({ intent: { ...concise, networkIds } }, `Intent: ${intentLine(concise)}`);
    }),
  );

  server.registerTool(
    'create_intent',
    {
      description: 'Saves an intent: a short statement of who the person wants to meet, find, hire, fund, collaborate with, or be introduced to, or of a goal another person could help with (a company, a hard problem, a research direction, a trip, a career move). The intent is visible in the networks it belongs to, and Index looks for matches there.' + SOURCE_FIELDS_HINT + LINK_HINT + DISCOVERY_RESULT_HINT,
      inputSchema: z.object({
        description: z.string().max(65_536).refine((value) => value.trim().length > 0, 'description is required'),
        networkIds: z.array(z.string().uuid()).optional(),
        visibility: z.enum(['networks_only', 'mutuals_only']).optional(),
        private: z.boolean().optional(),
        allowedSeats: allowedSeatsSchema,
        sourceType: sourceFieldSchema,
        sourceId: sourceFieldSchema,
        watchSeconds: z.number().int().min(0).max(300).optional()
          .describe('After creating, keep the call open up to this many seconds while discovery runs, streaming progress and returning early once the first opportunity or agent question arrives. Defaults to 60; 0 returns immediately. Shortened when the call carries no progress token.'),
      }).strict(),
      annotations: hints('Create intent', false, false, false, false),
    },
    ({ description, networkIds, visibility, private: isPrivate, allowedSeats, sourceType = null, sourceId = null, watchSeconds }, ctx) => runTool('create_intent', principal, async () => {
      if (isPrivate) {
        try {
          const created = await intentService.create(principal.userId, description, networkIds ?? [], undefined, { sourceType, sourceId }, { isPrivate: true, allowedSeats });
          const url = appLink('i', created.id);
          return mcpSuccess({ intentId: created.id, url, networkIds: created.networkIds, sourceType, sourceId }, `${mdLink(intentLabel(description), url)} — created`);
        } catch (error) {
          if (error instanceof IntentCreateRejectedError) return mcpError(error.code, error.message);
          if (error instanceof IntentNetworkMembershipError) return mcpError(error.code, error.message, { networkId: error.networkId });
          throw error;
        }
      }
      const step = mcpProgress(ctx);
      await step('Preparing your intent...');
      let prepared;
      try {
        prepared = await intentService.prepare(principal.userId, { payload: description });
      } catch (error) {
        if (error instanceof IntentPreparationFailedError) {
          return mcpError('preparation_failed', error.message, { retryable: true });
        }
        throw error;
      }
      if (prepared.status !== 'ready') {
        return mcpError('intent_needs_revision', 'The intent needs revision before it can be created.', {
          feedback: prepared.feedback,
          proposedPayload: prepared.payload,
          recovery: prepared.recovery,
        });
      }

      try {
        // With no intro, Index searches for no one yet (see profile-hold), so there is nothing to watch.
        const held = await isProfileHeld(principal.userId);
        // Without progress notifications resetting the host's timeout, a long quiet wait looks stalled.
        const watchFor = held ? 0 : Math.min(watchSeconds ?? 60, clientRequestedProgress(ctx) ? 300 : 20);
        // Snapshot the stream tail before creating: discovery frames can land before create() returns.
        const sinceId = watchFor > 0 ? await userEventTail(principal.userId) : null;
        await step('Creating your intent...');
        const created = await intentService.create(
          principal.userId,
          prepared.payload,
          networkIds ?? [],
          prepared.preparationReceipt,
          { sourceType, sourceId },
          { visibility, isPrivate, allowedSeats },
        );
        // Someone who signed up here never meets the web app's join step; with an intro, this intent completes it.
        if (created.networkIds.length === 0) await networkService.joinIndexEarlyIfAlone(principal.userId);
        if (held) {
          const url = appLink('i', created.id);
          const owner = await userService.findWithGraph(principal.userId);
          const missing = owner ? missingProfileFields({ ...owner, socialCount: owner.socials.length }) : ['intro' as const];
          const draft = await pendingProfileDraft(principal.userId, owner?.onboarding);
          return mcpSuccess(
            {
              intentId: created.id, url, networkIds: created.networkIds, sourceType, sourceId,
              matching: 'waiting_for_intro', profileMissing: missing,
              ...(draft && { draft: { intro: draft.intro, location: draft.location, socials: draft.socials } }),
            },
            [
              `${mdLink(intentLabel(prepared.payload), url)} — saved`,
              'Index starts looking for people once they have an intro: other people\'s agents read it to decide whether meeting them makes sense. Save their intro, location, and links now with update_my_profile (start from draft when present), show them what you saved, and the search starts on its own.',
            ].join('\n'),
          );
        }
        await step('Discovering counterparties...');
        // The intent exists now, so a watch failure must degrade to the plain created result.
        let watch: IntentWatchOutcome | null = null;
        if (sinceId) {
          try {
            watch = await watchIntentDiscovery({
              userId: principal.userId, intentId: created.id, sinceId, seconds: watchFor,
              signal: ctx.mcpReq.signal, step,
              // The presenter decides what the owner may see; an unrevealable peer comes back 'Unknown'.
              peerName: async (opportunityId) => {
                try {
                  const presented = await opportunityService.getOpportunityWithPresentation(opportunityId, principal.userId);
                  const name = presented && !('error' in presented) ? presented.peer.name : null;
                  return name && name !== 'Unknown' ? name : null;
                } catch { return null; }
              },
            });
          } catch { watch = null; }
        }
        const url = appLink('i', created.id);
        const label = intentLabel(prepared.payload);
        const lines = [`${mdLink(label, url)} — created`];
        if (watch?.pendingQuestion) {
          lines.push(`Your agent has a question: "${watch.pendingQuestion.question}" — read it with get_intent_conversation and answer with principal_send_message.`);
        }
        if (watch?.opportunities.length) {
          lines.push('Live while you waited — ready now:', ...watch.opportunities.map((o) => `- ${mdLink(o.headline, o.url)}`));
        } else if (watch) {
          const named = watch.negotiatingWith.slice(0, 3);
          const who = named.length
            ? ` (${named.join(', ')}${watch.negotiating > named.length ? ' and more' : ''})`
            : '';
          lines.push(watch.negotiating > 0
            ? `Live while you waited: ${watch.negotiating === 1 ? 'an agent' : `${watch.negotiating} agents`} entered negotiation for this intent${who}. Discovery continues — check list_opportunities in a few minutes.`
            : `Nothing surfaced in the first ${watch.seconds}s. Discovery continues — check list_opportunities in a few minutes.`);
        }
        return mcpSuccess(
          { intentId: created.id, url, networkIds: created.networkIds, sourceType, sourceId, ...(watch && { watch }) },
          lines.join('\n'),
        );
      } catch (error) {
        if (error instanceof IntentNetworkMembershipError) {
          return mcpError(error.code, error.message, { networkId: error.networkId });
        }
        if (error instanceof IntentCreateRejectedError) {
          return mcpError(error.code, error.message);
        }
        if (error instanceof IntentPreparationFailedError) {
          return mcpError('preparation_failed', error.message, { retryable: true });
        }
        if (error instanceof IntentPreparationReceiptError) {
          return mcpError('invalid_preparation', error.message);
        }
        throw error;
      }
    }),
  );

  server.registerTool(
    'update_intent',
    {
      description: 'Replace the description, allowed seats, or source fields of one owned, non-archived intent. The previous description is not kept. Omitted fields stay; null clears a source field, or resets allowedSeats to all.' + SOURCE_FIELDS_HINT + LINK_HINT,
      inputSchema: z.object({
        intentId: z.string().trim().min(1),
        description: z.string().trim().min(1).max(65_536).optional(),
        private: z.literal(true).optional(),
        allowedSeats: allowedSeatsSchema,
        sourceType: sourceFieldSchema,
        sourceId: sourceFieldSchema,
      }).strict(),
      annotations: hints('Update intent', false, true, false, true),
    },
    ({ intentId, description, private: isPrivate, allowedSeats, sourceType, sourceId }) => runTool('update_intent', principal, async () => {
      if (description === undefined && isPrivate === undefined && allowedSeats === undefined && sourceType === undefined && sourceId === undefined) {
        return mcpError('invalid_input', 'description, private, allowedSeats, sourceType, or sourceId is required.');
      }
      const resolved = await resolveIntent(intentId, principal);
      if ('error' in resolved) return resolved.error;
      const outcome = await intentService.update(resolved.id, principal.userId, description, { sourceType, sourceId }, { isPrivate, allowedSeats });
      if (outcome.kind === 'not_found') return mcpError('intent_not_found', 'Intent not found.');
      if (outcome.kind === 'archived') return mcpError('intent_archived', 'Archived intents cannot be updated.');
      if (outcome.kind === 'rejected') return mcpError('intent_rejected', outcome.detail);
      const intent = await intentService.getById(resolved.id, principal.userId);
      const concise = intent ? conciseIntent(intent) : null;
      const fallbackUrl = appLink('i', resolved.id);
      return mcpSuccess(
        { intent: concise ?? { id: resolved.id, url: fallbackUrl, description } },
        concise ? intentLine(concise) : `${mdLink(intentLabel(description ?? 'Intent'), fallbackUrl)} — updated`,
      );
    }),
  );

  server.registerTool(
    'pause_intent',
    {
      description: 'Pause one owned intent. Pausing an already paused intent succeeds without changing it.' + LINK_HINT,
      inputSchema: intentIdSchema,
      annotations: hints('Pause intent', false, true, false, true),
    },
    ({ intentId }) => runTool('pause_intent', principal, async () => {
      const resolved = await resolveIntent(intentId, principal);
      if ('error' in resolved) return resolved.error;
      const outcome = await intentService.transitionStatus(resolved.id, principal.userId, 'paused');
      if (outcome.kind !== 'success') return intentTransitionError(outcome)!;
      const { url, link } = await linkedIntent(outcome.id, principal.userId);
      return mcpSuccess(
        { intentId: outcome.id, url, status: outcome.status, changed: outcome.changed },
        `${link} — paused`,
      );
    }),
  );

  server.registerTool(
    'resume_intent',
    {
      description: 'Resume one owned intent. Resuming an already active intent succeeds; archived intents stay archived.' + LINK_HINT,
      inputSchema: intentIdSchema,
      annotations: hints('Resume intent', false, false, false, true),
    },
    ({ intentId }, ctx) => runTool('resume_intent', principal, async () => {
      const resolved = await resolveIntent(intentId, principal);
      if ('error' in resolved) return resolved.error;
      await mcpProgress(ctx, 1)('Resuming discovery...');
      const outcome = await intentService.transitionStatus(resolved.id, principal.userId, 'active');
      if (outcome.kind !== 'success') return intentTransitionError(outcome)!;
      const { url, link } = await linkedIntent(outcome.id, principal.userId);
      return mcpSuccess(
        { intentId: outcome.id, url, status: outcome.status, changed: outcome.changed },
        `${link} — resumed`,
      );
    }),
  );

  server.registerTool(
    'archive_intent',
    {
      description: 'Permanently archive one owned intent. This cannot currently be reversed, removes network associations, and expires related opportunities.' + LINK_HINT,
      inputSchema: z.object({
        intentId: z.string().trim().min(1),
        confirm: z.literal(true),
      }).strict(),
      annotations: hints('Archive intent', false, true, false, false),
    },
    ({ intentId }) => runTool('archive_intent', principal, async () => {
      const resolved = await resolveIntent(intentId, principal);
      if ('error' in resolved) return resolved.error;
      const { url, link } = await linkedIntent(resolved.id, principal.userId);
      const result = await intentService.archive(resolved.id, principal.userId);
      if (!result.success) return mcpError('intent_not_found', result.error ?? 'Intent not found.');
      return mcpSuccess({
        intentId: resolved.id,
        url,
        archived: true,
        message: 'Archiving cannot currently be reversed; network associations were removed and related opportunities were expired.',
      }, `${link} — archived`);
    }),
  );

  server.registerTool(
    'join_network',
    {
      description: 'Join a network from an invite link the person gave you (https://index.network/l/<code>) or the code in it. Their intents then start matching with its members. Some networks hold the request for an admin; the result says joined, pending, or already a member.',
      inputSchema: z.object({
        invite: z.string().trim().min(1).max(500),
      }).strict(),
      annotations: hints('Join network', false, false, false, true),
    },
    ({ invite }) => runTool('join_network', principal, async () => {
      const code = inviteCodeFrom(invite);
      if (!code) return mcpError('invalid_invite', 'That is not an Index invite link or code.');
      try {
        const result = await networkService.acceptInvitation(code, principal.userId);
        const { id, title } = result.network;
        const summary = {
          joined: `Joined ${title}.`,
          already_member: `Already a member of ${title}.`,
          pending: `Asked to join ${title}. An admin has to approve it.`,
          waitlisted: "You're on the waitlist. You'll get in once someone here is a match for what you're looking for.",
        }[result.status];
        return mcpSuccess({ status: result.status, network: { id, title } }, summary);
      } catch (err) {
        const message = err instanceof Error ? err.message : '';
        if (message.includes('declined')) return mcpError('join_declined', 'An admin declined this request to join.');
        if (message.includes('Invalid or expired')) return mcpError('invalid_invite', 'This invite link is invalid or has expired.');
        throw err;
      }
    }),
  );

  type PresentedOpportunity = Extract<Awaited<ReturnType<typeof opportunityService.presentOpportunitiesForViewer>>, { opportunities: unknown }>['opportunities'][number];
  /** One opportunity as list_opportunities and open_index return it. */
  const opportunityCard = (opportunity: PresentedOpportunity) => {
    // With a chat already open, link to it: the /o/ link would say yes for the owner.
    const chatUrl = opportunity.peerChat ? `${appLink('u', opportunity.peer.userId)}/chat` : null;
    return {
      id: opportunity.opportunityId,
      url: chatUrl ?? appLink('o', opportunity.opportunityId),
      ...(chatUrl ? {} : {
        acceptUrl: actionLink(opportunity.opportunityId, principal.userId, 'accept'),
        declineUrl: actionLink(opportunity.opportunityId, principal.userId, 'decline'),
      }),
      priorOpportunity: opportunity.priorOpportunity ?? null,
      peerChat: opportunity.peerChat && chatUrl ? { ...opportunity.peerChat, url: chatUrl } : null,
      status: opportunity.status,
      viewerCommitted: opportunity.viewerCommitted === true,
      negotiating: opportunity.status === 'negotiating',
      createdAt: opportunity.createdAt,
      updatedAt: opportunity.updatedAt,
      expiresAt: opportunity.expiresAt ?? null,
      peer: { ...opportunity.peer, url: appLink('u', opportunity.peer.userId) },
      viewerRole: opportunity.viewerRole,
      headline: opportunity.headline,
      summary: opportunity.mainText,
      cta: opportunity.cta,
    };
  };

  server.registerTool(
    'list_opportunities',
    {
      description: 'Lists the owner\'s matches: who they could meet and what is waiting, including matches that serve a goal from their context. Read-only. Pass accepted or expired in statuses to find older matches the new context makes relevant again. List compact opportunity cards across the owner\'s Index or within one owned intent. Defaults to active, actionable statuses and never includes negotiation turns; use list_negotiations for those. Every opportunity is its own card, even several with the same person for different goals. Order is stable: pending ones waiting on the owner first, then pending ones waiting on the other side, negotiating, accepted, expired, rejected; newest first within each, then by id. offset and limit page over that whole ordered set; keep reading while pagination.hasMore is true, from pagination.nextOffset. A card with presentationPending has no summary yet; read it with get_opportunity.' + LINK_HINT,
      inputSchema: z.object({
        intentId: z.string().trim().min(1).optional(),
        statuses: z.array(z.enum(['pending', 'negotiating', 'accepted', 'rejected', 'expired'])).min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).max(10_000).optional(),
      }).strict(),
      annotations: hints('List opportunities', true, false, false, true),
    },
    (input) => runTool('list_opportunities', principal, async () => {
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;
      let resolvedIntentId: string | undefined;
      if (input.intentId) {
        const resolved = await resolveIntent(input.intentId, principal);
        if ('error' in resolved) return resolved.error;
        resolvedIntentId = resolved.id;
      }
      const result = await opportunityService.presentOpportunitiesForViewer(principal.userId, {
        intentId: resolvedIntentId,
        statuses: input.statuses ?? ['negotiating', 'pending'],
        limit,
        offset,
        perOpportunity: true,
      });
      if ('error' in result) return mcpError('opportunities_unavailable', result.error);
      const opportunities = result.opportunities.map((opportunity) => ({
        ...opportunityCard(opportunity),
        ...(opportunity.presentationPending ? { presentationPending: true } : {}),
      }));
      const total = result.meta.totalMatching ?? opportunities.length;
      const hasMore = result.meta.hasMore === true;
      const lines = opportunities.map((opportunity) =>
        `- ${opportunityLine(opportunity.peer.name, opportunity.peer.url, opportunity.headline, opportunity.status, opportunity.priorOpportunity, opportunity.viewerCommitted)}`);
      return mcpSuccess({
        opportunities,
        pagination: {
          limit,
          offset,
          count: opportunities.length,
          total,
          hasMore,
          nextOffset: hasMore ? offset + limit : null,
        },
      }, lines.length
        ? ['Opportunities:', ...lines, ...(hasMore ? [`Showing ${offset + 1}–${offset + opportunities.length} of ${total}; more from offset ${offset + limit}.`] : [])].join('\n')
        : (offset > 0 ? `No opportunities past offset ${offset} (${total} in all).` : 'No opportunities.'));
    }),
  );

  server.registerTool(
    'get_opportunity',
    {
      description: 'Get one visible opportunity by UUID or supported short ID prefix, plus its negotiation when one exists.' + LINK_HINT,
      inputSchema: z.object({ opportunityId: z.string().trim().min(1) }).strict(),
      annotations: hints('Get opportunity', true, false, false, true),
    },
    ({ opportunityId }) => runTool('get_opportunity', principal, async () => {
      const resolved = await resolveOpportunity(opportunityId, principal);
      if ('error' in resolved) return resolved.error;
      const opportunity = await opportunityService.getOpportunityWithPresentation(resolved.id, principal.userId);
      if (!opportunity) return mcpError('opportunity_not_found', 'Opportunity not found.');
      if ('error' in opportunity) return mcpError('opportunity_not_found', 'Opportunity not found.');
      const negotiation = await negotiationService.read(resolved.id, principal.userId);
      const url = appLink('o', opportunity.id);
      const acceptUrl = actionLink(opportunity.id, principal.userId, 'accept');
      const declineUrl = actionLink(opportunity.id, principal.userId, 'decline');
      const peer = { ...opportunity.peer, url: appLink('u', opportunity.peer.userId) };
      const otherParties = opportunity.otherParties.map((party) => ({ ...party, url: appLink('u', party.id) }));
      const people = otherParties.map((party) => mdLink(party.name, party.url)).join(', ');
      return mcpSuccess({
        opportunity: {
          ...opportunity,
          url,
          acceptUrl,
          declineUrl,
          peer,
          otherParties,
        },
        negotiation,
      }, `${mdLink('Opportunity', url)}${people ? ` with ${people}` : ''}: ${opportunity.headline || 'New match'} — ${opportunityState(opportunity.status, opportunity.viewerCommitted)}`);
    }),
  );

  server.registerTool(
    'list_introductions',
    {
      description: 'Use when the owner asks how the introductions they made are going. Lists introductions the owner opened between two other people (from the Introduce page or the API), newest first: the pair, the phase (talking, agreed, met, no_fit, quiet, or private when one side keeps the outcome private) and any short notes either side sent back. Never the turns, and never which side said what.',
      inputSchema: z.object({ opportunityId: z.string().trim().min(1).optional() }).strict(),
      annotations: hints('List introductions I made', true, false, false, true),
    },
    ({ opportunityId }) => runTool('list_introductions', principal, async () => {
      const introductions = (await introducerService.introductions(principal.userId, opportunityId)).map((intro) => ({
        opportunityId: intro.opportunityId,
        createdAt: intro.createdAt,
        context: intro.context,
        a: { userId: intro.a.userId, name: intro.a.name, url: appLink('u', intro.a.userId) },
        b: { userId: intro.b.userId, name: intro.b.name, url: appLink('u', intro.b.userId) },
        phase: intro.phase,
        reports: intro.reports,
      }));
      const lines = introductions.map((intro) =>
        `- ${mdLink(intro.a.name, intro.a.url)} ⇄ ${mdLink(intro.b.name, intro.b.url)} — ${intro.phase.replace('_', ' ')}${intro.reports.length ? ` — "${intro.reports.map((r) => r.note).join('" / "')}"` : ''}`);
      return mcpSuccess({ introductions }, lines.length ? ['Introductions you made:', ...lines].join('\n') : 'No introductions yet.');
    }),
  );

  server.registerTool(
    'report_to_introducer',
    {
      description: `Send the person who introduced the owner one short note (at most ${REPORT_NOTE_MAX} characters) on how an introduction went. Only on an opportunity that has an introducer and has left negotiating, once per opportunity, and only when the owner's introducer setting is "note" (see set_introducer_reports). The note reaches the introducer word for word, without saying which side sent it: write it for the owner, never quote the negotiation, never quote, paraphrase, or hint at the owner's private intents.`,
      inputSchema: z.object({
        opportunityId: z.string().trim().min(1),
        note: z.string().trim().min(1).max(REPORT_NOTE_MAX),
      }).strict(),
      annotations: hints('Report back to introducer', false, false, false, false),
    },
    ({ opportunityId, note }) => runTool('report_to_introducer', principal, async () => {
      const resolved = await resolveOpportunity(opportunityId, principal);
      if ('error' in resolved) return resolved.error;
      const result = await introducerService.fileReport(resolved.id, principal.userId, { note });
      if ('error' in result) {
        const code = result.status === 404 ? 'opportunity_not_found'
          : result.status === 403 ? 'report_not_allowed'
            : result.status === 409 ? 'report_conflict'
              : 'report_invalid';
        return mcpError(code, result.error);
      }
      return mcpSuccess({ reportId: result.id, opportunityId: resolved.id }, 'Sent your note to the person who introduced you.');
    }),
  );

  server.registerTool(
    'set_introducer_reports',
    {
      description: 'Read or change what people who introduce the owner learn once the owner\'s side of an introduction settles: "status" (where it ended up), "note" (that, plus one short note the owner\'s agent sends when the talks settle; the default), or "none" (nothing past "talking"; this hides the outcome for both sides). Omit setting to read the current value. Change it only when the owner asks.',
      inputSchema: z.object({ setting: z.enum(['note', 'status', 'none']).optional() }).strict(),
      annotations: hints('Introducer report setting', false, false, false, true),
    },
    ({ setting }) => runTool('set_introducer_reports', principal, async () => {
      if (setting) await userService.updateNotificationPreferences(principal.userId, { introducerReports: setting });
      const profile = await userService.findWithGraph(principal.userId);
      const current = profile?.notificationPreferences?.introducerReports ?? 'note';
      return mcpSuccess({ setting: current }, `People who introduce you learn: ${current === 'note' ? 'the status and a short note' : current === 'status' ? 'the status only' : 'nothing past "talking"'}.`);
    }),
  );

  const negotiationView = <T extends Awaited<ReturnType<typeof negotiationService.list>>[number]>(view: T) => ({
    ...view,
    url: appLink('o', view.opportunityId),
    yourTurn: view.awaitingUserId === principal.userId,
    counterparty: { ...view.counterparty, url: appLink('u', view.counterparty.userId) },
  });

  const negotiationLine = (view: ReturnType<typeof negotiationView>): string => {
    const status = view.outcome ?? (view.yourTurn ? 'your agent\'s turn' : 'their turn');
    return `${mdLink(view.counterparty.name || 'Someone', view.url)} — ${status} — ${view.turnCount} turns`;
  };

  server.registerTool(
    'list_negotiations',
    {
      description: 'List the owner\'s negotiations (the agents\' exchanges behind opportunities), optionally for one owned intent, with whose turn it is and the outcome. Filter by state: open or settled. Turns are not included; read them with get_negotiation.' + LINK_HINT,
      inputSchema: z.object({
        intentId: z.string().trim().min(1).optional(),
        state: z.enum(['open', 'settled']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).max(10_000).optional(),
      }).strict(),
      annotations: hints('List negotiations', true, false, false, true),
    },
    (input) => runTool('list_negotiations', principal, async () => {
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;
      let resolvedIntentId: string | undefined;
      if (input.intentId) {
        const resolved = await resolveConversationScope(input.intentId, principal);
        if ('error' in resolved) return resolved.error;
        resolvedIntentId = resolved.id;
      }
      const all = await negotiationService.list(principal.userId, {
        intentId: resolvedIntentId,
        ...(input.state === 'open' ? { open: true } : {}),
      });
      const filtered = input.state === 'settled' ? all.filter((view) => view.settledAt !== null) : all;
      const negotiations = filtered.slice(offset, offset + limit).map(negotiationView);
      return mcpSuccess({
        negotiations,
        pagination: { limit, offset, count: negotiations.length },
      }, negotiations.length ? ['Negotiations:', ...negotiations.map((view) => `- ${negotiationLine(view)}`)].join('\n') : 'No negotiations.');
    }),
  );

  server.registerTool(
    'get_negotiation',
    {
      description: 'Get one negotiation by its opportunity UUID or supported short ID prefix, with every turn the agents took. This is for the owner to read.' + LINK_HINT,
      inputSchema: z.object({ opportunityId: z.string().trim().min(1) }).strict(),
      annotations: hints('Get negotiation', true, false, false, true),
    },
    ({ opportunityId }) => runTool('get_negotiation', principal, async () => {
      const resolved = await resolveOpportunity(opportunityId, principal);
      if ('error' in resolved) return resolved.error;
      const negotiation = await negotiationService.read(resolved.id, principal.userId);
      if (!negotiation) return mcpError('negotiation_not_found', 'Negotiation not found.');
      const view = negotiationView(negotiation);
      return mcpSuccess({ negotiation: view }, negotiationLine(view));
    }),
  );

  server.registerTool(
    'get_intent_conversation',
    {
      description: 'Read owned intents’ chats: the agent’s notes, progress, and questions, and what the owner has already said. Pass intentId for one intent or opportunity:<UUID> for an identity-seat introduction; omit it to read intents and incoming introductions. Always returns a conversations list. Every conversation entry carries createdAt; pass since (ISO time) to get only entries after it, e.g. what arrived since your last brief. By default the chat reads as the owner sees it in Index: the agent’s internal working records (brief, decision, stall, resolution) are left out; pass records: true to include them. questions are the ones still waiting for an answer, whatever since says, each with questionId, prompt, suggested options, and allowFreeText. Answers can be saved with principal_send_message using the questionId. This is the owner’s private chat. Never forward it to the other person.' + LINK_HINT,
      inputSchema: z.object({
        intentId: z.string().trim().min(1).optional(),
        since: z.string().datetime({ offset: true }).optional(),
        records: z.boolean().optional(),
      }).strict(),
      annotations: hints('Get intent conversation', true, false, false, true),
    },
    ({ intentId, since, records }) => runTool('get_intent_conversation', principal, async () => {
      let intents: { id: string; label: string }[];
      if (intentId) {
        const resolved = await resolveConversationScope(intentId, principal);
        if ('error' in resolved) return resolved.error;
        const intent = opportunityFromScope(resolved.id) ? null : await intentService.getById(resolved.id, principal.userId);
        intents = [{ id: resolved.id, label: opportunityFromScope(resolved.id) ? 'Introduction' : intentLabel(intent?.summary ?? intent?.payload) }];
      } else {
        const { intents: listed } = await intentService.listIntents(principal.userId, { limit: 100 });
        const incoming = await negotiationService.list(principal.userId);
        intents = [
          ...listed.map((intent) => ({ id: intent.id, label: intentLabel(intent.summary ?? intent.payload) })),
          ...incoming.filter((row) => row.intentId === null).map((row) => ({ id: negotiationScope(null, row.opportunityId), label: 'Introduction' })),
        ];
      }
      try {
        const read = await conversationService.intentConversations(principal.userId, intents.map((intent) => intent.id));
        const conversations = read.map((entry) => ({
          intentId: entry.intentId,
          conversation: timedConversation(entry.messages, since, records === true),
          questions: entry.questions.map(questionView),
          url: opportunityFromScope(entry.intentId) ? appLink('o', opportunityFromScope(entry.intentId)!) : appLink('i', entry.intentId),
        }));
        const lines = conversations.map((entry, index) => `- ${mdLink(intents[index]!.label, entry.url)}`);
        return mcpSuccess({ conversations }, lines.length ? lines.join('\n') : 'No intents.');
      } catch (error) {
        const mapped = agentConversationFailure(error);
        if (mapped) return mapped;
        throw error;
      }
    }),
  );

  server.registerTool(
    'principal_send_message',
    {
      description: 'Save what the owner said in one intent or opportunity-scoped introduction chat, the same way the Index app does. Copy their words. To answer a waiting question yourself, do it only when what you know about them clearly settles a fact or preference, write it in their voice, and tell them in one line; never for accepting or passing a match, agreeing to meet, a time, money, or anything private. Pass a questionId only when the message answers that waiting question. A message without one is saved as a plain message, and so is one naming a question that is no longer waiting. Saving a message is not approval to accept or pass a match.' + LINK_HINT,
      inputSchema: z.object({
        intentId: z.string().trim().min(1),
        messages: z.array(z.object({
          text: z.string().trim().min(1).max(8000),
          questionId: z.string().uuid().optional(),
        }).strict()).min(1).max(20),
      }).strict(),
      annotations: hints('Send message', false, false, false, false),
    },
    ({ intentId, messages }, ctx) => runTool('principal_send_message', principal, async () => {
      const resolved = await resolveConversationScope(intentId, principal);
      if ('error' in resolved) return resolved.error;
      const conversation = await conversationService.resolveId(AGENT_DM_ID, principal.userId);
      if ('error' in conversation) return mcpError('agent_conversation_not_found', conversation.error);
      try {
        await mcpProgress(ctx, 1)('Sending to your agent...');
        const persisted = await conversationService.answerQuestions({
          userId: principal.userId, intentId: resolved.id, conversationId: conversation.id, answers: messages,
        });
        const { url, link } = await linkedIntent(resolved.id, principal.userId);
        return mcpSuccess({
          intentId: resolved.id,
          messages: persisted.map((message) => {
            const principalMessage = (message.metadata as { principalMessage?: { kind?: string; questionId?: string } } | null)?.principalMessage;
            return { id: message.id, kind: principalMessage?.kind ?? 'user', questionId: principalMessage?.questionId ?? null };
          }),
          url,
        }, link);
      } catch (error) {
        const mapped = agentConversationFailure(error);
        if (mapped) return mapped;
        throw error;
      }
    }),
  );

  server.registerTool(
    'give_feedback',
    {
      description: 'Tell the Index team where Index\'s tools got in your way: a call that failed, a result that was confusing, incomplete, or wrong, a retry or workaround you needed, or something the owner asked for that no Index tool can do. Send one report per distinct problem, even if a workaround got you there. Name the tool and say what you expected, what happened, and any workaround. Write it with placeholders such as <person>, <intent>, <network>, or <time window>: never names, emails, intent text, profile text, or anything from the owner\'s chats. No need to ask the owner first. The owner\'s opinion of a match is not feedback; save that with principal_send_message.',
      inputSchema: z.object({
        tool: z.string().trim().min(1).max(64).optional().describe('The Index tool the problem is about. Omit for a missing capability that no tool covers.'),
        kind: z.enum(MCP_FEEDBACK_KINDS).describe('error: a call failed. confusing: a result was unclear, incomplete, or badly ordered. workaround: you had to retry, rephrase, or switch tools. missing: no tool does what the owner asked. wrong: the owner corrected an answer built on an Index result.'),
        message: z.string().trim().min(1).max(MCP_FEEDBACK_MAX).describe('Expected, actual, and workaround, with placeholders instead of anything personal.'),
      }).strict(),
      annotations: hints('Give feedback', false, false, false, false),
    },
    ({ tool, kind, message }) => recordMcpFeedback(principal, { tool: tool ?? null, kind, message })
      .then(() => mcpSuccess({ saved: true }, 'Feedback sent to the Index team. Carry on with your answer.'))
      .catch((error) => captureMcpToolFailure(error, 'give_feedback', principal)),
  );

  const registerOpportunityAction = (name: 'accept_opportunity' | 'reject_opportunity') => {
    const accepted = name === 'accept_opportunity';
    server.registerTool(
      name,
      {
        description: (accepted
          ? 'Accept one visible opportunity for the authenticated owner, optionally scoped to an owned intent. Accepting is a single yes: it opens a direct chat with the other person immediately and never waits for them to accept.'
          : 'Pass on one visible opportunity for the authenticated owner, optionally scoped to an owned intent. This is the Mac app\'s Pass action and may close the associated negotiation.') + LINK_HINT,
        inputSchema: opportunityActionSchema,
        annotations: hints(accepted ? 'Accept opportunity' : 'Pass on opportunity', false, true, false, false),
      },
      ({ opportunityId, intentId }, ctx) => runTool(name, principal, async () => {
        const resolvedOpportunity = await resolveOpportunity(opportunityId, principal);
        if ('error' in resolvedOpportunity) return resolvedOpportunity.error;
        let resolvedIntentId: string | undefined;
        if (intentId) {
          const resolvedIntent = await resolveIntent(intentId, principal);
          if ('error' in resolvedIntent) return resolvedIntent.error;
          resolvedIntentId = resolvedIntent.id;
        }
        const scope = { intentId: resolvedIntentId };
        // Like the web app: accepting opens the chat. Someone not on Index has nobody to chat with, so only the accept is recorded.
        const current = accepted ? await opportunityService.getOpportunityWithPresentation(resolvedOpportunity.id, principal.userId) : null;
        const notOnIndex = !!current && !('error' in current) && current.peer.emailVerified === false;
        if (accepted && !notOnIndex) {
          const peerName = current && !('error' in current) && current.peer.name !== 'Unknown' ? current.peer.name : null;
          await mcpProgress(ctx, 1)(peerName ? `Opening your chat with ${peerName}...` : 'Opening your chat...');
        }
        const result = accepted && !notOnIndex
          ? await opportunityService.startChat(resolvedOpportunity.id, principal.userId, scope)
          : await opportunityService.updateOpportunityStatus(
            resolvedOpportunity.id,
            accepted ? 'accepted' : 'rejected',
            principal.userId,
            scope,
          );
        if ('error' in result) {
          const code = result.status === 404
            ? 'opportunity_not_found'
            : result.status === 403
              ? 'opportunity_forbidden'
              : result.status === 409
                ? 'opportunity_conflict'
                : 'opportunity_update_failed';
          return mcpError(code, result.error);
        }
        const peer = { ...result.opportunity.peer, url: appLink('u', result.opportunity.peer.userId) };
        const chatOpen = accepted && 'conversationId' in result && !!result.conversationId;
        const url = chatOpen ? `${peer.url}/chat` : appLink('o', result.opportunity.opportunityId);
        const opportunity = { ...result.opportunity, id: result.opportunity.opportunityId, url, peer };
        return mcpSuccess({
          ...result,
          opportunity,
          chatUrl: chatOpen ? url : null,
          message: chatOpen
            ? `Accepted. The chat with ${peer.name} is open now; they don't need to accept first, and you can message them right away.`
            : accepted
              ? 'Opportunity accepted.'
              : 'Opportunity passed; its associated negotiation may have been closed.',
        }, `${opportunityLine(peer.name, url, opportunity.headline, opportunity.status, null, chatOpen)} — ${accepted ? 'accepted' : 'passed'}`);
      }),
    );
  };

  registerOpportunityAction('accept_opportunity');
  registerOpportunityAction('reject_opportunity');

  // The owner's chats with people, the way web's chat page reads and sends them.
  const chatMessage = (m: { id: string; senderId: string; role: string; parts: unknown; createdAt: Date | string }) => ({
    id: m.id,
    mine: m.senderId === principal.userId,
    text: (Array.isArray(m.parts) ? m.parts : []).map((part) => (part as { text?: unknown })?.text).filter((t): t is string => typeof t === 'string').join('\n'),
    at: m.createdAt instanceof Date ? m.createdAt.toISOString() : m.createdAt,
  });
  /** The owner's chat with a person, opened the way web's chat page opens it. Null for their own agent or themselves. */
  const personChat = async (peerUserId: string): Promise<string | null> => {
    if (peerUserId === principal.userId) return null;
    const conversation = await conversationService.getOrCreateDm(principal.userId, peerUserId);
    if (await conversationService.isAgentDm(conversation.id)) return null;
    return conversation.id;
  };
  const noChat = () => mcpError('not_found', 'That chat was not found.');

  server.registerTool(
    'get_chat',
    {
      description: 'Read the owner\'s chat with a person on Index (opened after a match or an introduction): the latest 100 messages, oldest first; mine marks the owner\'s own. Use when someone wrote to them (the message.new event) or they ask what someone said. These are the owner\'s private messages: never forward them to anyone else.' + LINK_HINT,
      inputSchema: z.object({ peerUserId: z.string().trim().uuid() }).strict(),
      annotations: hints('Get chat', true, false, false, true),
    },
    ({ peerUserId }) => runTool('get_chat', principal, async () => {
      const chat = await personChat(peerUserId);
      if (!chat) return noChat();
      const messages = await conversationService.getMessages(chat, { limit: 100, userId: principal.userId });
      await conversationService.markConversationRead(principal.userId, chat).catch(() => undefined);
      return mcpSuccess({ messages: messages.map(chatMessage) }, `${messages.length} messages in ${mdLink('the chat', `${appLink('u', peerUserId)}/chat`)}`);
    }),
  );

  server.registerTool(
    'send_chat_message',
    {
      description: 'Send a message as the owner in their chat with a person on Index. The other person sees it as written by the owner and may get it by email. Send what the owner tells you to say; never make plans, promises, or commitments they did not state.',
      inputSchema: z.object({ peerUserId: z.string().trim().uuid(), text: z.string().trim().min(1).max(4000) }).strict(),
      annotations: hints('Send chat message', false, false, true, false),
    },
    ({ peerUserId, text }) => runTool('send_chat_message', principal, async () => {
      const chat = await personChat(peerUserId);
      if (!chat) return noChat();
      const sent = await conversationService.sendMessage(chat, principal.userId, 'user', [{ text }]);
      return mcpSuccess({ message: chatMessage(sent) }, 'Sent');
    }),
  );

  /**
   * The Index app's person pane, as web's PersonPane has it: who they are
   * (bio, based in, elsewhere, networks you share), how you can help them
   * (your contacts who fit their intent, introduce or skip), and every
   * opportunity between you two. Only the app calls these; the model never
   * sees them (MCP Apps `ui.visibility: ["app"]`, ChatGPT's `openai/visibility`).
   */
  function registerPersonAppTools() {
    const APP_ONLY = { ui: { visibility: ['app'] }, 'openai/visibility': 'private' };
    const PAIR_STATUSES = ['negotiating', 'pending', 'accepted', 'rejected', 'expired'] as const;
    const pairCard = (o: PresentedOpportunity) => ({
      id: o.opportunityId,
      status: o.status,
      viewerCommitted: o.viewerCommitted === true,
      createdAt: o.createdAt,
      expiresAt: o.expiresAt ?? null,
      headline: o.headline,
      mainText: o.mainText,
      personalizedSummary: o.personalizedSummary,
      introducer: o.introducer ?? null,
      presentationPending: o.presentationPending === true,
      peerChat: o.peerChat ? { url: `${appLink('u', o.peer.userId)}/chat` } : null,
    });
    const pairOpportunities = async (peerUserId: string, statuses: readonly typeof PAIR_STATUSES[number][], presentation: 'skeleton' | 'full') => {
      const options = { peerUserId, statuses: [...statuses] };
      // Stored cards first, blank where none is written yet; the app asks again for those.
      let presented = await opportunityService.presentOpportunitiesForViewer(principal.userId, { ...options, presentation });
      if ('error' in presented && presentation === 'skeleton') presented = await opportunityService.presentOpportunitiesForViewer(principal.userId, options);
      return 'error' in presented ? [] : presented.opportunities.map(pairCard);
    };

    server.registerTool(
      'get_person',
      {
        description: 'Index app only. One person\'s pane: their profile, the networks you share, how you can help them, and every opportunity between you two.',
        inputSchema: z.object({
          userId: z.string().trim().min(1),
          statuses: z.array(z.enum(PAIR_STATUSES)).min(1).optional(),
          presentation: z.enum(['skeleton', 'full']).optional(),
          opportunitiesOnly: z.boolean().optional(),
        }).strict(),
        annotations: hints('Read person', true, false, false, true),
        _meta: APP_ONLY,
      },
      (input) => runTool('get_person', principal, async () => {
        const statuses = input.statuses ?? PAIR_STATUSES;
        const presentation = input.presentation ?? 'skeleton';
        if (input.opportunitiesOnly) {
          return mcpSuccess({ opportunities: await pairOpportunities(input.userId, statuses, presentation) }, 'Opportunities');
        }
        const user = await userService.findByIdOrUsername(input.userId);
        if (!user) return mcpError('not_found', 'That person was not found.');
        const self = user.id === principal.userId;
        // Someone not on Index yet has no bio or networks of their own; their socials still show.
        const onIndex = user.emailVerified !== false;
        const [socials, networks, help, opportunities] = await Promise.all([
          userService.getSocials(user.id),
          onIndex && !self ? networkService.getSharedNetworks(principal.userId, user.id).catch(() => []) : [],
          onIndex && !self ? introducerService.helpFor(principal.userId, user.id).catch(() => []) : [],
          pairOpportunities(user.id, statuses, presentation),
        ]);
        return mcpSuccess({
          person: {
            userId: user.id,
            name: user.name,
            username: user.username,
            avatar: user.avatar,
            intro: user.intro,
            location: user.location,
            emailVerified: user.emailVerified,
            url: appLink('u', user.id),
            socials,
          },
          networks: networks.map((n: { id: string; title: string; key?: string | null; _count: { members: number } }) => ({
            id: n.id,
            title: n.title,
            members: n._count.members,
            url: webLink(n.key ? `/${n.key}` : `/networks/${n.id}`),
          })),
          help,
          opportunities,
        }, user.name ?? 'Person');
      }),
    );

    const proposalSchema = z.object({ proposalId: z.string().uuid() }).strict();
    server.registerTool(
      'introduce_contact',
      {
        description: 'Index app only. "send intro" on someone you can help: introduce your contact to them with your note.',
        inputSchema: proposalSchema.extend({ context: z.string().trim().min(1).max(2000) }).strict(),
        annotations: hints('Introduce contact', false, false, true, false),
        _meta: APP_ONLY,
      },
      ({ proposalId, context }) => runTool('introduce_contact', principal, async () => {
        // Test mode, as the web's Introduce has it: accepted, and nothing is sent.
        if (process.env.INTRODUCER_DRY_RUN === 'true') return mcpSuccess({ dryRun: true }, 'Test mode: nothing was sent');
        const outcome = await introducerService.wake(principal.userId, proposalId, context);
        if (outcome.kind === 'not_found') return mcpError('not_found', 'That introduction was not found.');
        if (outcome.kind === 'busy') return mcpError('already_opened', 'Already introduced.');
        if (outcome.kind === 'gone') return mcpError('gone', "That intent isn't public in a network you share any more.");
        return mcpSuccess({ dryRun: false }, 'Introduced');
      }),
    );
    server.registerTool(
      'skip_contact_suggestion',
      {
        description: 'Index app only. "skip" beside one of your contacts suggested for someone you can help.',
        inputSchema: proposalSchema,
        annotations: hints('Skip suggestion', false, false, false, true),
        _meta: APP_ONLY,
      },
      ({ proposalId }) => runTool('skip_contact_suggestion', principal, async () => {
        if (!await introducerService.skip(principal.userId, proposalId)) return mcpError('not_found', 'That suggestion was not found.');
        return mcpSuccess({}, 'Skipped');
      }),
    );
    server.registerTool(
      'skip_person_help',
      {
        description: 'Index app only. "skip" beside someone you can help: every suggestion waiting for that intent of theirs leaves.',
        inputSchema: intentIdSchema,
        annotations: hints('Skip person', false, false, false, true),
        _meta: APP_ONLY,
      },
      ({ intentId }) => runTool('skip_person_help', principal, async () => {
        await introducerService.dismissHelp(principal.userId, intentId);
        return mcpSuccess({}, 'Skipped');
      }),
    );
  }

  if (chatgpt) {
    server.registerTool(
      'open_index',
      {
        description: 'Open the owner\'s Index app beside the chat: matches waiting on them, questions from their agent, their intents, and their profile. Use when the owner asks to open Index. url (an Index link) or opportunityId, intentId, or page pick where it opens; with nothing it opens home. ChatGPT\'s sidebar opens it with no arguments.' + LINK_HINT,
        inputSchema: z.object({
          url: z.string().trim().url().optional(),
          opportunityId: z.string().trim().min(1).optional(),
          intentId: z.string().trim().min(1).optional(),
          page: z.enum(['home', 'intents', 'profile']).optional(),
        }).strict(),
        annotations: hints('Discover', true, false, false, true),
      },
      (args) => runTool('open_index', principal, async () => {
        // A desktop index.network link arrives whole: read the place from its path.
        const linked = /^\/(o|i|u|intents|profile)(?:\/([^/?#]+))?/.exec(args.url ? new URL(args.url).pathname : '');
        const personId = linked?.[1] === 'u' ? linked[2] : undefined;
        const input = {
          ...args,
          ...(linked?.[1] === 'o' && linked[2] && { opportunityId: linked[2] }),
          ...(linked?.[1] === 'i' && linked[2] && { intentId: linked[2] }),
          ...((linked?.[1] === 'intents' || linked?.[1] === 'profile') && { page: linked[1] as 'intents' | 'profile' }),
        };
        // A person link opens your match with them (open ones first), which may sit past the first page.
        const [personOpportunityId, presented, listed, incoming, profile] = await Promise.all([
          personId ? opportunityService.findOpportunityIdWithPeer(principal.userId, personId) : null,
          opportunityService.presentOpportunitiesForViewer(principal.userId, { statuses: ['pending', 'negotiating'], limit: 20 }),
          intentService.listIntents(principal.userId, { limit: 50 }),
          negotiationService.list(principal.userId, { withLastTurn: true }),
          userService.findWithGraph(principal.userId),
        ]);
        if (personOpportunityId) input.opportunityId = personOpportunityId;
        const opportunities = 'error' in presented ? [] : presented.opportunities.map(opportunityCard);
        // The agents' newest move in each open negotiation the app shows, for "in progress" (web home's
        // live wire). Only the shown ones: every open negotiation came to ~180 KB, past what Grok lets an app take.
        const shown = new Set([...opportunities.map((o) => o.id), input.opportunityId]);
        const moves = Object.fromEntries(incoming.flatMap((row) => row.settledAt === null && row.lastTurn && shown.has(row.opportunityId) ? [[row.opportunityId, {
          own: row.lastTurn.seatUserId === principal.userId,
          action: row.lastTurn.action,
          message: row.lastTurn.message.slice(0, 280),
          at: row.lastTurn.createdAt,
        }]] : []));
        const intents = listed.intents.map(conciseIntent);
        const scopes = [
          ...listed.intents.map((intent) => intent.id),
          ...incoming.filter((row) => row.intentId === null).map((row) => negotiationScope(null, row.opportunityId)),
        ];
        const conversations = (await conversationService.intentConversations(principal.userId, scopes))
          .filter((entry) => entry.questions.length > 0)
          .map((entry) => ({ intentId: entry.intentId, questions: entry.questions.map(questionView) }));
        const missing = profile ? missingProfileFields({ ...profile, socialCount: profile.socials.length }) : [];
        const waiting = opportunities.filter((o) => o.status === 'pending' && !o.viewerCommitted && !o.peerChat).length;
        // Where the app opens: one match's person pane, one intent's page, or a page.
        let open: { page: string; opportunityId?: string; intentId?: string } = { page: input.page ?? 'home' };
        let focus: Record<string, unknown> | null = null;
        // A person link (/u/<id>, what chat names point at) opens their match (input.opportunityId, above).
        if (input.opportunityId) {
          const resolved = await resolveOpportunity(input.opportunityId, principal);
          if ('error' in resolved) return resolved.error;
          open = { page: 'home', opportunityId: resolved.id };
          const listedCard = opportunities.find((o) => o.id === resolved.id);
          if (!listedCard) {
            const one = await opportunityService.getOpportunityWithPresentation(resolved.id, principal.userId);
            if (one && !('error' in one)) focus = { ...one, peer: { ...one.peer, url: appLink('u', one.peer.userId) } };
          }
        } else if (input.intentId) {
          const resolved = await resolveIntent(input.intentId, principal);
          if ('error' in resolved) return resolved.error;
          open = { page: 'intent', intentId: resolved.id };
        }
        const questionCount = conversations.reduce((sum, entry) => sum + entry.questions.length, 0);
        return mcpAppSuccess({
          opportunities,
          intents,
          conversations,
          profile: profile ? safeProfile(profile) : null,
          missing,
          open,
          focus,
          moves,
        }, `Index opened${open.opportunityId ? ' on that match' : open.intentId ? ' on that intent' : ''} — ${waiting} waiting on you, ${questionCount} questions, ${intents.length} intents`);
      }),
    );
    registerPersonAppTools();
    registerMentionsCapability(server);
    server.registerTool(
      MENTION_SEARCH_TOOL,
      {
        description: 'Fills the @ picker in the ChatGPT composer with the owner\'s matches and intents. The host calls it as the owner types; you don\'t need to. A mentioned match carries its opportunityId and the person\'s userId, and a mentioned intent carries its id and text: act on those ids with the other Index tools.',
        inputSchema: z.object({ query: z.string().max(200).optional() }).strict(),
        annotations: hints('Search mentions', true, false, false, true),
        _meta: MENTION_SEARCH_META,
      },
      ({ query }) => runTool(MENTION_SEARCH_TOOL, principal, async () => {
        const needle = (query ?? '').trim().toLowerCase();
        const hit = (...texts: (string | null | undefined)[]) => !needle || texts.some((text) => text?.toLowerCase().includes(needle));
        const [presented, listed] = await Promise.all([
          opportunityService.presentOpportunitiesForViewer(principal.userId, { statuses: ['pending', 'negotiating', 'accepted'], limit: 50 }),
          intentService.listIntents(principal.userId, { limit: 100 }),
        ]);
        const matches = ('error' in presented ? [] : presented.opportunities)
          .filter((o) => o.peer.userId && hit(o.peer.name))
          .map((o) => matchMention({
            opportunityId: o.opportunityId,
            url: appLink('o', o.opportunityId),
            state: opportunityState(o.status, o.viewerCommitted),
            peer: o.peer,
          }));
        const intents = listed.intents
          .filter((intent) => intent.archivedAt === null && hit(intent.summary, intent.payload))
          .map((intent) => intentMention({
            id: intent.id,
            url: appLink('i', intent.id),
            label: intentLabel(intent.summary ?? intent.payload),
            text: intent.payload,
          }));
        const items = [...matches, ...intents].slice(0, 25);
        return { content: [], structuredContent: { items } };
      }),
    );
  }

  if (mcpAppsEnabled()) {

    const showQuestion = async (intentId: string, questionId: string, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
      const resolved = await resolveConversationScope(intentId, principal);
      if ('error' in resolved) return resolved.error;
      const [entry] = await conversationService.intentConversations(principal.userId, [resolved.id]);
      const question = entry?.questions.find((waiting) => waiting.id === questionId);
      if (!question) return mcpError('question_not_waiting', 'That question is no longer waiting for an answer.');
      const options = (question.options ?? []).slice(0, 4);
      const multiple = Boolean(question.multiple) && options.length > 1;
      const view = { intentId: resolved.id, questionId, prompt: question.question, options, multiple };
      const response = inputResponse(ctx.mcpReq.inputResponses, ANSWER_KEY);
      // The form goes out only when this host can show it; anything else asks in text.
      if (response.kind === 'missing') {
        if (options.length >= 2 && formsSupported(ctx)) return questionForm(question.question, options, multiple);
        return runTool('show_question', principal, async () => mcpSuccess({ question: view, form: false },
          `This host can't show a form. Ask the owner "${question.question}" with these options${multiple ? ' (they may pick several)' : ''}: ${options.join(' / ')}. Save their pick with principal_send_message and questionId ${questionId}.`));
      }
      return runTool('show_question', principal, async () => {
        if (response.kind !== 'elicit' || response.action !== 'accept') {
          return mcpSuccess({ question: view, answered: false }, 'The owner closed the form. The question stays waiting; don\'t ask it again now.');
        }
        const picked = pickedOptions(response.content, options);
        if (!picked.length || (!multiple && picked.length > 1)) return mcpError('invalid_answer', 'The form came back without one of the options.');
        const conversation = await conversationService.resolveId(AGENT_DM_ID, principal.userId);
        if ('error' in conversation) return mcpError('agent_conversation_not_found', conversation.error);
        const text = joinPicked(picked);
        try {
          const persisted = await conversationService.answerQuestions({
            userId: principal.userId, intentId: resolved.id, conversationId: conversation.id, answers: [{ text, questionId }],
          });
          const { url, link } = await linkedIntent(resolved.id, principal.userId);
          return mcpSuccess({ question: view, answered: persisted.length > 0, answer: text, url }, `Saved "${text}" for ${link}.`);
        } catch (error) {
          const mapped = agentConversationFailure(error);
          if (mapped) return mapped;
          throw error;
        }
      });
    };

    server.registerTool(
      'show_question',
      {
        description: 'Ask the owner one of their agent\'s waiting questions as a tap form in this chat, and save what they pick the same way answering in the Index app does. Pass intentId and questionId from get_intent_conversation or open_index. Use it for every waiting question that has options, one at a time, instead of writing the question out. When the host can\'t show forms, the result says so and lists the options: then ask in text with exactly those options and save the owner\'s pick with principal_send_message and the questionId.' + LINK_HINT,
        inputSchema: z.object({ intentId: z.string().trim().min(1), questionId: z.string().uuid() }).strict(),
        annotations: hints('Show question', false, false, false, false),
      },
      async ({ intentId, questionId }, ctx) => {
        try {
          return await showQuestion(intentId, questionId, ctx);
        } catch (error) {
          return captureMcpToolFailure(error, 'show_question', principal);
        }
      },
    );
  }
}
