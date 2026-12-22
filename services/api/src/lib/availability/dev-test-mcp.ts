/**
 * Client helpers for the local Dev Test Calendar MCP authorization flow.
 * Discovery, registration, PKCE, and the availability tool contract.
 */
import { codeChallenge, newCodeVerifier, newOAuthState } from './google-oauth';
import { callMcpTool, listMcpTools, type McpTool, type McpToolCallResult } from './mcp-client';
import { DEV_TEST_AVAILABILITY_TOOL, DEV_TEST_MCP_DEFAULT_HOST, DEV_TEST_MCP_DEFAULT_PORT, DEV_TEST_MCP_PATH } from './dev-test-mcp-server';
import { mcpOAuthRedirectUri } from './mcp-oauth';

export { DEV_TEST_AVAILABILITY_TOOL, codeChallenge, newCodeVerifier, newOAuthState };

const TIMEOUT_MS = 12_000;

export function devTestMcpOrigin(): string {
  const raw = process.env.DEV_TEST_MCP_URL?.trim() || process.env.MOCK_CALENDAR_MCP_URL?.trim();
  if (raw) return raw.replace(/\/+$/, '').replace(/\/mcp$/, '');
  const host = process.env.MOCK_CALENDAR_MCP_HOST || DEV_TEST_MCP_DEFAULT_HOST;
  const port = process.env.MOCK_CALENDAR_MCP_PORT || String(DEV_TEST_MCP_DEFAULT_PORT);
  return `http://${host}:${port}`;
}

export function devTestMcpUrl(origin = devTestMcpOrigin()): string {
  return `${origin.replace(/\/+$/, '')}${DEV_TEST_MCP_PATH}`;
}

export function devTestRedirectUri(): string {
  return mcpOAuthRedirectUri();
}

export function webAppOrigin(): string {
  const raw = (process.env.WEB_APP_URL || 'http://localhost:3002').replace(/\/+$/, '');
  if (process.env.NODE_ENV !== 'production' && /index\.network$/i.test(raw.replace(/^https?:\/\//, ''))) {
    return 'http://localhost:3002';
  }
  return raw;
}

export function devTestCallbackPageUrl(status: string, message?: string): string {
  const url = new URL('/integrations/callback', webAppOrigin());
  url.searchParams.set('status', status);
  if (message) url.searchParams.set('message', message);
  return url.toString();
}

export type DiscoveredAuth = {
  origin: string;
  mcpUrl: string;
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
};

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Discovery failed at ${url} (${res.status}).`);
  return (await res.json()) as Record<string, unknown>;
}

export async function discoverDevTestAuthorization(origin = devTestMcpOrigin()): Promise<DiscoveredAuth> {
  const mcpUrl = devTestMcpUrl(origin);
  const resource = await getJson(`${origin}/.well-known/oauth-protected-resource`);
  const servers = Array.isArray(resource.authorization_servers) ? resource.authorization_servers.map(String) : [];
  const authorizationServer = (servers[0] || origin).replace(/\/+$/, '');
  const as = await getJson(`${authorizationServer}/.well-known/oauth-authorization-server`);
  const authorizationEndpoint = String(as.authorization_endpoint ?? '');
  const tokenEndpoint = String(as.token_endpoint ?? '');
  const registrationEndpoint = String(as.registration_endpoint ?? '');
  if (!authorizationEndpoint || !tokenEndpoint || !registrationEndpoint) {
    throw new Error('Authorization server metadata is missing endpoints.');
  }
  return { origin, mcpUrl, authorizationServer, authorizationEndpoint, tokenEndpoint, registrationEndpoint };
}

export async function registerDevTestClient(registrationEndpoint: string, redirectUri: string): Promise<string> {
  const res = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Index',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'availability',
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Dynamic client registration failed (${res.status}).`);
  const body = (await res.json()) as { client_id?: string };
  if (!body.client_id) throw new Error('Dynamic client registration did not return a client_id.');
  return body.client_id;
}

export function buildDevTestAuthorizeUrl(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  verifier: string;
  resource: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: 'availability',
    state: opts.state,
    code_challenge: codeChallenge(opts.verifier),
    code_challenge_method: 'S256',
    resource: opts.resource,
  });
  return `${opts.authorizationEndpoint}?${params.toString()}`;
}

export async function exchangeDevTestCode(opts: {
  tokenEndpoint: string;
  clientId: string;
  redirectUri: string;
  code: string;
  verifier: string;
}): Promise<{ accessToken: string; expiresIn?: number }> {
  const res = await fetch(opts.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: opts.code,
      redirect_uri: opts.redirectUri,
      client_id: opts.clientId,
      code_verifier: opts.verifier,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.access_token) {
    throw new Error(body.error_description || body.error || 'Token exchange failed.');
  }
  return { accessToken: body.access_token, expiresIn: body.expires_in };
}

function schemaProperties(tool: McpTool): Record<string, unknown> {
  const schema = tool.inputSchema ?? {};
  const properties = schema.properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {};
}

function schemaRequired(tool: McpTool): string[] {
  const required = tool.inputSchema?.required;
  return Array.isArray(required) ? required.map(String) : [];
}

function hasProp(properties: Record<string, unknown>, names: string[]): boolean {
  const keys = Object.keys(properties).map((key) => key.toLowerCase());
  return names.some((name) => keys.includes(name.toLowerCase()));
}

/** A tool satisfies the contract when it takes start, end, and timezone. */
export function toolSatisfiesAvailabilityContract(tool: McpTool): boolean {
  const properties = schemaProperties(tool);
  if (!hasProp(properties, ['start', 'timeMin']) || !hasProp(properties, ['end', 'timeMax']) || !hasProp(properties, ['timezone', 'timeZone'])) {
    return false;
  }
  const required = schemaRequired(tool);
  if (required.length === 0) return true;
  const lower = required.map((name) => name.toLowerCase());
  const has = (names: string[]) => names.some((name) => lower.includes(name.toLowerCase()));
  return has(['start', 'timeMin']) && has(['end', 'timeMax']) && has(['timezone', 'timeZone']);
}

export function pickAvailabilityContractTool(tools: McpTool[]): McpTool | undefined {
  return tools.find((tool) => tool.name === DEV_TEST_AVAILABILITY_TOOL && toolSatisfiesAvailabilityContract(tool))
    ?? tools.find((tool) => toolSatisfiesAvailabilityContract(tool));
}

export function parseAvailabilityToolResult(text: string): { busy: { start: string; end: string }[]; timeZone?: string } | null {
  try {
    const parsed = JSON.parse(text) as { busy?: unknown; timeZone?: unknown; timezone?: unknown };
    if (!Array.isArray(parsed.busy)) return null;
    const busy = parsed.busy.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const row = item as { start?: unknown; end?: unknown };
      if (typeof row.start !== 'string' || typeof row.end !== 'string') return [];
      return [{ start: row.start, end: row.end }];
    });
    if (busy.length !== parsed.busy.length && parsed.busy.length > 0 && busy.length === 0) return null;
    const timeZone = typeof parsed.timeZone === 'string'
      ? parsed.timeZone
      : typeof parsed.timezone === 'string' ? parsed.timezone : undefined;
    return { busy, timeZone };
  } catch {
    return null;
  }
}

export async function validateAvailabilityTool(
  mcpUrl: string,
  accessToken: string,
  window: { start: string; end: string; timezone?: string },
): Promise<{ tool: string; call: McpToolCallResult; data: { busy: { start: string; end: string }[]; timeZone?: string } }> {
  const { tools, session } = await listMcpTools(mcpUrl, { token: accessToken });
  const tool = pickAvailabilityContractTool(tools);
  if (!tool) {
    throw new Error('No MCP tool satisfies the availability contract (start, end, timezone in; busy blocks out).');
  }
  const call = await callMcpTool(mcpUrl, { token: accessToken }, tool.name, {
    start: window.start,
    end: window.end,
    timezone: window.timezone ?? 'America/Chicago',
  }, session);
  if (call.isError) throw new Error('The availability tool failed its test call.');
  const data = parseAvailabilityToolResult(call.text);
  if (!data) throw new Error('The availability tool did not return busy blocks.');
  return { tool: tool.name, call, data };
}
