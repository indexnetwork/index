import { toPublicNetworkPermissions } from './network-permissions';

/** The Index Early network (`INDEX_EARLY_NETWORK_ID`), when one is configured. */
export function indexEarlyNetworkId(): string | undefined {
  return process.env.INDEX_EARLY_NETWORK_ID?.trim() || undefined;
}

/**
 * Whether a network takes invite requests from people who hold no invitation.
 * Only Index Early does, and only while it is invite-only with owner approval
 * on: that is what gives its owners a queue to review. Every other network is
 * entered by its link, its owner, or its open door.
 *
 * @param networkId - The network being asked about.
 * @param permissions - Its stored permissions JSON.
 */
export function takesInviteRequests(networkId: string, permissions: unknown): boolean {
  if (networkId !== indexEarlyNetworkId()) return false;
  const { joinPolicy, requireAdminApproval } = toPublicNetworkPermissions(permissions);
  return joinPolicy === 'invite_only' && requireAdminApproval === true;
}
