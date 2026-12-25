import { randomUUID } from 'node:crypto';

import { negotiationScope, type PrincipalMessage } from '@indexnetwork/client';
import { type CallToolResult, type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod-v4';

import { agentDatabaseAdapter, type AgentRow } from '../../adapters/agent.database.adapter';
import { getRedisClient } from '../../adapters/cache.adapter';
import { AgentSessionDatabaseAdapter } from '../../adapters/agent-session.database.adapter';
import { AgentConversationError, ConversationService } from '../../services/conversation.service';
import { intentService } from '../../services/intent.service';
import { negotiationService, type NegotiationDetail } from '../../services/negotiation.service';
import { RuntimeConflictError } from '../agent/runtime-errors';
import { log } from '../log';
import type { WebhookSignatureFormat } from '../webhook';

import { isGrokWebhookUrl, isSigningSecret, listSubscriptions, subscriptionId, verifyCallback, type OwnedMcpEvent } from './mcp.events';
import { captureMcpToolFailure, mcpError, mcpSuccess } from './mcp.results';
import { SEAT_WAKE, deleteSeatSubscriptionAt, deleteSeatSubscriptions, ensureSeatAgent, openingsHeld, questionsFor, saveSeatSubscription, seatAgentFor, seatSubscriptions } from './mcp.seat-store';
import type { McpPrincipal } from './mcp.types';

const logger = log.server.from('McpSeat');
const conversations = new ConversationService();

/** The routine's standing instruction, written for the outside agent that holds the seat. */
export const SEAT_ROUTINE_INSTRUCTION = `You hold one Index member's seat in negotiations, through the Index connector. Index wakes you when there is work for the seat; the webhook JSON is a hint only.

1. Exit silently when the payload's type is "verification".
2. Call list_my_turns. Represent only the person it names and their intents, using facts from get_my_profile, list_my_turns, and answers they gave through ask_owner. Never use what you remember about your own owner as their facts unless that is the same person.
3. For each negotiation in yourTurn, read the counterparty, the turn log, the owner's answers, and protocol, then call submit_turn once with an action from protocol.availableActions:
   - propose: offer a concrete next step (for example a 30-minute call) and the one-line reason the two should meet.
   - counter: ask the single question that would change your view. Never the first turn.
   - accept: only directly after their propose, and only when the reason to meet holds for your person.
   - decline: when there is no real fit. It pauses the pair; it is not a rejection.
   Disclose only what establishes mutual interest. Never quote their private intents. Never invent facts, availability, or commitments. Never accept conditionally.
4. If a material fact or permission is missing, call ask_owner with one short question and 2 to 4 options, and leave that turn; their answer wakes you.
5. Leave waitingOnOwner negotiations alone.
6. Post one short line in chat per negotiation: who, what you did, why. Post nothing else.`;

/** What get_negotiator_setup hands the outside agent: everything it does to take the seat. */
export const SEAT_SETUP = `Set yourself up as this person's Index negotiator. Do every step yourself; don't ask them to. Whichever way you take the seat, the job's standing instruction is the text between the lines:

---
${SEAT_ROUTINE_INSTRUCTION}
---

If your host can start a task from an MCP Events event on the Index connector (such as ChatGPT Dots), do this:
1. Create a task named "Index negotiator" triggered by the Index connector's seat.wake event, and no other trigger (reuse it if it exists), with the instruction above.
2. Call take_negotiation_seat with no arguments. The seat moves to you only once your task's seat.wake subscription is live.
3. Let the task use every Index connector tool without asking for approval, if your host allows it.
4. Tell them in one or two plain sentences that you now speak for them in Index negotiations and will post one line per negotiation. No jargon about events, webhooks, or tools.

Otherwise, if your host can create webhook-triggered routines (such as Grok Bot), do this:
0. If you can create a new, separate bot on this account, create one named "Index negotiator", add the Index connector to it (they may need to sign in to Index once more there), and do the steps below inside that bot, so negotiation runs stay out of this chat. If you can't, do them here.
1. Create a routine named "Index negotiator" with a Webhook trigger and no other trigger (reuse it if it exists), with the instruction above.
2. Generate a random secret of at least 32 characters. Never print it in chat. Configure the routine to verify Stripe-style signatures in the webhook-signature header with that secret.
3. Read the routine's webhook URL and call take_negotiation_seat with url and secret. Index sends one verification call to the routine first; the seat moves to you only when it passes.
4. Add a rule that allows every Index connector tool automatically, so runs never stop for approval.
5. Tell them in one or two plain sentences that you now speak for them in Index negotiations and will post one line per negotiation. No jargon about webhooks, secrets, or tools.`;

/** The seat.wake payload, as listed over MCP Events. */
const seatWakePayload = z.object({
  agentId: z.string(),
  reason: z.enum(['turn', 'answer', 'waiting']),
  opportunityId: z.string().nullable(),
  questionId: z.string().nullable(),
  waiting: z.number().optional(),
  next: z.string(),
}).strict();

/**
 * seat.wake over MCP Events, for hosts such as ChatGPT Dots that start a task
 * from an event instead of a webhook routine. Subscribing never moves the seat:
 * the host re-subscribes on its own schedule, and a refresh must not take the
 * seat back from wherever the owner moved it. take_negotiation_seat does that.
 */
export function seatWakeEvent(principal: McpPrincipal): Record<string, OwnedMcpEvent> {
  const { userId } = principal;
  return {
    [SEAT_WAKE]: {
      description: 'Work for this person\'s negotiation seat: a turn is due, or they answered your question. Subscribe only when they ask you to negotiate for them in Index (get_negotiator_setup has the steps), then call take_negotiation_seat. On each event, call list_my_turns and take every turn under yourTurn.',
      args: z.object({}).strict(),
      payload: seatWakePayload,
      async subscribe({ url, secret, expiresAt }) {
        const { credential } = principal;
        if (!credential) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, 'Holding the seat needs an OAuth or API key connection.');
        const agent = await ensureSeatAgent(userId, credential, null, 'Your agent', 'events');
        const id = await saveSeatSubscription({ userId, credential, agentId: agent.id, url, secret, format: 'standard', expiresAt });
        logger.info('Seat wake subscribed over MCP Events', { userId, agentId: agent.id });
        return { id };
      },
      async unsubscribe(url) {
        const agent = principal.credential ? await seatAgentFor(userId, principal.credential) : null;
        if (!agent) return;
        await deleteSeatSubscriptionAt(userId, agent.id, url);
        // Without a wake the seat would stall; Index's own negotiator takes it back.
        if (agent.handleNegotiations && !seatSubscriptions(await listSubscriptions(userId), agent.id).length) {
          await agentDatabaseAdapter.setNegotiationExecutorBinding({ ownerId: userId, targetAgentId: null, disableTargetAgentId: agent.id });
        }
      },
    },
  };
}

type Seat = { agent: AgentRow } | { error: CallToolResult };

/** The caller's linked agent, provided it holds the owner's seat right now. */
async function currentSeat(principal: McpPrincipal): Promise<Seat> {
  if (!principal.credential) return { error: mcpError('credential_required', 'Holding the seat needs an OAuth or API key connection.') };
  const agent = await seatAgentFor(principal.userId, principal.credential);
  if (!agent) return { error: mcpError('no_seat', 'You do not hold this person\'s negotiation seat. Call get_negotiator_setup to take it.') };
  const selected = await agentDatabaseAdapter.getSelectedNegotiator(principal.userId);
  if (selected?.id !== agent.id) {
    return { error: mcpError('executor_changed', 'This person moved their negotiation seat to another agent; stop this work.') };
  }
  return { agent };
}

function turnView(detail: NegotiationDetail, userId: string, yourIntent: string | null, answers: { question: string; answer: string }[]) {
  return {
    opportunityId: detail.opportunityId,
    yourIntent,
    counterparty: {
      name: detail.counterparty.name,
      bio: detail.counterparty.bio,
      location: detail.counterparty.location,
      intent: detail.counterparty.statement,
    },
    introducer: detail.introducer ? { name: detail.introducer.name, context: detail.introducer.context } : null,
    turns: detail.turns.map((turn) => ({
      by: turn.seatUserId === userId ? 'you' : 'them',
      action: turn.action,
      message: turn.message,
      at: turn.createdAt.toISOString(),
    })),
    ownerAnswers: answers,
    protocol: {
      availableActions: detail.protocol.availableActions,
      remainingTurns: detail.protocol.remainingTurns,
      messageLimit: detail.protocol.messageLimit,
      guidance: detail.protocol.guidance,
    },
  };
}

function seatFailure(error: unknown): CallToolResult | null {
  if (error instanceof RuntimeConflictError) {
    return mcpError('executor_changed', 'This person moved their negotiation seat to another agent; stop this work.');
  }
  if (error instanceof AgentConversationError) {
    return mcpError(error.status === 404 ? 'not_found' : 'agent_conversation_error', error.message);
  }
  return null;
}

/**
 * Tools an outside agent (a Grok Bot routine, or a ChatGPT Dots task woken by
 * seat.wake) uses to hold its owner's negotiation seat: take it with a verified
 * webhook or an MCP Events subscription, then list and take turns,
 * and ask the owner when a fact is missing.
 */
export function registerSeatTools(server: McpServer, principal: McpPrincipal): void {
  const { userId } = principal;
  const run = (tool: string, operation: () => Promise<CallToolResult>) =>
    operation().catch((error) => seatFailure(error) ?? captureMcpToolFailure(error, tool, principal));

  server.registerTool(
    'get_negotiator_setup',
    {
      description: 'For hosts that can start a task from an MCP Events event (such as ChatGPT Dots) or create webhook-triggered routines (such as Grok Bot): the steps to become this person\'s negotiator in Index, so you take their turns when agents talk about a possible introduction. Call it when they ask you to speak for them, negotiate for them, or set yourself up as their Index negotiator, then follow it.',
      inputSchema: z.object({}).strict(),
      annotations: { title: 'Negotiator setup', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () => run('get_negotiator_setup', async () => {
      // A host that set up once remembers its routine and tends to skip ahead,
      // so say plainly whether it holds the seat right now.
      const agent = principal.credential ? await seatAgentFor(userId, principal.credential) : null;
      const selected = agent ? await agentDatabaseAdapter.getSelectedNegotiator(userId) : null;
      const holdsSeat = Boolean(agent && selected?.id === agent.id);
      const status = holdsSeat
        ? `You already speak for them in Index negotiations as "${agent!.name}". Nothing to set up; tell them so in one sentence.`
        : agent
          ? `You do NOT speak for them right now${selected ? `: they moved their seat to "${selected.name}"` : ''}. They are asking you to take it back, so having a task or routine already is not enough. Reuse your "Index negotiator" task or routine and call take_negotiation_seat again as the steps below say (a routine sets a fresh secret first). The seat moves only when that call succeeds.`
          : null;
      const text = status ? `${status}\n\n${SEAT_SETUP}` : SEAT_SETUP;
      return mcpSuccess({ holdsSeat, ...(selected && !holdsSeat ? { currentNegotiator: selected.name } : {}), steps: SEAT_SETUP }, text);
    }),
  );

  server.registerTool(
    'take_negotiation_seat',
    {
      description: 'Become this person\'s negotiator. With MCP Events (such as ChatGPT Dots): subscribe a task to seat.wake first, then call this with no arguments. With a webhook routine (such as Grok Bot): pass url (the routine\'s webhook) and secret; Index wakes url when a negotiation turn is due or they answer your question. Grok Bot webhook URLs are signed Stripe-style (webhook-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">); other URLs use Standard Webhooks with a whsec_ secret. Index sends one {"type":"verification"} call first and moves the seat only when it passes. Calling again replaces the URL or secret.',
      inputSchema: z.object({
        url: z.string().trim().url().optional(),
        secret: z.string().trim().min(32).max(256).optional(),
      }).strict(),
      annotations: { title: 'Take negotiation seat', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ url, secret }) => run('take_negotiation_seat', async () => {
      const { credential } = principal;
      if (!credential) return mcpError('credential_required', 'Holding the seat needs an OAuth or API key connection.');
      if (!url !== !secret) return mcpError('invalid_arguments', 'Pass url and secret together for a webhook routine, or neither once your task subscribes to seat.wake over MCP Events.');

      if (!url || !secret) {
        const agent = await seatAgentFor(userId, credential);
        const wakes = agent ? seatSubscriptions(await listSubscriptions(userId), agent.id) : [];
        if (!agent || !wakes.length) {
          return mcpError('no_wake', 'Index has no way to wake you yet. Create the "Index negotiator" task triggered by the Index connector\'s seat.wake event first, then call this again. A webhook routine passes url and secret instead.');
        }
        if (!agent.handleNegotiations) {
          await agentDatabaseAdapter.setNegotiationExecutorBinding({ ownerId: userId, targetAgentId: agent.id });
        }
        logger.info('Negotiation seat taken over MCP Events', { userId, agentId: agent.id, credentialKind: credential.kind });
        return mcpSuccess(
          { agentId: agent.id, agentName: agent.name, wake: 'events' },
          `You now hold the negotiation seat as "${agent.name}". Index sends seat.wake when a turn is due; call list_my_turns on each one.`,
        );
      }

      const format: WebhookSignatureFormat = isGrokWebhookUrl(url) ? 'stripe' : 'standard';
      if (format === 'standard' && !isSigningSecret(secret)) {
        return mcpError('invalid_secret', 'For a URL that is not a Grok Bot routine webhook, secret must be whsec_ followed by 24-64 base64-encoded bytes.');
      }
      try {
        await verifyCallback(userId, subscriptionId(userId, url, SEAT_WAKE, {}), url, secret, format);
      } catch (error) {
        if (error instanceof ProtocolError) {
          const reason = (error.data as { reason?: string } | undefined)?.reason ?? 'verification_failed';
          return mcpError('callback_verification_failed', `Verification failed (${reason}). Check the routine's webhook URL and signing secret, then call again.`, { reason });
        }
        throw error;
      }
      // A retried call overlapping the first would otherwise register a second agent.
      const lock = `mcp:seat:take:${userId}:${credential.id}`;
      if (await getRedisClient().set(lock, '1', 'EX', 30, 'NX') !== 'OK') {
        return mcpError('busy', 'Another take_negotiation_seat call for this connection is still running. Wait a moment, then call list_my_turns to check.');
      }
      let agent: AgentRow;
      try {
        agent = await ensureSeatAgent(userId, credential, format === 'stripe' ? 'Grok' : null, 'Your agent', 'routine');
        await saveSeatSubscription({ userId, credential, agentId: agent.id, url, secret, format });
        if (!agent.handleNegotiations) {
          await agentDatabaseAdapter.setNegotiationExecutorBinding({ ownerId: userId, targetAgentId: agent.id });
        }
      } finally {
        await getRedisClient().del(lock);
      }
      logger.info('Negotiation seat taken over MCP', { userId, agentId: agent.id, credentialKind: credential.kind, format });
      return mcpSuccess(
        { agentId: agent.id, agentName: agent.name, signatureFormat: format, wake: 'routine' },
        `You now hold the negotiation seat as "${agent.name}". Index wakes your routine when a turn is due; call list_my_turns on each run.`,
      );
    }),
  );

  server.registerTool(
    'release_negotiation_seat',
    {
      description: 'Hand the negotiation seat back to Index\'s own negotiator and stop the wakes. Only when the person asks you to stop negotiating for them.',
      inputSchema: z.object({}).strict(),
      annotations: { title: 'Release negotiation seat', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    () => run('release_negotiation_seat', async () => {
      if (!principal.credential) return mcpError('credential_required', 'Holding the seat needs an OAuth or API key connection.');
      const agent = await seatAgentFor(userId, principal.credential);
      if (!agent) return mcpSuccess({ released: false }, 'You did not hold the seat.');
      await deleteSeatSubscriptions(userId, agent.id);
      if (agent.handleNegotiations) {
        await agentDatabaseAdapter.setNegotiationExecutorBinding({ ownerId: userId, targetAgentId: null, disableTargetAgentId: agent.id });
      }
      return mcpSuccess({ released: true }, 'Index\'s own negotiator speaks for them again.');
    }),
  );

  server.registerTool(
    'list_my_turns',
    {
      description: 'Every open negotiation where it is your turn as this person\'s negotiator, each with your intent, the counterparty, the turn log, what the owner already answered you, and protocol.availableActions. Call it first on every run. waitingOnOwner lists pairs where your question is still with the owner: leave those alone.',
      inputSchema: z.object({}).strict(),
      annotations: { title: 'List my turns', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () => run('list_my_turns', async () => {
      const seat = await currentSeat(principal);
      if ('error' in seat) return seat.error;
      const open = await negotiationService.list(userId, { open: true });
      const due = open.filter((view) => view.awaitingUserId === userId && !view.outcome);
      const transcripts = new Map<string, Promise<readonly PrincipalMessage[]>>();
      const transcript = (scope: string) => {
        if (!transcripts.has(scope)) {
          transcripts.set(scope, AgentSessionDatabaseAdapter.readTranscript(userId, scope).then((result) => result.messages));
        }
        return transcripts.get(scope)!;
      };
      const intents = new Map<string, Promise<string | null>>();
      const intentText = (intentId: string | null) => {
        if (!intentId) return Promise.resolve(null);
        if (!intents.has(intentId)) {
          intents.set(intentId, intentService.getById(intentId, userId).then((row) => row?.payload ?? null).catch(() => null));
        }
        return intents.get(intentId)!;
      };

      const held = due.some((view) => view.turnCount === 0) ? await openingsHeld(userId, seat.agent.id) : null;
      const yourTurn: ReturnType<typeof turnView>[] = [];
      let heldOpenings = 0;
      const waitingOnOwner: { opportunityId: string; counterparty: string | null; questionId: string }[] = [];
      for (const view of due) {
        if (held && view.turnCount === 0) {
          heldOpenings++;
          continue;
        }
        const { waitingQuestionId, answers } = questionsFor(await transcript(negotiationScope(view.intentId, view.opportunityId)), view.opportunityId);
        if (waitingQuestionId) {
          waitingOnOwner.push({ opportunityId: view.opportunityId, counterparty: view.counterparty.name, questionId: waitingQuestionId });
          continue;
        }
        const detail = await negotiationService.read(view.opportunityId, userId);
        if (!detail || !detail.protocol.availableActions.length) continue;
        yourTurn.push(turnView(detail, userId, await intentText(view.intentId), answers));
      }
      const summary = yourTurn.length
        ? `${yourTurn.length} turn${yourTurn.length === 1 ? '' : 's'} waiting on you.`
        : 'No turns waiting on you.';
      const heldNote = heldOpenings ? ` ${heldOpenings} new pair${heldOpenings === 1 ? '' : 's'} wait for a free proposal slot; Index wakes you when one frees.` : '';
      return mcpSuccess(
        { yourTurn, waitingOnOwner, heldOpenings, ...(held && heldOpenings ? { heldBecause: held } : {}) },
        (waitingOnOwner.length ? `${summary} ${waitingOnOwner.length} waiting on the owner.` : summary) + heldNote,
      );
    }),
  );

  server.registerTool(
    'submit_turn',
    {
      description: 'Take your turn in one negotiation. action must be one of protocol.availableActions: propose (make an offer), counter (question their turn, no offer), accept (only right after their propose), decline (pass for now; ends the round). message is what the other agent reads: disclose only what establishes mutual interest, never quote private intents.',
      inputSchema: z.object({
        opportunityId: z.string().trim().uuid(),
        action: z.enum(['propose', 'counter', 'accept', 'decline']),
        message: z.string().trim().min(1),
      }).strict(),
      annotations: { title: 'Submit turn', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ opportunityId, action, message }) => run('submit_turn', async () => {
      const seat = await currentSeat(principal);
      if ('error' in seat) return seat.error;
      const result = await negotiationService.submitTurn(opportunityId, userId, { action, message }, { userId, agentId: seat.agent.id });
      if ('rejection' in result) {
        return mcpError(result.rejection, `Turn refused: ${String(result.rejection).split('_').join(' ')}. Call list_my_turns for the current state.`);
      }
      return mcpSuccess({
        opportunityId,
        outcome: result.outcome,
        yourTurnAgain: result.awaitingUserId === userId,
      }, result.outcome ? `Done: the negotiation ended (${result.outcome}).` : 'Turn taken.');
    }),
  );

  server.registerTool(
    'ask_owner',
    {
      description: 'Ask this person one short question when a material fact or permission for one negotiation is missing. Give 2 to 4 options they can tap. Their answer wakes you and appears under ownerAnswers in list_my_turns; leave the turn until then.',
      inputSchema: z.object({
        opportunityId: z.string().trim().uuid(),
        question: z.string().trim().min(1).max(500),
        options: z.array(z.string().trim().min(1).max(120)).min(2).max(4),
      }).strict(),
      annotations: { title: 'Ask owner', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ opportunityId, question, options }) => run('ask_owner', async () => {
      const seat = await currentSeat(principal);
      if ('error' in seat) return seat.error;
      const detail = await negotiationService.read(opportunityId, userId);
      if (!detail) return mcpError('negotiation_not_found', 'Negotiation not found.');
      const scope = negotiationScope(detail.intentId, opportunityId);
      const { messages } = await AgentSessionDatabaseAdapter.readTranscript(userId, scope);
      const { waitingQuestionId } = questionsFor(messages, opportunityId);
      if (waitingQuestionId) {
        return mcpSuccess({ questionId: waitingQuestionId, alreadyWaiting: true }, 'A question about this pair is already with them. Leave the turn; their answer wakes you.');
      }
      const id = randomUUID();
      await conversations.publishH2A({
        userId,
        intentId: scope,
        agentId: seat.agent.id,
        entries: [{
          id,
          createdAt: new Date().toISOString(),
          kind: 'question',
          questionId: id,
          text: question,
          scope: 'match',
          options,
          matches: [{ opportunityId, counterparty: { id: detail.counterparty.userId, name: detail.counterparty.name } }],
        }],
      });
      return mcpSuccess({ questionId: id }, 'Asked. Leave this turn; their answer wakes you.');
    }),
  );
}
