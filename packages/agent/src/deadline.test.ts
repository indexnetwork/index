import { expect, test } from 'bun:test';
import type { CounterpartyPick, Index, NegotiationDetail } from '@indexnetwork/client';
import { reach } from './wake.ts';
import { toOpportunity } from './host.ts';

test('reach passes the agent-selected deadline to opportunity creation', async () => {
  const deadline = '2027-01-15T18:00:00Z';
  let picks: CounterpartyPick[] = [];
  const client = {
    discover: async () => [{ intentId: 'peer-intent', userId: 'peer', networkId: 'network', score: 1 }],
    listIntentNegotiations: async () => [],
    createOpportunities: async (_id: string, input: CounterpartyPick[]) => {
      picks = input;
      return [{ opportunityId: 'opportunity' }];
    },
  } as unknown as Index;
  const result = await reach(client, { id: 'intent', statement: 'Meet collaborators' }, ['collaborators'], undefined, undefined, deadline);
  expect(picks).toEqual([{ intentId: 'peer-intent', networkId: 'network', expiresAt: deadline }]);
  expect(result.opened).toEqual(['opportunity']);
});

test('both seats receive the same deadline in their agent context', () => {
  const detail = {
    opportunityId: 'opportunity', expiresAt: '2027-01-15T18:00:00Z',
    awaitingUserId: 'a', turns: [], protocol: { maxTurns: 12, remainingTurns: 12, availableActions: ['propose'] },
    counterparty: { userId: 'b', name: 'Peer' },
  } as unknown as NegotiationDetail;
  expect(toOpportunity(detail, 'a').expiresAt).toBe(detail.expiresAt);
  expect(toOpportunity(detail, 'b').expiresAt).toBe(detail.expiresAt);
});
