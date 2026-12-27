import { describe, expect, test } from 'bun:test';

import type { Opportunity, OpportunityStatus } from '../../../platform/database.js';
import { listOpportunityCards, type OpportunityCardsDeps } from '../opportunity.cards.js';

const VIEWER = 'viewer';

function opp(id: string, peer: string, status: OpportunityStatus, createdAt: string, committed = false): Opportunity {
  return {
    id,
    detection: {} as Opportunity['detection'],
    actors: [
      { userId: VIEWER, role: 'party', networkId: 'n1' },
      { userId: peer, role: 'party', networkId: 'n1' },
    ] as Opportunity['actors'],
    interpretation: {} as Opportunity['interpretation'],
    context: {} as Opportunity['context'],
    confidence: '0.9',
    status,
    committedActorIds: committed ? [VIEWER] : [],
    createdAt: new Date(createdAt),
    updatedAt: new Date(createdAt),
    expiresAt: null,
  };
}

function deps(rows: Opportunity[], presenter?: () => Promise<never>): OpportunityCardsDeps {
  const database = {
    getOpportunitiesForUser: async (_viewer: string, options: { statuses?: string[] }) =>
      rows.filter((row) => !options.statuses || options.statuses.includes(row.status)),
    getUser: async (id: string) => ({ id, name: `User ${id}`, avatar: null }),
    getProfile: async () => null,
    findPriorOpportunities: async () => new Map(),
    findPeerChats: async () => new Map(),
  };
  return {
    database: database as unknown as OpportunityCardsDeps['database'],
    cache: { get: async () => null, mget: async (keys: string[]) => keys.map(() => null), set: async () => {} } as unknown as OpportunityCardsDeps['cache'],
    presenter: { presentCard: presenter ?? (async () => { throw new Error('presenter down'); }) } as unknown as OpportunityCardsDeps['presenter'],
  };
}

const ROWS = [
  opp('a-accepted', 'alice', 'accepted', '2026-12-20T00:00:00Z'),
  opp('b-pending', 'alice', 'pending', '2026-12-10T00:00:00Z'),
  opp('c-pending-same-person', 'alice', 'pending', '2026-12-11T00:00:00Z'),
  opp('d-negotiating', 'bob', 'negotiating', '2026-12-25T00:00:00Z'),
  opp('e-committed', 'carol', 'pending', '2026-12-26T00:00:00Z', true),
  opp('f-tie', 'dan', 'pending', '2026-12-05T00:00:00Z'),
  opp('g-tie', 'erin', 'pending', '2026-12-05T00:00:00Z'),
];

const ids = (result: { cards: { opportunityId: string }[] }) => result.cards.map((card) => card.opportunityId);

describe('listOpportunityCards perOpportunity', () => {
  test('keeps every opportunity with the same person, actionable first, stable on ties', async () => {
    const result = await listOpportunityCards(deps(ROWS), {
      viewerId: VIEWER,
      statuses: ['pending', 'negotiating', 'accepted'],
      limit: 50,
      perOpportunity: true,
      skeleton: true,
      noCache: true,
    });
    expect(ids(result)).toEqual([
      'c-pending-same-person', 'b-pending', 'f-tie', 'g-tie',
      'e-committed',
      'd-negotiating',
      'a-accepted',
    ]);
    expect(result.totalMatching).toBe(7);
    expect(result.hasMore).toBe(false);
  });

  test('adjacent pages never overlap and cover the whole set', async () => {
    const seen: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await listOpportunityCards(deps(ROWS), {
        viewerId: VIEWER, statuses: ['pending', 'negotiating', 'accepted'], limit: 3, offset, perOpportunity: true, skeleton: true, noCache: true,
      });
      seen.push(...ids(page));
      if (!page.hasMore) break;
      offset += 3;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  test('a presenter failure keeps the row as an identity card', async () => {
    const result = await listOpportunityCards(deps(ROWS), {
      viewerId: VIEWER, statuses: ['pending'], limit: 2, perOpportunity: true, noCache: true,
    });
    expect(ids(result)).toEqual(['c-pending-same-person', 'b-pending']);
    expect(result.cards.every((card) => card.presentationPending === true)).toBe(true);
    expect(result.hasMore).toBe(true);
  });

  test('default mode still keeps one card per person', async () => {
    const result = await listOpportunityCards(deps(ROWS), {
      viewerId: VIEWER, statuses: ['pending', 'accepted'], limit: 50, skeleton: true, noCache: true,
    });
    expect(ids(result).filter((id) => ['a-accepted', 'b-pending', 'c-pending-same-person'].includes(id))).toEqual(['a-accepted']);
  });
});
