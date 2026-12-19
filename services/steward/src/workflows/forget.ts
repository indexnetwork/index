import type { StewardHandler } from '../intake';
import { forgetMemberDurably } from '../forgets';
import { ownerBlocked } from '../memory';

function userIdOf(data: Record<string, unknown>): string | null {
  return typeof data.userId === 'string' && data.userId ? data.userId : null;
}

/** Handler for `user.deleted`: the account is gone, so is everything the steward kept about it here. */
export const onUserDeleted: StewardHandler = async (reg, e, signal) => {
  const userId = userIdOf(e.data);
  if (!userId || signal.aborted) return;
  await forgetMemberDurably(reg.networkId, userId, 'user.deleted');
};

/**
 * Handler for `network.member_left`: forget the member, unless the owner
 * blocked them (the structured flag only). A block is kept so the steward still knows it if they ask to
 * join again.
 */
export const onMemberLeft: StewardHandler = async (reg, e, signal) => {
  const userId = userIdOf(e.data);
  if (!userId || signal.aborted) return;
  if (await ownerBlocked(reg.networkId, userId)) return;
  if (signal.aborted) return;
  await forgetMemberDurably(reg.networkId, userId, 'member_left');
};
