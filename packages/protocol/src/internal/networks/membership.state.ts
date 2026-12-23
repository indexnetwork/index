import { field } from "../shared/agent/graph.state.js";

/**
 * Network Membership Graph State.
 * Handles CRUD operations for network memberships (network_members table).
 *
 * ## Membership authority policy
 *
 * - `create` / self-join: allowed only when `joinPolicy: 'anyone'`.
 * - `create` / invite (targetUserId ≠ userId): caller must be a member;
 *   for `invite_only` networks, caller must also be the owner.
 * - `delete`: owner-only; the owner themselves cannot be removed via this path
 *   (delete the network instead).
 * - `read`: caller must be a member of the network to list its members.
 *
 * Flow:
 * START → routerNode → {addMemberNode | listMembersNode | removeMemberNode} → END
 */
export const NetworkMembershipGraphState = {
  // --- Core Inputs (from the caller) ---

  /** User performing the action (the actor). Always required. */
  userId: field<string>(),

  /** Target network. Required for all operations. */
  networkId: field<string>(),

  /** Operation mode. */
  operationMode: field<'create' | 'read' | 'delete'>({
    reducer: (curr, next) => next ?? curr,
    default: () => 'read' as const,
  }),

  // --- Mode-Specific Inputs ---

  /** For create/delete: the user being added/removed. */
  targetUserId: field<string | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  // --- Outputs ---

  /** Output for read mode: list of members. */
  readResult: field<{
    networkId: string;
    count: number;
    members: Array<{
      userId: string;
      name: string;
      avatar: string | null;
      permissions: string[];
      intentCount: number;
      joinedAt: Date;
    }>;
  } | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  /** Output for create/delete modes. */
  mutationResult: field<{
    success: boolean;
    message?: string;
    error?: string;
  } | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),

  /** Error message if graph could not complete. */
  error: field<string | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),
};
