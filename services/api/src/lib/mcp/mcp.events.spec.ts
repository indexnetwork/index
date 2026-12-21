import { describe, expect, test } from 'bun:test';

import { EventCoalescer, MCP_EVENT_CATALOG, isGrokWebhookUrl, matchesSubscription, toMcpEvent, type McpEvent, type McpEventDelivery, type McpEventSubscription } from './mcp.events';

const sampleSub = (overrides: Partial<McpEventSubscription> = {}): McpEventSubscription => ({
  id: 'sub_00000000000000000000000000000001',
  userId: 'user-1',
  credential: { kind: 'oauth', id: 'client-1' },
  name: 'question.pending',
  arguments: {},
  url: 'https://api2.cursor.sh/automations/webhook/11111111-2222-3333-4444-555555555555',
  secret: 'test_secret_at_least_16_chars',
  signatureFormat: 'stripe',
  coalesceMs: 30,
  ...overrides,
});

const sampleEvent = (n: number, name = 'question.pending'): McpEvent => ({
  eventId: `evt_sub_${n}`,
  name,
  timestamp: `2026-12-12T12:00:0${n}.000Z`,
  data: { questionId: `q-${n}`, intentId: 'intent-1' },
  cursor: null,
});

describe('question.pending MCP event', () => {
  test('maps intent-scoped question.pending frame to pointer payload', () => {
    expect(MCP_EVENT_CATALOG['question.pending']).toBeDefined();
    const mapped = toMcpEvent({
      type: 'question.pending',
      title: 'Question from your agent',
      body: 'Which city works best?',
      at: '2026-12-12T12:00:00.000Z',
      data: {
        intentId: '11111111-1111-1111-1111-111111111111',
        questionId: '22222222-2222-2222-2222-222222222222',
        scope: 'intent',
        opportunityId: null,
      },
    }, '1700000000000-0');

    expect(mapped).toEqual({
      name: 'question.pending',
      timestamp: '2026-12-12T12:00:00.000Z',
      data: {
        questionId: '22222222-2222-2222-2222-222222222222',
        intentId: '11111111-1111-1111-1111-111111111111',
        scope: 'intent',
        opportunityId: null,
        url: expect.stringMatching(/\/i\/11111111-1111-1111-1111-111111111111$/),
      },
      cursor: null,
    });
    expect(matchesSubscription(sampleSub({ arguments: { intentId: '11111111-1111-1111-1111-111111111111' } }), mapped!)).toBe(true);
    expect(matchesSubscription(sampleSub({ arguments: { intentId: 'other-intent' } }), mapped!)).toBe(false);
  });

  test('links opportunity-scoped introduction questions to /o/<id>', () => {
    const oppId = '33333333-3333-3333-3333-333333333333';
    const mapped = toMcpEvent({
      type: 'question.pending',
      at: '2026-12-12T12:00:00.000Z',
      data: {
        intentId: `opportunity:${oppId}`,
        questionId: '44444444-4444-4444-4444-444444444444',
        scope: 'match',
        opportunityId: oppId,
      },
    }, '1700000000000-0');

    expect(mapped?.data.url).toMatch(new RegExp(`/o/${oppId}$`));
  });
});

describe('isGrokWebhookUrl', () => {
  test('accepts exact Grok Bot automation webhook URLs', () => {
    expect(isGrokWebhookUrl('https://api2.cursor.sh/automations/webhook/11111111-2222-3333-4444-555555555555')).toBe(true);
  });

  test('rejects other hosts, schemes, ports, query strings, and paths', () => {
    expect(isGrokWebhookUrl('http://api2.cursor.sh/automations/webhook/11111111-2222-3333-4444-555555555555')).toBe(false);
    expect(isGrokWebhookUrl('https://example.com/automations/webhook/11111111-2222-3333-4444-555555555555')).toBe(false);
    expect(isGrokWebhookUrl('https://api2.cursor.sh:8443/automations/webhook/11111111-2222-3333-4444-555555555555')).toBe(false);
    expect(isGrokWebhookUrl('https://api2.cursor.sh/automations/webhook/11111111-2222-3333-4444-555555555555?x=1')).toBe(false);
    expect(isGrokWebhookUrl('https://api2.cursor.sh/automations/webhook/not-a-uuid')).toBe(false);
    expect(isGrokWebhookUrl('not-a-url')).toBe(false);
  });
});

describe('EventCoalescer', () => {
  test('delivers a lone event unwrapped after its window', async () => {
    const delivered: McpEventDelivery[] = [];
    const coalescer = new EventCoalescer(async (_sub, payload) => {
      delivered.push(payload);
    });
    const sub = sampleSub({ coalesceMs: 20 });
    const ev = sampleEvent(1);
    coalescer.enqueue(sub, ev);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(delivered).toEqual([ev]);
  });

  test('groups a burst to the same (userId, url) into one events.batch delivery and deduplicates eventIds', async () => {
    const delivered: McpEventDelivery[] = [];
    const coalescer = new EventCoalescer(async (_sub, payload) => {
      delivered.push(payload);
    });
    const subA = sampleSub({ coalesceMs: 40, name: 'question.pending' });
    const subB = sampleSub({ coalesceMs: 40, name: 'opportunity.new' });
    coalescer.enqueue(subA, sampleEvent(1, 'question.pending'));
    coalescer.enqueue(subA, sampleEvent(1, 'question.pending')); // duplicate
    coalescer.enqueue(subB, sampleEvent(2, 'opportunity.new'));
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual({
      eventId: 'evt_batch_sub_1',
      name: 'events.batch',
      timestamp: '2026-12-12T12:00:02.000Z',
      events: [sampleEvent(1, 'question.pending'), sampleEvent(2, 'opportunity.new')],
      cursor: null,
    });
  });

  test('flushes immediately when maxBatch is reached and on flushAll', async () => {
    const delivered: McpEventDelivery[] = [];
    const coalescer = new EventCoalescer(async (_sub, payload) => {
      delivered.push(payload);
    }, 2);
    const sub = sampleSub({ coalesceMs: 60_000 });
    coalescer.enqueue(sub, sampleEvent(1));
    coalescer.enqueue(sub, sampleEvent(2));
    await Promise.resolve();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.name).toBe('events.batch');

    coalescer.enqueue(sub, sampleEvent(3));
    expect(delivered).toHaveLength(1);
    await coalescer.flushAll();
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toEqual(sampleEvent(3));
  });
});
