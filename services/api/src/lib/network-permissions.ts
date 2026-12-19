import type { NetworkJoinRequestStatus, NetworkPermissionsState } from '../schemas/database.schema';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Permissions as clients see them: the steward's wiring is reduced to `enabled`. */
export type PublicNetworkPermissions = Omit<NetworkPermissionsState, 'steward'> & { steward?: { enabled: boolean } };

/**
 * What an applicant is told: a blocked request reads as waitlisted, and an
 * `admitted` record (inert once the membership is gone) as no request at all.
 */
export function applicantFacingStatus(status: NetworkJoinRequestStatus): 'pending' | 'waitlisted' | 'declined' | 'none' {
  if (status === 'blocked') return 'waitlisted';
  if (status === 'admitted') return 'none';
  return status;
}

/**
 * Project stored network permission JSON to the supported public contract.
 * Unknown and retired keys remain stored but are never returned to clients.
 */
export function toPublicNetworkPermissions(value: unknown): PublicNetworkPermissions {
  const stored = isRecord(value) ? value : {};
  const invitationLink = isRecord(stored.invitationLink)
    && typeof stored.invitationLink.code === 'string'
    ? { code: stored.invitationLink.code }
    : null;
  const contextInjection = isRecord(stored.contextInjection)
    && typeof stored.contextInjection.discovery === 'boolean'
    ? { discovery: stored.contextInjection.discovery }
    : undefined;

  return {
    joinPolicy: stored.joinPolicy === 'anyone' ? 'anyone' : 'invite_only',
    invitationLink,
    ...(contextInjection ? { contextInjection } : {}),
    requireAdminApproval: stored.requireAdminApproval === true,
    ...(isRecord(stored.steward) && typeof stored.steward.enabled === 'boolean'
      ? { steward: { enabled: stored.steward.enabled } }
      : {}),
  };
}

/**
 * Whether joining waits for a decision instead of going straight in. A private
 * network waits when owner approval is on; a public one waits only while its
 * steward is on (the steward lets people in). Stale approval flags on a public
 * network without a steward are ignored.
 */
export function joinWaitsForDecision(value: unknown): boolean {
  const { joinPolicy, requireAdminApproval, steward } = toPublicNetworkPermissions(value);
  if (steward?.enabled) return true;
  return joinPolicy === 'invite_only' && requireAdminApproval === true;
}
