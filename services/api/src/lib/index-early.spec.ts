import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { indexEarlyNetworkId, takesInviteRequests } from './index-early';

const EARLY = 'early-network-id';
const GATED = { joinPolicy: 'invite_only', requireAdminApproval: true };

describe('takesInviteRequests', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.INDEX_EARLY_NETWORK_ID;
    process.env.INDEX_EARLY_NETWORK_ID = EARLY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.INDEX_EARLY_NETWORK_ID;
    else process.env.INDEX_EARLY_NETWORK_ID = saved;
  });

  test('Index Early takes requests while invite-only with approval on', () => {
    expect(takesInviteRequests(EARLY, GATED)).toBe(true);
  });

  test('an open Index Early is joined, not requested', () => {
    expect(takesInviteRequests(EARLY, { joinPolicy: 'anyone', requireAdminApproval: true })).toBe(false);
  });

  test('without approval there is no queue to request into', () => {
    expect(takesInviteRequests(EARLY, { joinPolicy: 'invite_only' })).toBe(false);
    expect(takesInviteRequests(EARLY, null)).toBe(false);
  });

  test('no other network takes requests, however it is set', () => {
    expect(takesInviteRequests('another-network', GATED)).toBe(false);
  });

  test('nothing takes requests when Index Early is not configured', () => {
    process.env.INDEX_EARLY_NETWORK_ID = '  ';
    expect(indexEarlyNetworkId()).toBeUndefined();
    expect(takesInviteRequests(EARLY, GATED)).toBe(false);
    expect(takesInviteRequests('', GATED)).toBe(false);
  });
});
