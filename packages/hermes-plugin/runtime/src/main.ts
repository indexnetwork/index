import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { IndexClient } from '@indexnetwork/client';
import type { Model, NegotiateHook } from '@indexnetwork/agent';

import { startRunner } from '@indexnetwork/agent/runner';

interface Bridge {
  url: string;
  token: string;
}

function log(level: 'info' | 'warn', event: string, detail: Record<string, unknown> = {}): void {
  process.stderr.write(`${JSON.stringify({ level, event, ...detail })}\n`);
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

/** A connection the bridge reset is tried again, up to three times. A response, even an error, is final. */
const retrying = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(input, init);
    } catch (error) {
      if (init?.signal?.aborted || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}) as typeof fetch;

/** Hermes's gateway model, one completion per step. Tool execution stays in the agent loop. */
function hermesModel(bridge: Bridge): Model {
  return createOpenAICompatible({ name: 'hermes', baseURL: `${bridge.url}/v1`, apiKey: bridge.token, fetch: retrying }).chatModel('hermes');
}

/** The resident's negotiator. The sidecar names it only when `custom_negotiator` is on; otherwise, or with no file, the built-in negotiator runs. */
async function loadHook(): Promise<NegotiateHook | undefined> {
  const modulePath = process.env.INDEX_NEGOTIATOR_MODULE?.trim();
  if (!modulePath || !existsSync(modulePath)) return undefined;
  const loaded = await import(pathToFileURL(modulePath).href) as { default?: unknown };
  if (typeof loaded.default !== 'function') {
    throw new Error(`INDEX_NEGOTIATOR_MODULE must default-export a function (${modulePath}).`);
  }
  return loaded.default as NegotiateHook;
}

const bridge: Bridge = { url: required('INDEX_BRIDGE_URL'), token: required('INDEX_BRIDGE_TOKEN') };
const negotiate = await loadHook();
const runner = startRunner({
  client: new IndexClient({
    baseUrl: required('INDEX_API_URL'),
    apiKey: required('INDEX_API_KEY'),
    agentId: required('INDEX_AGENT_ID'),
  }),
  model: hermesModel(bridge),
  log: (line) => log('info', 'run', { line }),
  onError: (error) => log('warn', 'error', { reason: error instanceof Error ? error.message : String(error) }),
  ...(negotiate ? { negotiate } : {}),
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

let stopping = false;
const server = createServer((req, res) => {
  void (async () => {
    try {
      if (req.headers.authorization !== `Bearer ${bridge.token}`) {
        sendJson(res, 401, { error: 'The Index bridge token is required.' });
        return;
      }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/morning' && req.method === 'POST') {
        const body = await readJson(req);
        const intentId = typeof body?.intentId === 'string' ? body.intentId.trim() : '';
        if (!intentId) {
          sendJson(res, 400, { error: 'intentId is required.' });
          return;
        }
        await runner.morning(intentId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (path !== '/shutdown') {
        sendJson(res, 404, { error: 'Unknown negotiator route.' });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }), () => void shutdown());
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  })();
});
server.requestTimeout = 0;

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  runner.stop();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

const supervisor = Number(process.env.INDEX_SUPERVISOR_PID ?? '');
if (Number.isInteger(supervisor) && supervisor > 0) {
  setInterval(() => {
    try {
      process.kill(supervisor, 0);
    } catch {
      void shutdown();
    }
  }, 2000).unref();
}

await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve());
});
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Negotiator control server failed to bind.');
console.log(JSON.stringify({ ready: true, port: address.port }));
