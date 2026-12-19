import { sql } from './db';
import { forgetMemberForPending, forgetNetwork } from './memory';

/** Why a forget started. */
export type ForgetReason = 'user.deleted' | 'member_left' | 'steward_disabled';

/** `user_id` of a pending row that forgets the whole network. */
const WHOLE_NETWORK = '*';

/** How often unfinished forgets are retried. */
const RETRY_EVERY_MS = 15 * 60_000;

/** Write a pending row (an existing one is kept) and return its `created_at::text`, which identifies it. */
async function queue(networkId: string, userId: string, reason: ForgetReason): Promise<string> {
  const [row] = await sql<{ created: string }[]>`
    WITH inserted AS (
      INSERT INTO steward.pending_forgets (network_id, user_id, reason) VALUES (${networkId}, ${userId}, ${reason})
      ON CONFLICT DO NOTHING
      RETURNING created_at::text AS created
    )
    SELECT created FROM inserted
    UNION ALL
    SELECT created_at::text FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${userId}
    LIMIT 1
  `;
  if (!row) throw new Error('pending forget row was not written');
  return row.created;
}

/**
 * Queue a member forget. A deleted account also gets a tombstone, so nothing
 * is remembered about it again here (a member who left may come back, so
 * leaving writes none). Throws when the database is unreachable.
 * @returns The pending row's id for {@link forgetMemberForPending}.
 */
export async function queueMemberForget(networkId: string, userId: string, reason: 'user.deleted' | 'member_left'): Promise<string> {
  if (reason === 'user.deleted') {
    await sql`INSERT INTO steward.forgotten_members (network_id, user_id) VALUES (${networkId}, ${userId}) ON CONFLICT DO NOTHING`;
  }
  return queue(networkId, userId, reason);
}

/** Queue a whole-network forget; write it before the registration goes, so a crash leaves it queued. */
export async function queueNetworkForget(networkId: string, reason: ForgetReason = 'steward_disabled'): Promise<string> {
  return queue(networkId, WHOLE_NETWORK, reason);
}

/**
 * Carry out a queued network forget. Runs in the network's serialized queue;
 * the row is read again first, and a missing or newer row means skip (the
 * network was forgotten already, or re-enabled and turned off again since).
 * On success the network's pending rows and tombstones go too.
 * @returns True when it forgot.
 */
export async function forgetNetworkForPending(networkId: string, created: string): Promise<boolean> {
  const [row] = await sql<{ created: string }[]>`
    SELECT created_at::text AS created FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${WHOLE_NETWORK}
  `;
  if (!row || row.created !== created) return false;
  await forgetNetwork(networkId);
  await sql.begin(async (tx) => {
    await tx`DELETE FROM steward.forgotten_members WHERE network_id = ${networkId}`;
    await tx`DELETE FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id <> ${WHOLE_NETWORK}`;
    await tx`DELETE FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${WHOLE_NETWORK} AND created_at::text = ${created}`;
  });
  return true;
}

/** Finish a network forget left pending, before the network is registered again. Call in its serialized queue. */
export async function finishPendingNetworkForget(networkId: string): Promise<void> {
  const [row] = await sql<{ created: string }[]>`
    SELECT created_at::text AS created FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${WHOLE_NETWORK}
  `;
  if (row) await forgetNetworkForPending(networkId, row.created);
}

/** Runs a network's work in its per-network queue (main's `serialized`). */
export type Serialize = <T>(networkId: string, work: () => Promise<T>) => Promise<T>;

let timer: ReturnType<typeof setTimeout> | undefined;
let running: { abort: AbortController; done: Promise<void> } | undefined;
let stopped = true;

/**
 * Retry every pending forget once, from a snapshot. Each item re-reads its row
 * right before acting (inside the network queue, and for a member inside the
 * member's lock) and skips it when the row is gone or newer. Stops between
 * rows when `signal` aborts.
 */
async function retryPending(serialize: Serialize, signal: AbortSignal): Promise<void> {
  const rows = await sql<{ network_id: string; user_id: string; created: string }[]>`
    SELECT network_id, user_id, created_at::text AS created FROM steward.pending_forgets ORDER BY created_at
  `;
  for (const row of rows) {
    if (signal.aborted) return;
    try {
      await serialize(row.network_id, async () => {
        if (signal.aborted) return;
        if (row.user_id === WHOLE_NETWORK) await forgetNetworkForPending(row.network_id, row.created);
        else await forgetMemberForPending(row.network_id, row.user_id, row.created);
      });
    } catch (error: unknown) {
      console.error('[steward] forget retry failed', { networkId: row.network_id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

function runOnce(serialize: Serialize): void {
  if (stopped || running) return;
  const abort = new AbortController();
  const done = retryPending(serialize, abort.signal)
    .catch((error: unknown) => console.error('[steward] forget retries failed', { error: error instanceof Error ? error.message : String(error) }))
    .finally(() => {
      running = undefined;
      if (!stopped) timer = setTimeout(() => runOnce(serialize), RETRY_EVERY_MS);
    });
  running = { abort, done };
}

/** Retry unfinished forgets now (boot) and every 15 minutes. */
export function startForgetRetries(serialize: Serialize): void {
  if (!stopped) return;
  stopped = false;
  runOnce(serialize);
}

/** Stop retrying: the timer is cleared and a run in progress stops after its current row. */
export async function stopForgetRetries(): Promise<void> {
  stopped = true;
  clearTimeout(timer);
  running?.abort.abort();
  await running?.done;
}
