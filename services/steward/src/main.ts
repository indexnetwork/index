import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { bootstrapDb, closeDb } from './db';
import { env } from './env';
import { dispatch, startIntake } from './intake';
import { forgetNetwork, mastra } from './mastra';
import { deleteRegistration, listRegistrations, upsertRegistration, type Registration } from './registrations';

/** Running intakes, one per network. */
const intakes = new Map<string, () => void>();

function run(reg: Registration): void {
  intakes.get(reg.networkId)?.();
  intakes.set(reg.networkId, startIntake(reg, (e) => dispatch(reg, e)));
}

function stop(networkId: string): void {
  intakes.get(networkId)?.();
  intakes.delete(networkId);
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
    const reg = await upsertRegistration(parsed.data);
    run(reg);
    console.info('[steward] registered', { networkId: reg.networkId });
    return Response.json({ ok: true }, { status: 201 });
  }

  const match = /^\/stewards\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && match) {
    const networkId = decodeURIComponent(match[1]);
    stop(networkId);
    await deleteRegistration(networkId);
    await forgetNetwork(networkId);
    console.info('[steward] unregistered', { networkId });
    return Response.json({ ok: true });
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

await bootstrapDb();
for (const reg of await listRegistrations()) run(reg);
console.info('[steward] intake started', { networks: intakes.size });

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

const shutdown = async () => {
  for (const networkId of [...intakes.keys()]) stop(networkId);
  server.stop();
  await mastra.shutdown?.();
  await closeDb();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
