import { afterAll, describe, expect, test, vi } from 'vitest';

import { IntentDatabaseAdapter } from '../adapters/intent.database.adapter';
import { EmbedderAdapter } from '../adapters/embedder.adapter';
import { publishUserInvalidation } from '../lib/user-events';
import { IntentNetworkMembershipError, IntentService } from './intent.service';

// Graph construction requires a key even when the prepared input skips model calls.
vi.hoisted(() => { vi.stubEnv('OPENROUTER_API_KEY', 'unused'); });
afterAll(() => { vi.unstubAllEnvs(); });

// Keep the real createIntent implementation so an early publish at insert is visible.
vi.mock('../lib/drizzle/drizzle', () => ({
  default: {
    insert: () => ({
      values: (row: object) => ({ returning: async () => [{ ...row, id: 'intent' }] }),
    }),
  },
}));
vi.mock('../lib/user-events', () => ({ publishUserInvalidation: vi.fn() }));
vi.mock('../lib/intent/indexing', () => ({
  intentIndexing: { scoreIntent: async () => {}, onIntentSaved: async () => {} },
}));

function setup(refusedNetwork?: string) {
  const adapter = new IntentDatabaseAdapter();
  const embedder = new EmbedderAdapter();
  embedder.generate = async () => [1];
  adapter.isNetworkMember = async () => true;
  const linked: string[] = [];
  adapter.assignIntentToNetwork = async (_, networkId) => {
    await Promise.resolve();
    linked.push(networkId);
  };
  adapter.assignIntentToNetworkIfMember = async (_, intentId, networkId) => {
    if (networkId === refusedNetwork) return { kind: 'membership_required' };
    await adapter.assignIntentToNetwork(intentId, networkId);
    return { kind: 'assigned' };
  };
  const snapshots: string[][] = [];
  vi.mocked(publishUserInvalidation).mockClear().mockImplementation(async () => {
    snapshots.push([...linked]);
  });
  return { service: new IntentService({ adapter, embedder }), adapter, snapshots };
}

describe('intent.created', () => {
  test.each([false, true])('first wake sees all links (isPrivate=%s)', async (isPrivate) => {
    const { service, snapshots } = setup();
    const networks = ['first', 'last'];
    await service.create('owner', 'Repair a bike', networks, undefined, { sourceType: 'agentvillage' }, { isPrivate });

    expect(snapshots).toEqual([networks]);
    expect(publishUserInvalidation).toHaveBeenCalledWith('owner', 'intent.created', 'intent');
  });

  test('still publishes once for a private intent without networks', async () => {
    const { service, snapshots } = setup();
    await service.create('owner', 'Repair a bike', [], undefined, {}, { isPrivate: true });
    expect(snapshots).toEqual([[]]);
  });

  test('does not wake the agent if a requested membership is refused', async () => {
    const { service, snapshots } = setup('lost');
    await expect(service.create('owner', 'Repair a bike', ['first', 'lost'], undefined, { sourceType: 'agentvillage' }))
      .rejects.toBeInstanceOf(IntentNetworkMembershipError);
    expect(snapshots).toEqual([]);
  });

  function createWithSeats(service: IntentService) {
    return service.create('owner', 'Repair a bike', ['first'], undefined, { sourceType: 'agentvillage' }, { allowedSeats: ['peer'] });
  }

  test('publishes once after saving the allowed seats', async () => {
    const { service, adapter, snapshots } = setup();
    const update = vi.spyOn(adapter, 'updateIntent').mockResolvedValueOnce({
      id: 'intent', userId: 'owner', payload: 'Repair a bike', summary: null,
      isPrivate: false, createdAt: new Date(), updatedAt: new Date(),
    });
    await createWithSeats(service);
    expect(update).toHaveBeenCalledWith('intent', { allowedSeats: ['peer'] });
    expect(update).toHaveBeenCalledBefore(vi.mocked(publishUserInvalidation));
    expect(snapshots).toEqual([['first']]);
  });

  test('does not wake the agent if the seat write returns no row', async () => {
    const { service, adapter, snapshots } = setup();
    vi.spyOn(adapter, 'updateIntent').mockResolvedValueOnce(null);
    await expect(createWithSeats(service)).rejects.toThrow('Failed to save allowed seats');
    expect(snapshots).toEqual([]);
  });

  test('does not wake the agent if the seat write throws', async () => {
    const { service, adapter, snapshots } = setup();
    vi.spyOn(adapter, 'updateIntent').mockRejectedValueOnce(new Error('seat write failed'));
    await expect(createWithSeats(service)).rejects.toThrow('seat write failed');
    expect(snapshots).toEqual([]);
  });
});
