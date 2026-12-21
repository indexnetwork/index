import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';

import { signStripeWebhook, signWebhook } from './webhook';

describe('webhook signing', () => {
  test('signWebhook produces Standard Webhooks base64 signatures', () => {
    const rawKey = Buffer.from('0123456789abcdef0123456789abcdef');
    const secret = `whsec_${rawKey.toString('base64')}`;
    const expected = `v1,${createHmac('sha256', rawKey).update('msg_1.1700000000.{"ok":true}').digest('base64')}`;
    expect(signWebhook([secret], 'msg_1', 1700000000, '{"ok":true}')).toBe(expected);
  });

  test('signStripeWebhook signs t.body with raw secret string as hex', () => {
    const secret = 'whsec_test_raw_secret_key_1234567890';
    const body = '{"eventId":"evt_1","name":"question.pending"}';
    const expectedHex = createHmac('sha256', secret).update(`1700000000.${body}`).digest('hex');
    expect(signStripeWebhook([secret], 1700000000, body)).toBe(`t=1700000000,v1=${expectedHex}`);
  });

  test('signStripeWebhook emits multiple v1 signatures during secret rotation', () => {
    const body = '{"ok":true}';
    const header = signStripeWebhook(['secret_new_12345678', 'secret_old_12345678'], 1700000000, body);
    const s1 = createHmac('sha256', 'secret_new_12345678').update(`1700000000.${body}`).digest('hex');
    const s2 = createHmac('sha256', 'secret_old_12345678').update(`1700000000.${body}`).digest('hex');
    expect(header).toBe(`t=1700000000,v1=${s1},v1=${s2}`);
  });
});
