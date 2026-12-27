import { joinWaitsForDecision } from './network-permissions';

/** The Index Early network (`INDEX_EARLY_NETWORK_ID`), when one is configured. */
export function indexEarlyNetworkId(): string | undefined {
  return process.env.INDEX_EARLY_NETWORK_ID?.trim() || undefined;
}

/**
 * Whether a network takes invite requests from people who hold no invitation.
 * Only Index Early does, and only while joining waits for a decision: owner
 * approval on an invite-only network, or a steward on any network. Every other
 * network is entered by its link, its owner, or its open door.
 *
 * @param networkId - The network being asked about.
 * @param permissions - Its stored permissions JSON.
 */
export function takesInviteRequests(networkId: string, permissions: unknown): boolean {
  if (networkId !== indexEarlyNetworkId()) return false;
  return joinWaitsForDecision(permissions);
}
