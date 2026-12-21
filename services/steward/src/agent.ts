import { Agent } from '@mastra/core/agent';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';

import { env } from './env';
import { IndexClient, type ChatMessage } from './index-client';
import type { StewardHandler } from './intake';
import { remember } from './memory';
import type { Registration } from './registrations';
import { classifyAnswer, clearPendingQuestion, confirmRemoval, fromSteward, getPendingQuestion, isOwnerOrAdmin, loadPeople, stewardTools, textOf, type Person, type TurnContext } from './tools';

/** Recent chat messages the agent reads each turn. Nothing of the chat is kept in steward storage. */
const HISTORY = 30;
/** Tool-call rounds per turn. */
const MAX_STEPS = 6;

const openrouter = createOpenRouter({
  apiKey: env.OPENROUTER_API_KEY,
  headers: { 'HTTP-Referer': 'https://index.network/steward', 'X-Title': 'Index Network Steward' },
});

const INSTRUCTIONS = [
  'You are the steward of an invite-only network on Index. You talk with its owners in a private chat.',
  'You let people in when they would meet someone here, waitlist them when not yet, and keep out obvious spam. Owners ask you about it and correct you.',
  '',
  'What you can see: join requests, applicants\' public intents, trial-match results, and your own notes.',
  'You see nothing about what members do here: no messages, no intros, no activity. If asked how a member behaves or what they did, say plainly that you can\'t see that.',
  '',
  'Names: owners name people. Use findPeople to get their userId. If several people match, ask which one; if none, say so.',
  'Why someone is in, or waits: use recallNotes for that person and the join request\'s reason. Never use their intents or anything they did as the reason.',
  'Undo: "undo that" means your latest decision line in the chat; each one names the person. Call undoDecision. "Nothing to undo." is a normal answer; say it plainly.',
  'Removing: only when an owner asks you to remove someone. Never suggest removing anyone yourself. Call askToRemove once; it posts the question, so write nothing else.',
  'Never ask the owners yes/no questions yourself. The only yes/no question you ever ask is the one askToRemove posts. If you need something, ask an open question ("Which one?").',
  'Never call removeMember unless the owner has just answered yes to your question about that person.',
  'When an owner tells you a decision about someone by name (keep them, let them in, keep them out), call recordOwnerDecision with a short why. If they did not name the person, ask who.',
  '',
  'Style: plain and short, one or two sentences. No scores, no matching details. Never say "block" or "blocked"; say "kept out". No sales talk.',
].join('\n');

/**
 * The owner chat agent. No memory: each turn it reads the recent chat from
 * the API, so the chat is never copied into steward storage. Not registered
 * on the Mastra instance, so nothing of a run is persisted. Tools come per
 * turn ({@link stewardTools}), bound to the network's client and the handler's signal.
 */
export const stewardAgent = new Agent({
  id: 'steward',
  name: 'Network steward',
  instructions: INSTRUCTIONS,
  model: openrouter.chat(env.STEWARD_MODEL, { reasoning: { effort: 'low', exclude: true } }),
});

/** A chat message as the model reads it; the steward's decision lines name the person they are about. */
function modelMessage(message: ChatMessage, reg: Registration, people: Map<string, Person>): { role: 'user' | 'assistant'; content: string } | null {
  const text = textOf(message);
  if (!text) return null;
  if (!fromSteward(message, reg)) return { role: 'user', content: text };
  const userId = typeof message.metadata?.userId === 'string' ? message.metadata.userId : null;
  if (!userId) return { role: 'assistant', content: text };
  const name = people.get(userId)?.name;
  return { role: 'assistant', content: `${text} [about ${name ? `${name}, ` : ''}userId ${userId}]` };
}

/**
 * Handler for `network.steward_message`: answer a current owner's (or
 * admin's) message in the steward chat. The steward's own messages, and
 * anyone who is no longer an owner or admin, are ignored. Replays are
 * harmless: a message already answered, or followed by a newer owner message
 * (whose own event answers both), is skipped.
 *
 * An open removal question is settled here, without the model: only a plain
 * yes that directly answers it removes ({@link confirmRemoval}); any other
 * reply clears it, so the owner has to ask again.
 */
export const onStewardMessage: StewardHandler = async (reg, e, signal) => {
  const messageId = e.data.messageId;
  if (typeof messageId !== 'string' || !messageId) return;
  const client = new IndexClient(reg.networkId, reg.apiKey);

  const recent = await client.chatMessages(undefined, signal);
  const index = recent.findIndex((message) => message.id === messageId);
  if (index === -1) return; // gone, or long since followed by others
  const message = recent[index]!;
  if (fromSteward(message, reg)) return;
  // Answered already, or a newer owner message carries the turn. The steward's own
  // decision lines (from the door or a recheck) landing in between are not answers.
  if (recent.slice(index + 1).some((later) => !fromSteward(later, reg) || later.metadata?.kind !== 'decision')) return;

  const { networkTitle, people } = await loadPeople(client, signal);
  // Someone demoted (or gone) may still sit in the chat for a moment: they direct nothing.
  if (!isOwnerOrAdmin(people, message.senderId)) return;

  const chat = recent.slice(0, index + 1);
  const ctx: TurnContext = { reg, client, signal, trigger: message, chat, networkTitle, people, posted: false };
  const reply = { kind: 'reply', replyTo: messageId };

  // Settle an open removal question: this message is the only chance to answer it.
  let dropped: string | null = null;
  const pending = await getPendingQuestion(reg.networkId);
  if (pending) {
    const name = people.get(pending.memberId)?.name;
    const answer = classifyAnswer(textOf(message));
    if (answer === 'yes') {
      const result = await confirmRemoval(ctx, pending.memberId);
      if (signal.aborted) return;
      const done = name ? `Done. ${name} is out of ${networkTitle}.` : `Done. They're out of ${networkTitle}.`;
      await client.postChat(result.ok ? done : result.message, reply, signal);
      return;
    }
    if (signal.aborted) return;
    await clearPendingQuestion(reg.networkId, pending.askedMessageId);
    if (answer === 'no') {
      await remember(reg.networkId, pending.memberId, 'Owner kept them in when asked about removing them.', {
        facts: { ownerDecision: { decision: 'keep', why: 'said no to removing', source: messageId } },
        signal,
      });
      if (signal.aborted) return;
      await client.postChat(name ? `Okay, ${name} stays.` : 'Okay, they stay.', reply, signal);
      return;
    }
    dropped = name ?? 'that member';
  }

  const history = chat
    .slice(-HISTORY)
    .map((m) => modelMessage(m, reg, people))
    .filter((m): m is NonNullable<typeof m> => m !== null);
  const context = [
    `This network is "${networkTitle}".`,
    dropped ? `Your question about removing ${dropped} is closed: the owner answered with something other than yes. Nothing was removed; they would have to ask again.` : '',
  ].filter(Boolean).join(' ');

  const result = await stewardAgent.generate([{ role: 'system', content: context }, ...history], {
    toolsets: { steward: stewardTools(ctx) },
    maxSteps: MAX_STEPS,
    abortSignal: signal,
  });
  if (signal.aborted || ctx.posted) return; // the question a tool posted is the reply
  const text = result.text.trim();
  if (!text) return;
  await client.postChat(text, reply, signal);
};
