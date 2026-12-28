import { and, eq, isNull, ne, sql } from 'drizzle-orm/sql';

import { getRedisClient } from '../../adapters/cache.adapter';
import db from '../drizzle/drizzle';
import { log } from '../log';
import * as schema from '../../schemas/database.schema';

import { dmReplyAddress } from './reply-address';
import { newMessageTemplate } from './templates/new-message.template';
import { networkStewardChatTemplate, type StewardChatItem } from './templates/network-steward-chat.template';
import { describeStewardMessages } from '../steward/steward-chat-about';
import { stewardDatabaseAdapter } from '../../adapters/steward.database.adapter';
import { executeSendEmail } from './transport.helper';

const logger = log.job.from('MessageEmail');

const DUE_KEY = 'message-email:due';
const QUIET_MS = 60_000;
const TICK_MS = 10_000;
const APP_URL = (process.env.WEB_APP_URL ?? 'https://index.network').replace(/\/+$/, '');

/** Claim only while the score is still due, so a newer message keeps the wait. */
const CLAIM = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score or tonumber(score) > tonumber(ARGV[2]) then return 0 end
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

interface UnreadMessage {
  text: string | null;
  senderName: string | null;
  senderId: string | null;
  role: string | null;
  metadata: Record<string, unknown> | null;
}

interface DueMessage {
  email: string;
  name: string;
  off: boolean;
  stewardOff: boolean;
  messages: UnreadMessage[] | string | null;
}

/**
 * Push each other person's email to one minute after this message.
 * A later message in the same conversation overwrites the due time.
 */
export async function queueMessageEmails(conversationId: string, senderId: string): Promise<void> {
  const recipients = await db
    .select({ id: schema.conversationParticipants.participantId })
    .from(schema.conversationParticipants)
    .where(and(
      eq(schema.conversationParticipants.conversationId, conversationId),
      eq(schema.conversationParticipants.participantType, 'user'),
      ne(schema.conversationParticipants.participantId, senderId),
    ));
  if (!recipients.length) return;
  const due = Date.now() + QUIET_MS;
  const pipeline = getRedisClient().pipeline();
  for (const recipient of recipients) pipeline.zadd(DUE_KEY, due, `${recipient.id}:${conversationId}`);
  await pipeline.exec();
}

async function dueMessage(recipientId: string, conversationId: string): Promise<DueMessage | null> {
  const [row] = await db.execute(sql`
    SELECT u.email, u.name,
      EXISTS (
        SELECT 1 FROM ${schema.userNotificationSettings} s
        WHERE s.user_id = u.id AND s.preferences->>'messages' = 'false'
      ) AS off,
      EXISTS (
        SELECT 1 FROM ${schema.userNotificationSettings} s
        WHERE s.user_id = u.id AND s.preferences->>'steward' = 'false'
      ) AS "stewardOff",
      unread.messages
    FROM ${schema.users} u
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
        'text', m.parts->0->>'text',
        'senderName', sender.name,
        'senderId', m.sender_id,
        'role', m.role,
        'metadata', m.metadata
      ) ORDER BY m.created_at) AS messages
      FROM ${schema.messages} m
      INNER JOIN ${schema.conversationParticipants} p
        ON p.conversation_id = m.conversation_id AND p.participant_id = u.id
      LEFT JOIN ${schema.users} sender ON sender.id = m.sender_id
      WHERE m.conversation_id = ${conversationId}
        AND m.sender_id <> u.id
        AND NOT EXISTS (
          SELECT 1 FROM ${schema.users} shadow
          WHERE shadow.id = m.sender_id AND shadow.shadowbanned_at <= m.created_at
        )
        AND (p.last_read_at IS NULL OR m.created_at > p.last_read_at)
    ) unread ON true
    -- Only people on Index: someone who isn't (a contact Index made a profile of) hears through the introduction email, never a chat.
    WHERE u.id = ${recipientId} AND u.deleted_at IS NULL AND u.email_verified
  `) as unknown as DueMessage[];
  return row ?? null;
}

function unreadMessages(value: DueMessage['messages']): UnreadMessage[] {
  if (!value) return [];
  const parsed = typeof value === 'string' ? JSON.parse(value) as UnreadMessage[] : value;
  return Array.isArray(parsed) ? parsed : [];
}

function fromHeader(name: string): string {
  const safe = name.replace(/[\r\n<>"]/g, '').trim() || 'Someone';
  return `${safe} via Index <updates@agent.index.network>`;
}

async function sendDue(member: string): Promise<void> {
  const split = member.indexOf(':');
  if (split <= 0) return;
  const recipientId = member.slice(0, split);
  const conversationId = member.slice(split + 1);
  const due = await dueMessage(recipientId, conversationId);
  const messages = unreadMessages(due?.messages ?? null).filter((message) => message.text?.trim() && message.senderId);
  if (!due || !due.email || !messages.length) return;
  const steward = await stewardNetworkOf(conversationId);
  if (steward) {
    if (due.stewardOff !== true) await sendSteward(recipientId, conversationId, due, messages, steward);
    return;
  }
  if (due.off === true) return;
  const latest = messages[messages.length - 1];
  const senderName = latest.senderName?.trim() || 'Someone';
  const replyTo = dmReplyAddress(recipientId, conversationId) ?? undefined;
  const email = newMessageTemplate({
    recipientName: due.name,
    messages: messages.map((message) => ({ senderName: message.senderName?.trim() || 'Someone', text: message.text ?? '' })),
    url: `${APP_URL}/u/${encodeURIComponent(latest.senderId ?? '')}/chat`,
    settingsUrl: `${APP_URL}/settings/notifications`,
    replyable: replyTo !== undefined,
  });
  await executeSendEmail({ to: due.email, from: fromHeader(senderName), kind: 'message', userId: recipientId, replyTo, ...email });
}

/** The network whose steward chat this is, or null for any other conversation. */
async function stewardNetworkOf(conversationId: string): Promise<{ id: string; title: string; key: string | null } | null> {
  const [row] = await db
    .select({ id: schema.networks.id, title: schema.networks.title, key: schema.networks.key })
    .from(schema.networks)
    .where(and(
      isNull(schema.networks.deletedAt),
      sql`${schema.networks.permissions}->'steward'->>'conversationId' = ${conversationId}`,
    ))
    .limit(1);
  return row ?? null;
}

/** What is new in a steward chat, to an owner: the steward's decisions, and what was said. */
async function sendSteward(
  recipientId: string,
  conversationId: string,
  due: DueMessage,
  messages: UnreadMessage[],
  network: { id: string; title: string; key: string | null },
): Promise<void> {
  const described = await describeStewardMessages(messages, stewardDatabaseAdapter);
  const items: StewardChatItem[] = described.flatMap((message): StewardChatItem[] => {
    if (message.about) return [{ kind: 'decision', about: message.about }];
    // A decision line whose person is gone says nothing worth an email.
    if (message.metadata?.kind === 'decision') return [];
    const senderName = message.role === 'agent' ? 'steward' : message.senderName?.trim() || 'another owner';
    return [{ kind: 'words', senderName, text: message.text ?? '' }];
  });
  if (!items.length) return;
  const replyTo = dmReplyAddress(recipientId, conversationId) ?? undefined;
  const email = networkStewardChatTemplate({
    recipientName: due.name,
    recipientId,
    networkTitle: network.title,
    items,
    url: `${APP_URL}/${network.key ? encodeURIComponent(network.key) : `networks/${encodeURIComponent(network.id)}`}/steward`,
    appUrl: APP_URL,
    settingsUrl: `${APP_URL}/settings/notifications`,
    replyable: replyTo !== undefined,
  });
  await executeSendEmail({ to: due.email, from: fromHeader(`${network.title} steward`), kind: 'steward', userId: recipientId, replyTo, ...email });
}

let started = false;
let running = false;

async function tick(): Promise<void> {
  const redis = getRedisClient();
  const now = Date.now();
  const due = await redis.zrangebyscore(DUE_KEY, 0, now, 'LIMIT', 0, 100);
  for (const member of due) {
    const claimed = await redis.eval(CLAIM, 1, DUE_KEY, member, String(now));
    if (Number(claimed) !== 1) continue;
    try {
      await sendDue(member);
    } catch (error) {
      logger.error('Message email failed', {
        member,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Check every 10 seconds. A pass still running skips the next tick. */
export function startMessageEmails(): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (running) return;
    running = true;
    void tick().catch((error: unknown) => {
      logger.error('Message email pass failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      running = false;
    });
  }, TICK_MS).unref();
  logger.info('Message email scheduled (every 10 seconds, 1 minute after the last message)');
}
