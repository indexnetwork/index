import { applyUpdate, outputOf, startState, type GraphRunner, type StateOf } from "../shared/agent/graph.state.js";

import type { NetworkMembershipGraphDatabase } from "../../platform/database.js";
import { protocolLogger } from "../shared/observability/protocol.logger.js";
import { timed } from "../shared/observability/performance.js";

import { NetworkMembershipGraphState } from "./membership.state.js";

const logger = protocolLogger("NetworkMembershipGraphFactory");

/**
 * Factory class to build and compile the Network Membership Graph.
 *
 * Handles CRUD operations for the network_members table:
 * - create: Add a member to a network (validates join policy and ownership)
 * - read: List members of a network (validates caller is member)
 * - delete: Remove a member from a network (owner-only)
 *
 * ## Membership authority policy
 *
 * Self-join (`targetUserId === userId`):
 *   - Allowed only when `joinPolicy: 'anyone'`.
 *   - Idempotent: already-a-member returns success.
 *
 * Invite others (`targetUserId !== userId`):
 *   - Caller must be a member of the network.
 *   - For `invite_only` networks, caller must also be the owner.
 *   - Idempotent: already-a-member returns success.
 *
 * Remove member:
 *   - Caller must be the network owner.
 *   - Cannot remove the owner (delete the network instead).
 *   - Cannot remove yourself via this path (use leave-network flow).
 *
 * Flow:
 * START → routerNode → {addMemberNode | listMembersNode | removeMemberNode} → END
 */

/** The graph's channel state, as every node sees it. */
export type NetworkMembershipState = StateOf<typeof NetworkMembershipGraphState>;

/** Everything the membership nodes reach for. */
export interface NetworkMembershipGraphDeps {
  database: NetworkMembershipGraphDatabase;
}

export class NetworkMembershipGraphFactory {
  /** Resolved dependency bag shared by every node. */
  public readonly deps: NetworkMembershipGraphDeps;

  constructor(database: NetworkMembershipGraphDatabase) {
    this.deps = { database };
  }

  public createGraph(): GraphRunner<typeof NetworkMembershipGraphState> {
    const deps = this.deps;
    const fields = NetworkMembershipGraphState;
    // One node per call, picked by operation mode, then the end.
    return {
      invoke: async (input) => {
        const state = applyUpdate(fields, startState(fields), input);
        const route = routeByMode(state);
        const node = NODES[route];
        if (!node) throw new Error(`No node for route ${route}.`);
        return outputOf(applyUpdate(fields, state, await node({ ...state }, deps)));
      },
    };
  }
}

/**
 * Add Member Node: Add a user as a member of a network.
 *
 * Two sub-paths:
 * 1. Self-join (targetUserId === userId): only allowed for 'anyone' join policy.
 * 2. Invite others (targetUserId !== userId): caller must be a member; owner-only
 *    for invite_only networks.
 */
export async function addMemberNode(state: NetworkMembershipState, deps: NetworkMembershipGraphDeps) {
  return timed("NetworkMembershipGraph.addMember", async () => {
    logger.verbose("Add member to network", {
      userId: state.userId,
      networkId: state.networkId,
      targetUserId: state.targetUserId,
    });

    if (!state.targetUserId) {
      return { mutationResult: { success: false, error: "targetUserId is required." } };
    }

    try {
      const networkRecord = await deps.database.getNetworkWithPermissions(state.networkId);
      if (!networkRecord) {
        return { mutationResult: { success: false, error: "Network not found." } };
      }

      const joinPolicy = networkRecord.permissions.joinPolicy;
      const stewardOn = networkRecord.permissions.stewardOn === true;
      const isSelfJoin = state.targetUserId === state.userId;

      if (isSelfJoin) {
        // Self-join: only allowed for open networks
        if (joinPolicy !== 'anyone') {
          return {
            mutationResult: {
              success: false,
              error: "This network is invite-only. You cannot join without an invitation from an existing member.",
            },
          };
        }

        // A public network with a steward: the steward decides who gets in.
        if (stewardOn && !(await deps.database.isNetworkMember(state.networkId, state.userId))) {
          return {
            mutationResult: {
              success: false,
              error: `"${networkRecord.title}" has a steward that lets people in. Ask to join from the network's page on Index.`,
            },
          };
        }

        const result = await deps.database.addMemberToNetwork(state.networkId, state.targetUserId, 'member');
        if (result.alreadyMember) {
          return { mutationResult: { success: true, message: "You are already a member of this network." } };
        }

        return { mutationResult: { success: true, message: `You have joined "${networkRecord.title}".` } };
      }

      // Inviting others: caller must be a member first
      const isMember = await deps.database.isNetworkMember(state.networkId, state.userId);
      if (!isMember) {
        return { mutationResult: { success: false, error: "You must be a member of that network to add others." } };
      }

      if (joinPolicy === 'invite_only' || stewardOn) {
        const isOwner = await deps.database.isNetworkOwner(state.networkId, state.userId);
        if (!isOwner) {
          return { mutationResult: { success: false, error: stewardOn && joinPolicy !== 'invite_only' ? "Only the network owner can add members while its steward lets people in." : "Only the network owner can add members when the network is invite-only." } };
        }
      }

      const result = await deps.database.addMemberToNetwork(state.networkId, state.targetUserId, 'member');
      if (result.alreadyMember) {
        return { mutationResult: { success: true, message: "That user is already a member of this network." } };
      }

      return { mutationResult: { success: true, message: "Member added to the network." } };
    } catch (err) {
      logger.error("Add member failed", { error: err });
      return {
        mutationResult: {
          success: false,
          error: err instanceof Error ? err.message : "Failed to add member.",
        },
      };
    }
  });
}

/**
 * List Members Node: List all members of a network.
 * Validates that the caller is a member before returning results.
 */
export async function listMembersNode(state: NetworkMembershipState, deps: NetworkMembershipGraphDeps) {
  return timed("NetworkMembershipGraph.listMembers", async () => {
    logger.verbose("List network members", {
      userId: state.userId,
      networkId: state.networkId,
    });

    try {
      const isMember = await deps.database.isNetworkMember(state.networkId, state.userId);
      if (!isMember) {
        return {
          readResult: {
            networkId: state.networkId,
            count: 0,
            members: [],
          },
          error: "Network not found or you are not a member.",
        };
      }

      const members = await deps.database.getNetworkMembersForMember(state.networkId, state.userId);
      return {
        readResult: {
          networkId: state.networkId,
          count: members.length,
          members: members.map((m) => ({
            userId: m.userId,
            name: m.name,
            avatar: m.avatar,
            permissions: m.permissions,
            intentCount: m.intentCount,
            joinedAt: m.joinedAt,
          })),
        },
      };
    } catch (err) {
      logger.error("List members failed", { error: err });
      if (err instanceof Error && err.message === "Access denied: Not a member of this network") {
        return { error: "You must be a member of that network." };
      }
      return { error: "Failed to fetch network members." };
    }
  });
}

/**
 * Remove Member Node: Remove a member from a network (owner only).
 *
 * The owner themselves cannot be removed via this path.  To transfer or
 * remove the owner, delete the network or promote another member first.
 */
export async function removeMemberNode(state: NetworkMembershipState, deps: NetworkMembershipGraphDeps) {
  return timed("NetworkMembershipGraph.removeMember", async () => {
    logger.verbose("Remove member from network", {
      userId: state.userId,
      networkId: state.networkId,
      targetUserId: state.targetUserId,
    });

    if (!state.targetUserId) {
      return { mutationResult: { success: false, error: "targetUserId is required." } };
    }

    // Cannot remove yourself via this flow
    if (state.targetUserId === state.userId) {
      return { mutationResult: { success: false, error: "You cannot remove yourself. Use 'leave network' instead." } };
    }

    try {
      const isOwner = await deps.database.isNetworkOwner(state.networkId, state.userId);
      if (!isOwner) {
        return { mutationResult: { success: false, error: "Only the network owner can remove members." } };
      }

      const result = await deps.database.removeMemberFromNetwork(state.networkId, state.targetUserId);

      if (result.wasOwner) {
        return { mutationResult: { success: false, error: "Cannot remove the network owner." } };
      }
      if (result.notMember) {
        return { mutationResult: { success: false, error: "User is not a member of this network." } };
      }
      if (!result.success) {
        return { mutationResult: { success: false, error: "Failed to remove member." } };
      }

      return {
        mutationResult: {
          success: true,
          message: "Member removed from the network.",
        },
      };
    } catch (err) {
      logger.error("Remove member failed", { error: err });
      return { mutationResult: { success: false, error: "Failed to remove member." } };
    }
  });
}

export function routeByMode(state: NetworkMembershipState): string {
  switch (state.operationMode) {
    case 'create': return 'add_member';
    case 'read': return 'list_members';
    case 'delete': return 'remove_member';
    default: return 'list_members';
  }
}

/** The node behind each route. */
const NODES: Record<string, (state: NetworkMembershipState, deps: NetworkMembershipGraphDeps) => Promise<object | null | undefined>> = {
  add_member: addMemberNode,
  list_members: listMembersNode,
  remove_member: removeMemberNode,
};
