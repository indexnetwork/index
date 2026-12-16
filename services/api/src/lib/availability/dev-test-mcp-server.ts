/**
 * Local dev MCP server for the Dev Test Calendar plugin.
 * Serves protected-resource and authorization-server metadata, dynamic client
 * registration, authorization-code + PKCE, a consent page, and an authenticated
 * Streamable HTTP MCP endpoint. Busy blocks are computed on demand and never stored.
 */
import { createHash, randomBytes } from 'node:crypto';

import { queryDevTestFreeBusy } from './dev-test-calendar';

export const DEV_TEST_MCP_DEFAULT_PORT = 3920;
export const DEV_TEST_MCP_DEFAULT_HOST = '127.0.0.1';
export const DEV_TEST_MCP_PATH = '/mcp';
export const DEV_TEST_AVAILABILITY_TOOL = 'get_availability';

type Json = Record<string, unknown>;
type Rpc = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown> };

type Client = { clientId: string; redirectUris: string[]; createdAt: number };
type AuthCode = {
  code: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  expiresAt: number;
};
type AccessToken = { token: string; clientId: string; resource: string; expiresAt: number };

export type DevTestMcpServer = {
  hostname: string;
  port: number;
  origin: string;
  mcpUrl: string;
  stop: () => Promise<void>;
};

export type StartDevTestMcpOptions = {
  hostname?: string;
  port?: number;
  /** Serve a tools list that fails the availability contract (for tests). */
  invalidTools?: boolean;
};

function base64url(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes).toString('base64url');
}

function randomId(bytes = 24): string {
  return base64url(randomBytes(bytes));
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(), ...extra },
  });
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, Accept',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

function originOf(hostname: string, port: number): string {
  return `http://${hostname}:${port}`;
}

function availabilityTool(invalid: boolean) {
  if (invalid) {
    return {
      name: DEV_TEST_AVAILABILITY_TOOL,
      description: 'Invalid fixture: missing timezone input and busy output contract.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    };
  }
  return {
    name: DEV_TEST_AVAILABILITY_TOOL,
    description: 'Return busy intervals in a window. No event titles or attendees.',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'string', description: 'Window start, ISO 8601' },
        end: { type: 'string', description: 'Window end, ISO 8601' },
        timezone: { type: 'string', description: 'IANA time zone' },
      },
      required: ['start', 'end', 'timezone'],
    },
  };
}

function handleMcp(message: Rpc, invalidTools: boolean): unknown | null {
  const method = message.method ?? '';
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id: message.id ?? null, result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'index-dev-test-calendar', version: '0.2.0' },
    } };
  }
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) return null;
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: message.id ?? null, result: { tools: [availabilityTool(invalidTools)] } };
  }
  if (method === 'tools/call') {
    const name = String(message.params?.name ?? '');
    const args = (message.params?.arguments as Record<string, unknown> | undefined) ?? {};
    if (name !== DEV_TEST_AVAILABILITY_TOOL) {
      return { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32601, message: `Unknown tool: ${name}` } };
    }
    if (invalidTools) {
      return { jsonrpc: '2.0', id: message.id ?? null, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } };
    }
    const start = String(args.start ?? args.timeMin ?? '');
    const end = String(args.end ?? args.timeMax ?? '');
    const timeZone = String(args.timezone ?? args.timeZone ?? 'America/Chicago');
    const data = queryDevTestFreeBusy({ start, end }, timeZone);
    return { jsonrpc: '2.0', id: message.id ?? null, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id: message.id ?? null, result: {} };
  return { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32601, message: `Unknown method: ${method}` } };
}

function consentPage(values: {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  method: string;
  resource: string;
  ticket: string;
}): string {
  const field = (name: string, value: string) =>
    `<input type="hidden" name="${name}" value="${value.replace(/"/g, '&quot;')}" />`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Allow Index to read your availability</title>
  <style>
    body { font: 15px/1.45 "IBM Plex Sans", system-ui, sans-serif; color: #111; background: #fafafa; margin: 0; padding: 48px 20px; }
    main { max-width: 420px; margin: 0 auto; background: #fff; border: 1px solid #e6e6e6; border-radius: 4px; padding: 24px; }
    h1 { font-size: 18px; font-weight: 500; margin: 0 0 12px; }
    p { margin: 0 0 16px; color: #333; }
    .actions { display: flex; gap: 10px; justify-content: flex-end; }
    button { font: inherit; height: 32px; padding: 0 14px; border-radius: 3px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
    button[value="allow"] { background: #111; color: #fff; border-color: #111; }
  </style>
</head>
<body>
  <main>
    <h1>Allow Index to read your availability</h1>
    <p>Index is asking this local Dev Test Calendar server for free/busy times only. Times are read on demand and are not stored.</p>
    <form method="post" action="/authorize">
      ${field('client_id', values.clientId)}
      ${field('redirect_uri', values.redirectUri)}
      ${field('state', values.state)}
      ${field('code_challenge', values.challenge)}
      ${field('code_challenge_method', values.method)}
      ${field('resource', values.resource)}
      ${field('ticket', values.ticket)}
      <div class="actions">
        <button type="submit" name="decision" value="deny">Deny</button>
        <button type="submit" name="decision" value="allow">Allow</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

export function startDevTestCalendarMcp(opts: StartDevTestMcpOptions = {}): DevTestMcpServer {
  const hostname = opts.hostname ?? process.env.MOCK_CALENDAR_MCP_HOST ?? DEV_TEST_MCP_DEFAULT_HOST;
  const port = opts.port ?? Number(process.env.MOCK_CALENDAR_MCP_PORT || DEV_TEST_MCP_DEFAULT_PORT);
  const invalidTools = opts.invalidTools === true || process.env.DEV_TEST_MCP_INVALID_TOOLS === '1';
  const clients = new Map<string, Client>();
  const codes = new Map<string, AuthCode>();
  const tokens = new Map<string, AccessToken>();
  const tickets = new Map<string, { challenge: string; expiresAt: number }>();

  const server = Bun.serve({
    hostname,
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = originOf(server.hostname ?? hostname, server.port ?? port);
      const mcpUrl = `${origin}${DEV_TEST_MCP_PATH}`;

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return json({
          resource: mcpUrl,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          scopes_supported: ['availability'],
        });
      }

      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['availability'],
        });
      }

      if (url.pathname === '/register' && req.method === 'POST') {
        let body: Json;
        try { body = await req.json() as Json; } catch { return json({ error: 'invalid_client_metadata' }, 400); }
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
        if (redirectUris.length === 0) return json({ error: 'invalid_redirect_uri' }, 400);
        const clientId = randomId();
        clients.set(clientId, { clientId, redirectUris, createdAt: Date.now() });
        return json({
          client_id: clientId,
          redirect_uris: redirectUris,
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          client_id_issued_at: Math.floor(Date.now() / 1000),
        }, 201);
      }

      if (url.pathname === '/authorize' && req.method === 'GET') {
        const clientId = url.searchParams.get('client_id') ?? '';
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const challenge = url.searchParams.get('code_challenge') ?? '';
        const method = url.searchParams.get('code_challenge_method') ?? '';
        const resource = url.searchParams.get('resource') ?? mcpUrl;
        const responseType = url.searchParams.get('response_type') ?? '';
        const client = clients.get(clientId);
        if (!client || !client.redirectUris.includes(redirectUri) || responseType !== 'code' || method !== 'S256' || !challenge) {
          return new Response('Invalid authorization request.', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
        const ticket = randomId();
        tickets.set(ticket, { challenge, expiresAt: Date.now() + 10 * 60 * 1000 });
        return new Response(consentPage({ clientId, redirectUri, state, challenge, method, resource, ticket }), {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }

      if (url.pathname === '/authorize' && req.method === 'POST') {
        const form = await req.formData();
        const clientId = String(form.get('client_id') ?? '');
        const redirectUri = String(form.get('redirect_uri') ?? '');
        const state = String(form.get('state') ?? '');
        const challenge = String(form.get('code_challenge') ?? '');
        const ticket = String(form.get('ticket') ?? '');
        const resource = String(form.get('resource') ?? mcpUrl);
        const decision = String(form.get('decision') ?? '');
        const client = clients.get(clientId);
        const ticketRow = tickets.get(ticket);
        tickets.delete(ticket);
        const target = new URL(redirectUri);
        if (state) target.searchParams.set('state', state);
        if (!client || !client.redirectUris.includes(redirectUri) || !ticketRow || ticketRow.expiresAt <= Date.now() || ticketRow.challenge !== challenge) {
          return new Response('This authorization request expired. Start again from Index.', {
            status: 400,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
        if (decision !== 'allow') {
          target.searchParams.set('error', 'access_denied');
          return Response.redirect(target.toString(), 302);
        }
        const code = randomId();
        codes.set(code, {
          code,
          clientId,
          redirectUri,
          challenge,
          resource,
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
        target.searchParams.set('code', code);
        return Response.redirect(target.toString(), 302);
      }

      if (url.pathname === '/token' && req.method === 'POST') {
        const form = await req.formData();
        const grant = String(form.get('grant_type') ?? '');
        const code = String(form.get('code') ?? '');
        const redirectUri = String(form.get('redirect_uri') ?? '');
        const clientId = String(form.get('client_id') ?? '');
        const verifier = String(form.get('code_verifier') ?? '');
        if (grant !== 'authorization_code') return json({ error: 'unsupported_grant_type' }, 400);
        const row = codes.get(code);
        codes.delete(code);
        if (!row || row.expiresAt <= Date.now()) return json({ error: 'invalid_grant', error_description: 'code expired or already used' }, 400);
        if (row.clientId !== clientId || row.redirectUri !== redirectUri) return json({ error: 'invalid_grant' }, 400);
        const expected = createHash('sha256').update(verifier).digest('base64url');
        if (!verifier || expected !== row.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
        const accessToken = randomId(32);
        tokens.set(accessToken, { token: accessToken, clientId, resource: row.resource, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
        return json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 24 * 60 * 60,
          scope: 'availability',
        });
      }

      if (url.pathname === DEV_TEST_MCP_PATH || url.pathname === `${DEV_TEST_MCP_PATH}/`) {
        const header = req.headers.get('authorization') ?? '';
        const token = header.replace(/^Bearer\s+/i, '').trim();
        const granted = token ? tokens.get(token) : undefined;
        if (!granted || granted.expiresAt <= Date.now()) {
          return new Response(JSON.stringify({ error: 'invalid_token' }), {
            status: 401,
            headers: {
              'Content-Type': 'application/json',
              'WWW-Authenticate': `Bearer realm="dev-test-calendar", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
              ...corsHeaders(),
            },
          });
        }
        if (req.method === 'GET') {
          return new Response('index dev test calendar MCP. POST JSON-RPC to /mcp with a bearer token.', {
            headers: { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders() },
          });
        }
        if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
        let message: Rpc;
        try { message = await req.json() as Rpc; } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }, 400); }
        const reply = handleMcp(message, invalidTools);
        if (reply === null) return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': 'dev-test-calendar', ...corsHeaders() } });
        return new Response(JSON.stringify(reply), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'dev-test-calendar', ...corsHeaders() },
        });
      }

      if (url.pathname === '/' && req.method === 'GET') {
        return new Response(`Dev Test Calendar MCP on ${mcpUrl}. Authorization is required.`, {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }

      return json({ error: 'not found' }, 404);
    },
  });

  const bindHost = server.hostname ?? hostname;
  const bindPort = server.port ?? port;
  const origin = originOf(bindHost, bindPort);
  return {
    hostname: bindHost,
    port: bindPort,
    origin,
    mcpUrl: `${origin}${DEV_TEST_MCP_PATH}`,
    stop: async () => { server.stop(true); },
  };
}

export default startDevTestCalendarMcp;
