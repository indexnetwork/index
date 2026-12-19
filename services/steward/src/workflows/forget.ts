import { queueMemberForget } from '../forgets';
import type { StewardHandler } from '../intake';
import { forgetMemberForPending, ownerBlocked } from '../memory';

function userIdOf(data: Record<string, unknown>): string | null {
  return typeof data.userId === 'string' && data.userId ? data.userId : null;
}

/**
 * Queue the forget (throws, failing the event, when that write fails), then
 * try it once. A failed attempt stays queued for the 15-minute retry.
 */
async function forgetQueued(networkId: string, userId: string, reason: 'user.deleted' | 'member_left'): Promise<void> {
  const created = await queueMemberForget(networkId, userId, reason);
  try {
    await forgetMemberForPending(networkId, userId, created);
  } catch (error: unknown) {
    console.error('[steward] forget failed; queued for retry', { networkId, reason, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Handler for `user.deleted`: the account is gone, so is everything the
 * steward kept about it here. Throws when the forget cannot even be queued,
 * so intake replays the event.
 */
export const onUserDeleted: StewardHandler = async (reg, e, signal) => {
  const userId = userIdOf(e.data);
  if (!userId || signal.aborted) return;
  await forgetQueued(reg.networkId, userId, 'user.deleted');
};

/**
 * Handler for `network.member_left`: forget the member, unless the owner
 * blocked them (the structured flag only). A block is kept so the steward
 * still knows it if they ask to join again.
 */
export const onMemberLeft: StewardHandler = async (reg, e, signal) => {
  const userId = userIdOf(e.data);
  if (!userId || signal.aborted) return;
  if (await ownerBlocked(reg.networkId, userId)) return;
  if (signal.aborted) return;
  await forgetQueued(reg.networkId, userId, 'member_left');
};
