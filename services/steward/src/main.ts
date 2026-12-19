import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { bootstrapDb, closeDb } from './db';
import { env } from './env';
import { dispatch, startIntake, type StopIntake } from './intake';
import { mastra } from './mastra';
import { finishPendingNetworkForget, forgetNetworkForPending, queueNetworkForget, startForgetRetries, stopForgetRetries } from './forgets';
import { closeMemory } from './memory';
import { startDailySweep, stopDailySweep } from './schedule';
import { cancelAllRechecks, cancelRecheck, scheduleRecheck } from './workflows/recheck';
import { deleteRegistration, listRegistrations, upsertRegistration, type Registration } from './registrations';

/** Running intakes, one per network. */
const intakes = new Map<string, StopIntake>();
/** Set on shutdown: no new intakes start. */
let shuttingDown = false;

/** Registration calls per network, one at a time: POST and DELETE for a network never interleave. */
const locks = new Map<string, Promise<unknown>>();

function serialized<T>(networkId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(networkId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  const settled = next.catch(() => {});
  locks.set(networkId, settled);
  void settled.then(() => { if (locks.get(networkId) === settled) locks.delete(networkId); });
  return next;
}

/** Start a network's intake, stopping any that is already running first. */
async function run(reg: Registration): Promise<void> {
  await stop(reg.networkId);
  if (shuttingDown) return;
  const stopIntake: StopIntake = startIntake(reg, (e, signal) => dispatch(reg, e, signal), () => {
    void serialized(reg.networkId, () => revoked(reg.networkId, stopIntake)).catch((error: unknown) => {
      // The pending row stays; the retry timer finishes the forget.
      console.error('[steward] forget after revoked key failed', { networkId: reg.networkId, error: error instanceof Error ? error.message : String(error) });
    });
  });
  intakes.set(reg.networkId, stopIntake);
}

/**
 * The network's key was refused for good: the steward was turned off. Same as
 * DELETE /stewards, for when the API's own call to it never arrived. Skipped
 * if the network was registered again meanwhile (another intake runs).
 */
async function revoked(networkId: string, stopIntake: StopIntake): Promise<void> {
  if (shuttingDown || intakes.get(networkId) !== stopIntake) return;
  await stop(networkId);
  const created = await queueNetworkForget(networkId);
  await deleteRegistration(networkId);
  await forgetNetworkForPending(networkId, created);
  console.info('[steward] key revoked; network forgotten', { networkId });
}

/** Stop a network's intake. Queued events are dropped; a running handler gets a bounded wait. */
async function stop(networkId: string): Promise<void> {
  const stopIntake = intakes.get(networkId);
  intakes.delete(networkId);
  cancelRecheck(networkId);
  await stopIntake?.();
}

const SECRET_DIGEST = new Bun.CryptoHasher('sha256').update(env.STEWARD_SERVICE_SECRET).digest();

/** True when the request carries the service secret. Compared in constant time. */
function authorized(req: Request): boolean {
  const given = req.headers.get('x-steward-secret');
  if (!given) return false;
  const digest = new Bun.CryptoHasher('sha256').update(given).digest();
  return timingSafeEqual(digest, SECRET_DIGEST);
}

const RegisterBody = z.object({
  networkId: z.string().min(1),
  ownerUserId: z.string().min(1),
  agentId: z.string().min(1),
  apiKey: z.string().min(1),
  conversationId: z.string().min(1),
});

async function handle(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url);

  // Open, so the platform's health check needs no secret; it says nothing else.
  if (req.method === 'GET' && pathname === '/health') return Response.json({ ok: true });

  if (!authorized(req)) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  if (req.method === 'POST' && pathname === '/stewards') {
    const parsed = RegisterBody.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'Invalid body' }, { status: 400 });
    await serialized(parsed.data.networkId, async () => {
      // The old run is stopped before the row changes, so its handlers cannot outlive it.
      await stop(parsed.data.networkId);
      // A forget left over from turning it off finishes before anything new is remembered.
      await finishPendingNetworkForget(parsed.data.networkId);
      const reg = await upsertRegistration(parsed.data);
      await run(reg);
      // A backlog waiting when the steward is switched on (or moved to another owner) gets decided.
      scheduleRecheck(reg.networkId, undefined, { full: true, freshPending: true });
    });
    console.info('[steward] registered', { networkId: parsed.data.networkId });
    return Response.json({ ok: true }, { status: 201 });
  }

  const match = /^\/stewards\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && match) {
    let networkId: string;
    try {
      networkId = decodeURIComponent(match[1]);
    } catch {
      return Response.json({ error: 'Invalid network id' }, { status: 400 });
    }
    await serialized(networkId, async () => {
      // Waits for a running handler, so nothing writes memory after it is forgotten.
      await stop(networkId);
      // Queued before the registration goes: a crash in between still leaves the forget to retry.
      const created = await queueNetworkForget(networkId);
      await deleteRegistration(networkId);
      await forgetNetworkForPending(networkId, created);
    });
    console.info('[steward] unregistered', { networkId });
    return Response.json({ ok: true });
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

await bootstrapDb();
for (const reg of await listRegistrations()) await serialized(reg.networkId, () => run(reg));
console.info('[steward] intake started', { networks: intakes.size });
startDailySweep();
startForgetRetries(serialized);

const server = Bun.serve({
  port: env.PORT,
  idleTimeout: 30,
  async fetch(req) {
    try {
      return await handle(req);
    } catch (error: unknown) {
      console.error('[steward] request failed', { error: error instanceof Error ? error.message : String(error) });
      return Response.json({ error: 'Internal error' }, { status: 500 });
    }
  },
});
console.info(`[steward] listening on :${server.port}`);

/** Stop reading, let each network's queued handlers finish (about 10s at most), then exit. */
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.stop();
  stopDailySweep();
  cancelAllRechecks();
  await stopForgetRetries();
  const running = [...intakes.values()];
  intakes.clear();
  await Promise.all(running.map((stopIntake) => stopIntake({ drain: true, timeoutMs: 10_000 })));
  await closeMemory().catch(() => {});
  await mastra.shutdown?.();
  await closeDb();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
