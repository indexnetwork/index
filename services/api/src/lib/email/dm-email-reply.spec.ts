import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { replyText } from './inbound-email';
import { dmReplyAddress, readReplyAddress, replyAddress, REPLY_ADDRESS_DAYS } from './reply-address';
import { newMessageTemplate } from './templates/new-message.template';

const USER_ID = '11111111-2222-4333-8444-555555555555';
const CONV_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NOW = new Date('2026-12-17T12:00:00Z');

describe('reply-address', () => {
  const prevDomain = process.env.EMAIL_REPLY_DOMAIN;
  const prevSecret = process.env.BETTER_AUTH_SECRET;

  beforeEach(() => {
    process.env.EMAIL_REPLY_DOMAIN = 'reply.example.test';
    process.env.BETTER_AUTH_SECRET = 'test-secret-for-unit-tests';
  });

  afterEach(() => {
    if (prevDomain === undefined) delete process.env.EMAIL_REPLY_DOMAIN;
    else process.env.EMAIL_REPLY_DOMAIN = prevDomain;
    if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevSecret;
  });

  test('round-trips agent reply addresses', () => {
    const addr = replyAddress(USER_ID, NOW);
    expect(addr).not.toBeNull();
    expect(readReplyAddress(addr!, NOW)).toEqual({ ok: true, kind: 'agent', userId: USER_ID });
  });

  test('round-trips DM reply addresses within RFC 5321 local-part limit', () => {
    for (const [uid, cid] of [
      [USER_ID, CONV_ID],
      ['00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000'],
      ['ffffffff-ffff-ffff-ffff-ffffffffffff', 'ffffffff-ffff-ffff-ffff-ffffffffffff'],
    ]) {
      const addr = dmReplyAddress(uid, cid, NOW);
      expect(addr).not.toBeNull();
      const local = addr!.split('@')[0];
      expect(local.length).toBeLessThanOrEqual(64);
      expect(readReplyAddress(`"Test" <${addr!.toUpperCase()}>`, NOW)).toEqual({
        ok: true,
        kind: 'dm',
        userId: uid,
        conversationId: cid,
      });
    }
  });

  test('rejects tampered, overflowing, expired, and foreign DM addresses', () => {
    const addr = dmReplyAddress(USER_ID, CONV_ID, NOW)!;
    const [local, domain] = addr.split('@');
    const flipped = `${local.slice(0, -1)}${local.endsWith('0') ? '1' : '0'}@${domain}`;
    expect(readReplyAddress(flipped, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(readReplyAddress(`m-${'z'.repeat(61)}@${domain}`, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
    const expired = new Date(NOW.getTime() + (REPLY_ADDRESS_DAYS + 2) * 24 * 60 * 60 * 1000);
    expect(readReplyAddress(addr, expired)).toEqual({ ok: false, reason: 'expired' });
    expect(readReplyAddress('hello@index.network', NOW)).toEqual({ ok: false, reason: 'not_ours' });
  });

  test('returns null when EMAIL_REPLY_DOMAIN is unset', () => {
    delete process.env.EMAIL_REPLY_DOMAIN;
    expect(dmReplyAddress(USER_ID, CONV_ID, NOW)).toBeNull();
  });
});

describe('replyText quote stripping', () => {
  test('strips English single-line and wrapped attribution headers', () => {
    const single = replyText({
      text: 'Sounds good!\n\nOn Thu, Dec 17, 2026 at 10:16 AM Alice via Index <updates@agent.index.network> wrote:\n> Hello',
      html: null,
    });
    expect(single).toBe('Sounds good!');

    const wrapped = replyText({
      text: 'Count me in.\n\nOn Thu, Dec 17, 2026 at 10:16 AM Alice via Index\n<updates@agent.index.network> wrote:\n> Hello',
      html: null,
    });
    expect(wrapped).toBe('Count me in.');
  });

  test('strips Traditional and Simplified Chinese attribution lines', () => {
    const traditional = replyText({
      text: 'Hey Alice, nice to meet you.\n\nAlice via Index <updates@agent.index.network> 於 2026年12月18日週五 上午10:16寫道：\n\n> Alice wrote to you, Bob.',
      html: null,
    });
    expect(traditional).toBe('Hey Alice, nice to meet you.');

    const simplified = replyText({
      text: 'Great to connect!\n\nAlice via Index <updates@agent.index.network> 于 2026年12月18日周五 上午10:16写道：\n> Hello',
      html: null,
    });
    expect(simplified).toBe('Great to connect!');
  });

  test('strips European and generic <email>: attribution before quoted lines', () => {
    const french = replyText({
      text: 'Merci!\n\nLe ven. 18 déc. 2026 à 10:16, Alice <updates@agent.index.network> a écrit :\n> Salut',
      html: null,
    });
    expect(french).toBe('Merci!');

    const japanese = replyText({
      text: '了解です！\n\n2026年12月18日(金) 10:16 Alice <updates@agent.index.network>:\n> こんにちは',
      html: null,
    });
    expect(japanese).toBe('了解です！');
  });

  test('does not strip normal lines containing an address when not followed by quotes', () => {
    const normal = replyText({
      text: 'Reach me at <bob@example.com>:\nTuesday works best.',
      html: null,
    });
    expect(normal).toBe('Reach me at <bob@example.com>:\nTuesday works best.');
  });
});

describe('newMessageTemplate', () => {
  test('mentions email reply only when replyable is true', () => {
    const base = {
      recipientName: 'Bob Smith',
      messages: [{ senderName: 'Alice', text: 'Hey Bob!' }],
      url: 'https://index.network/u/alice/chat',
      settingsUrl: 'https://index.network/settings/notifications',
    };
    const nonReplyable = newMessageTemplate(base);
    expect(nonReplyable.html).not.toContain('reply to this email');
    expect(nonReplyable.text).not.toContain('Reply to this email');

    const replyable = newMessageTemplate({ ...base, replyable: true });
    expect(replyable.html).toContain('or reply to this email.');
    expect(replyable.text).toContain('Reply to this email, or open the chat:');
  });
});

describe('EmailReplyService DM routing', () => {
  const prevDomain = process.env.EMAIL_REPLY_DOMAIN;
  const prevSecret = process.env.BETTER_AUTH_SECRET;
  const prevResend = process.env.RESEND_API_KEY;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.EMAIL_REPLY_DOMAIN = 'reply.example.test';
    process.env.BETTER_AUTH_SECRET = 'test-secret-for-unit-tests';
    process.env.RESEND_API_KEY = 're_test_key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (prevDomain === undefined) delete process.env.EMAIL_REPLY_DOMAIN;
    else process.env.EMAIL_REPLY_DOMAIN = prevDomain;
    if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevSecret;
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
  });

  test('posts a verified DM reply into the conversation and marks it read', async () => {
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    const fakeRedis = {
      set: async (key: string) => (seen.has(key) ? null : (seen.add(key), 'OK')),
      del: async (key: string) => (seen.delete(key) ? 1 : 0),
      incr: async (key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      },
      expire: async () => 1,
    };
    const forwarded: unknown[] = [];

    mock.module('../../adapters/cache.adapter', () => ({ getRedisClient: () => fakeRedis }));
    mock.module('../../adapters/database.adapter', () => ({
      userDatabaseAdapter: {
        findById: async (id: string) => (
          id === USER_ID ? { id: USER_ID, name: 'Bob', email: 'bob@example.com', deletedAt: null } : null
        ),
      },
    }));
    mock.module('../../services/conversation.service', () => ({ ConversationService: class {} }));
    mock.module('../personal-agent/turn', () => ({ MAX_TURN_TEXT: 4000, takePersonalTurn: async () => ({ ok: true, text: '' }) }));
    mock.module('./transport.helper', () => ({
      executeSendEmail: async (opts: unknown) => {
        forwarded.push(opts);
        return { data: { id: 'fwd' }, error: null };
      },
    }));

    const { EmailReplyService } = await import('./email-reply');
    const addr = dmReplyAddress(USER_ID, CONV_ID)!;

    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'email-1',
      from: 'Bob <bob@example.com>',
      to: [addr],
      cc: [],
      subject: 'Re: Alice sent you a message',
      text: 'Hey Alice, happy to chat!\n\nAlice via Index <updates@agent.index.network> 於 2026年12月18日週五 上午10:16寫道：\n> Alice wrote to you, Bob.',
      html: null,
      headers: {},
      message_id: '<msg-1@example.com>',
      authentication: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
    }), { status: 200 })) as unknown as typeof fetch;

    const sendMessage = mock(async () => ({ id: 'm1' }));
    const markConversationRead = mock(async () => {});
    const isAgentDm = mock(async () => false);
    const service = new EmailReplyService({ isAgentDm, sendMessage, markConversationRead } as never);

    const outcome = await service.receive({
      emailId: 'email-1',
      from: 'bob@example.com',
      to: [addr],
      cc: [],
      subject: 'Re: Alice sent you a message',
    });

    expect(outcome).toBe('accepted');
    expect(sendMessage).toHaveBeenCalledWith(
      CONV_ID,
      USER_ID,
      'user',
      [{ kind: 'text', text: 'Hey Alice, happy to chat!' }],
      { metadata: { via: 'email' } },
    );
    expect(markConversationRead).toHaveBeenCalledWith(USER_ID, CONV_ID);

    // Agent DM address is refused and forwarded to team inbox
    const agentDmService = new EmailReplyService({
      isAgentDm: mock(async () => true),
      sendMessage: mock(async () => ({ id: 'm2' })),
      markConversationRead: mock(async () => {}),
    } as never);
    const agentDmOutcome = await agentDmService.receive({
      emailId: 'email-2',
      from: 'bob@example.com',
      to: [addr],
      cc: [],
      subject: 'Re: Alice sent you a message',
    });
    expect(agentDmOutcome).toBe('to_team');
    expect(forwarded.length).toBe(1);

    // Non-participant forwards to team inbox instead of crashing
    const forbiddenService = new EmailReplyService({
      isAgentDm: mock(async () => false),
      sendMessage: mock(async () => { throw new Error('Forbidden: not a participant in this conversation'); }),
      markConversationRead: mock(async () => {}),
    } as never);
    const forbiddenOutcome = await forbiddenService.receive({
      emailId: 'email-3',
      from: 'bob@example.com',
      to: [addr],
      cc: [],
      subject: 'Re: Alice sent you a message',
    });
    expect(forbiddenOutcome).toBe('to_team');
    expect(forwarded.length).toBe(2);

    // Transient DB error clears seenKey and rethrows so webhook retries
    const failingService = new EmailReplyService({
      isAgentDm: mock(async () => false),
      sendMessage: mock(async () => { throw new Error('connection reset'); }),
      markConversationRead: mock(async () => {}),
    } as never);
    await expect(failingService.receive({
      emailId: 'email-4',
      from: 'bob@example.com',
      to: [addr],
      cc: [],
      subject: 'Re: Alice sent you a message',
    })).rejects.toThrow('connection reset');
    expect(seen.has('email-reply:seen:email-4')).toBe(false);
  });
});
