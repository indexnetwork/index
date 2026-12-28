import { getRedisClient } from '../../adapters/cache.adapter';
import { userDatabaseAdapter } from '../../adapters/database.adapter';
import { ConversationService } from '../../services/conversation.service';
import { escapeHtml } from '../escapeHtml';
import { log } from '../log';
import { MAX_TURN_TEXT, queueEmailTurn, type TurnEmail } from '../personal-agent/turn';

import { bareAddress, fetchReceivedEmail, isAutomatedReply, replyText, senderAuthenticated, type ReceivedEmail, type ReceivedEmailEvent } from './inbound-email';
import { readReplyAddress, replyAddress } from './reply-address';
import { agentReplyTemplate } from './templates';
import { executeSendEmail } from './transport.helper';

const logger = log.lib.from('email/email-reply');

const WEB_APP_URL = (process.env.WEB_APP_URL ?? 'https://index.network').replace(/\/+$/, '');
const TEAM_INBOX = 'hello@index.network';
const AGENT_FROM = 'Your agent <updates@agent.index.network>';
/** A received email is handled once, however often Resend delivers the event. */
const SEEN_TTL_SEC = 7 * 24 * 60 * 60;
/** Replies one owner can send their agent in an hour; past this they wait, so a mail loop can't run up model calls. */
const MAX_PER_HOUR = 20;

export type ReplyOutcome =
  | 'not_ours'
  | 'duplicate'
  | 'to_team'
  | 'automated'
  | 'empty'
  | 'rate_limited'
  | 'accepted';

/**
 * Inbound email replies:
 * - Replies to a morning brief or agent email go into the owner's personal
 *   agent chat and are answered by email in the same thread.
 * - Replies to a DM notification email are posted directly into that DM
 *   conversation as the recipient's message.
 *
 * A reply is taken only when its address is signed for the owner and not
 * expired, it comes from the owner's account email, and the receiving server
 * authenticated that sender. Anything else goes to the team inbox, as every
 * reply did before.
 */
export class EmailReplyService {
  constructor(private readonly conversations = new ConversationService()) {}

  /**
   * Check a received email and route a verified owner reply to their agent or DM.
   *
   * @param event - The `email.received` webhook's metadata.
   * @returns What was done with it.
   * @throws When the email can't be read from Resend or a DM write fails transiently, so the webhook is retried.
   */
  async receive(event: ReceivedEmailEvent): Promise<ReplyOutcome> {
    const addressed = [...event.to, ...event.cc].map((address) => readReplyAddress(address));
    const mine = addressed.find((read) => read.ok) ?? addressed.find((read) => !read.ok && read.reason !== 'not_ours');
    if (!mine) return 'not_ours';

    const redis = getRedisClient();
    const seenKey = `email-reply:seen:${event.emailId}`;
    if ((await redis.set(seenKey, '1', 'EX', SEEN_TTL_SEC, 'NX')) !== 'OK') return 'duplicate';

    let email: ReceivedEmail;
    try {
      email = await fetchReceivedEmail(event.emailId);
    } catch (error) {
      await redis.del(seenKey);
      throw error;
    }

    if (!mine.ok) return this.toTeam(email, mine.reason === 'expired' ? 'reply address expired' : 'reply address not signed');

    const user = await userDatabaseAdapter.findById(mine.userId);
    if (!user || user.deletedAt) return this.toTeam(email, 'no such account');
    if (bareAddress(email.from || event.from) !== user.email.trim().toLowerCase()) return this.toTeam(email, 'sent from an address other than the account email');
    if (!senderAuthenticated(email)) return this.toTeam(email, 'sender not authenticated');
    if (isAutomatedReply({ headers: email.headers, subject: email.subject || event.subject })) return 'automated';

    const text = replyText(email).slice(0, MAX_TURN_TEXT).trim();
    if (!text) return 'empty';
    // A real reply from the account's own address is the member acting.
    if (process.env.NODE_ENV !== 'test') {
      void import('../../adapters/dormancy.database.adapter').then(({ noteActivity }) => noteActivity(user.id)).catch(() => undefined);
    }

    const hourKey = `email-reply:count:${user.id}:${Math.floor(Date.now() / 3_600_000)}`;
    const count = await redis.incr(hourKey);
    if (count === 1) await redis.expire(hourKey, 3600);
    if (count > MAX_PER_HOUR) {
      logger.warn('Email replies over the hourly limit', { userId: user.id, count });
      return 'rate_limited';
    }

    if (mine.kind === 'dm') {
      return this.deliverDm(user.id, mine.conversationId, email, text, seenKey);
    }

    void this.answer({ id: user.id, name: user.name, email: user.email }, email, text).catch((error: unknown) => {
      logger.error('Email reply turn failed', { userId: user.id, emailId: email.id, error: error instanceof Error ? error.message : String(error) });
    });
    return 'accepted';
  }

  /** Post the recipient's email reply into their DM conversation and mark the thread read. */
  private async deliverDm(
    userId: string,
    conversationId: string,
    email: ReceivedEmail,
    text: string,
    seenKey: string,
  ): Promise<ReplyOutcome> {
    try {
      if (await this.conversations.isAgentDm(conversationId)) {
        return this.toTeam(email, 'conversation is not a direct message');
      }
      const message = await this.conversations.sendMessage(conversationId, userId, 'user', [{ kind: 'text', text }], {
        metadata: { via: 'email' },
      });
      // A reply to a steward email is an owner talking to the steward, as in the steward tab.
      const messageId = (message as { id: string }).id;
      void import('../steward/steward-events').then(({ publishStewardMessage }) => publishStewardMessage(conversationId, messageId)).catch(() => undefined);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Forbidden')) {
        return this.toTeam(email, 'not a participant in the conversation');
      }
      await getRedisClient().del(seenKey).catch(() => {});
      throw error;
    }
    await this.conversations.markConversationRead(userId, conversationId).catch((error: unknown) => {
      logger.warn('Marking DM read after email reply failed', {
        userId,
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return 'accepted';
  }

  /** Queue the owner's turn; its task emails the agent's answer back in the same thread. */
  private async answer(owner: { id: string; name: string; email: string }, email: ReceivedEmail, text: string): Promise<void> {
    const references = [email.headers.references, email.messageId].filter(Boolean).join(' ').trim();
    await queueEmailTurn(this.conversations, {
      userId: owner.id,
      userName: owner.name,
      text,
      email: {
        to: owner.email,
        subject: email.subject,
        ...(email.messageId ? { messageId: email.messageId } : {}),
        ...(references ? { references } : {}),
      },
    });
  }

  /** Pass a reply the agent won't take to the team inbox, where every reply went before. */
  private async toTeam(email: ReceivedEmail, reason: string): Promise<ReplyOutcome> {
    logger.info('Email reply passed to the team inbox', { emailId: email.id, reason });
    const body = email.text?.trim() || '(no text part)';
    // The email is already marked handled, so a failed forward is logged, not retried; Resend keeps the original.
    await executeSendEmail({
      to: TEAM_INBOX,
      subject: `Fwd: ${email.subject || '(no subject)'}`.replace(/[\r\n]+/g, ' '),
      text: [`Not handled by the agent: ${reason}.`, `From: ${email.from}`, `To: ${email.to.join(', ')}`, '', body].join('\n'),
      html: `<p>Not handled by the agent: ${escapeHtml(reason)}.<br />From: ${escapeHtml(email.from)}<br />To: ${escapeHtml(email.to.join(', '))}</p><pre style="white-space: pre-wrap;">${escapeHtml(body)}</pre>`,
      ...(email.from ? { replyTo: bareAddress(email.from) } : {}),
    }).catch((error: unknown) => {
      logger.error('Forwarding a reply to the team inbox failed', { emailId: email.id, error: error instanceof Error ? error.message : String(error) });
    });
    return 'to_team';
  }
}

export const emailReplyService = new EmailReplyService();

/**
 * Email the agent's answer to an emailed message, in the same thread.
 *
 * @param userId - The owner.
 * @param email - Where the owner wrote from, and the thread to answer in.
 * @param text - The agent's answer.
 */
export async function emailAgentAnswer(userId: string, email: TurnEmail, text: string): Promise<void> {
  const reply = agentReplyTemplate({ text, subject: email.subject, chatUrl: WEB_APP_URL });
  await executeSendEmail({
    to: email.to,
    from: AGENT_FROM,
    replyTo: replyAddress(userId) ?? undefined,
    kind: 'agent_reply',
    userId,
    ...reply,
    headers: {
      ...(email.messageId ? { 'In-Reply-To': email.messageId } : {}),
      ...(email.references ? { References: email.references } : {}),
    },
  });
}
