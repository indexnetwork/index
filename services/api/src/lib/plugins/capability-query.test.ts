import { describe, expect, test } from 'bun:test';

import { capabilityQueryFromRequest } from './capability-query';

function request(path: string) {
  return new Request(`http://index.test${path}`);
}

describe('capabilityQueryFromRequest', () => {
  test('accepts repeated and comma-separated values and defaults to any', () => {
    const result = capabilityQueryFromRequest(request('/plugins?capability=availability&capability=booking_links,availability'));
    expect(result).toEqual({ ok: true, capabilities: ['availability', 'booking_links'], match: 'any' });
  });

  test('supports match=all and rejects unknown capabilities or match values', () => {
    expect(capabilityQueryFromRequest(request('/plugins?capability=availability,booking_links&match=all'))).toEqual({
      ok: true,
      capabilities: ['availability', 'booking_links'],
      match: 'all',
    });
    expect(capabilityQueryFromRequest(request('/plugins?capability=availability,nope'))).toEqual({
      ok: false,
      error: 'Unknown capability: nope.',
    });
    expect(capabilityQueryFromRequest(request('/plugins?capability=availability&match=either'))).toEqual({
      ok: false,
      error: 'match must be any or all.',
    });
  });
});
