import { sql } from './db';
import { forgetMember, forgetNetwork } from './memory';

/** Why a forget started. */
export type ForgetReason = 'user.deleted' | 'member_left' | 'steward_disabled';

/** `user_id` of a pending row that forgets the whole network. */
const WHOLE_NETWORK = '*';

/** How often unfinished forgets are retried. */
const RETRY_EVERY_MS = 15 * 60_000;

/**
 * Forget one member, durably: the pending row is written first and removed
 * only once the forget succeeded, so a failure is retried later. A deleted
 * account also gets a tombstone, so nothing is remembered about it again here
 * (a member who left may come back, so leaving writes none).
 */
export async function forgetMemberDurably(networkId: string, userId: string, reason: Exclude<ForgetReason, 'steward_disabled'>): Promise<void> {
  if (reason === 'user.deleted') {
    await sql`INSERT INTO steward.forgotten_members (network_id, user_id) VALUES (${networkId}, ${userId}) ON CONFLICT DO NOTHING`;
  }
  await sql`INSERT INTO steward.pending_forgets (network_id, user_id, reason) VALUES (${networkId}, ${userId}, ${reason}) ON CONFLICT DO NOTHING`;
  await forgetMember(networkId, userId);
  await sql`DELETE FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${userId}`;
}

/** Forget a whole network, durably (see {@link forgetMemberDurably}). Its member rows and tombstones go with it. */
export async function forgetNetworkDurably(networkId: string, reason: ForgetReason = 'steward_disabled'): Promise<void> {
  await sql`INSERT INTO steward.pending_forgets (network_id, user_id, reason) VALUES (${networkId}, ${WHOLE_NETWORK}, ${reason}) ON CONFLICT DO NOTHING`;
  await forgetNetwork(networkId);
  await sql.begin(async (tx) => {
    await tx`DELETE FROM steward.forgotten_members WHERE network_id = ${networkId}`;
    await tx`DELETE FROM steward.pending_forgets WHERE network_id = ${networkId}`;
  });
}

/** Finish a network forget left pending, before the network is registered again. */
export async function finishPendingNetworkForget(networkId: string): Promise<void> {
  const [row] = await sql<{ reason: string }[]>`
    SELECT reason FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${WHOLE_NETWORK}
  `;
  if (row) await forgetNetworkDurably(networkId, row.reason as ForgetReason);
}

/** Runs a network's work in its per-network queue (main's `serialized`). */
export type Serialize = <T>(networkId: string, work: () => Promise<T>) => Promise<T>;

let timer: ReturnType<typeof setTimeout> | undefined;
let running: { abort: AbortController; done: Promise<void> } | undefined;
let stopped = true;

/** Retry every pending forget once. Stops between rows when `signal` aborts. */
async function retryPending(serialize: Serialize, signal: AbortSignal): Promise<void> {
  const rows = await sql<{ network_id: string; user_id: string; reason: string }[]>`
    SELECT network_id, user_id, reason FROM steward.pending_forgets ORDER BY created_at
  `;
  for (const row of rows) {
    if (signal.aborted) return;
    try {
      await serialize(row.network_id, async () => {
        if (signal.aborted) return;
        if (row.user_id === WHOLE_NETWORK) await forgetNetworkDurably(row.network_id, row.reason as ForgetReason);
        else await forgetMemberDurably(row.network_id, row.user_id, row.reason === 'user.deleted' ? 'user.deleted' : 'member_left');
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
