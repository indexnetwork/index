/**
 * Generic MCP authorization helpers: protected-resource discovery,
 * dynamic client registration, PKCE, token refresh, and capability mapping.
 * Product-specific server names do not belong here; callers pass a URL.
 */
import { isProductionLike } from '../plugins/registry';
import { API_URL } from '../betterauth/betterauth';
import { codeChallenge, newCodeVerifier, newOAuthState } from './google-oauth';
import { listMcpTools, type McpTool } from './mcp-client';

export { codeChallenge, newCodeVerifier, newOAuthState };

const TIMEOUT_MS = 12_000;
const PREFERRED_SCOPES = ['openid', 'profile', 'email', 'offline_access'];

export type McpAuthType = 'mcp_oauth' | 'api_key' | 'none';

export type CustomMcpToolMapping = {
  capability: string;
  tool: string;
  args: Record<string, string>;
  timezone?: string;
  output?: { busyPath?: string };
};

export function customMcpServersEnabled(): boolean {
  if (isProductionLike()) return false;
  return process.env.ENABLE_CUSTOM_MCP_SERVERS === 'true';
}

export function mcpOAuthRedirectUri(): string {
  const base = (process.env.API_URL || API_URL).replace(/\/+$/, '');
  return `${base}/api/integrations/mcp/callback`;
}

export function webAppOrigin(): string {
  const raw = (process.env.WEB_APP_URL || 'http://localhost:3002').replace(/\/+$/, '');
  if (process.env.NODE_ENV !== 'production') {
    try {
      const host = new URL(raw).hostname;
      if (host === 'index.network' || host.endsWith('.index.network')) return 'http://localhost:3002';
    } catch {
      return 'http://localhost:3002';
    }
  }
  return raw;
}

export function mcpCallbackPageUrl(status: string, params?: Record<string, string | undefined>): string {
  const url = new URL('/integrations/callback', webAppOrigin());
  url.searchParams.set('status', status);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}

export function assertMcpServerUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('Enter a valid http or https URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('The server URL must be http or https.');
  }
  const host = parsed.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol === 'http:' && !local) {
    throw new Error('http is only allowed for localhost URLs.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

/** Parse RFC 6750 WWW-Authenticate, including resource_metadata. */
export function parseWwwAuthenticate(header: string | null | undefined): Record<string, string> {
  if (!header) return {};
  const result: Record<string, string> = {};
  const scheme = header.match(/^\s*([A-Za-z]+)/);
  if (scheme) result.scheme = scheme[1]!;
  const re = /([a-zA-Z0-9_]+)=(?:"((?:\\.|[^"])*)"|([^\s,]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(header))) {
    result[match[1]!] = (match[2] ?? match[3] ?? '').replace(/\\"/g, '"');
  }
  return result;
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Discovery failed at ${url} (${res.status}).`);
  return (await res.json()) as Record<string, unknown>;
}

export type McpProbeResult = {
  url: string;
  authType: McpAuthType;
  status: number;
  resourceMetadataUrl?: string;
};

export async function probeMcpServer(url: string, auth?: { token?: string; header?: string }): Promise<McpProbeResult> {
  const target = assertMcpServerUrl(url);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (auth?.token) {
    const header = (auth.header || 'Authorization').trim() || 'Authorization';
    const value = header.toLowerCase() === 'authorization' && !/^(bearer|basic)\s/i.test(auth.token)
      ? `Bearer ${auth.token}`
      : auth.token;
    headers[header] = value;
  }
  const res = await fetch(target, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'index-network', version: '1' } },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const www = res.headers.get('www-authenticate');
  const parsed = parseWwwAuthenticate(www);
  const resourceMetadataUrl = parsed.resource_metadata;
  if (res.status === 401 && resourceMetadataUrl) {
    return { url: target, authType: 'mcp_oauth', status: 401, resourceMetadataUrl };
  }
  if (res.status === 401) {
    return { url: target, authType: 'api_key', status: 401 };
  }
  if (res.ok || res.status === 202) {
    return { url: target, authType: 'none', status: res.status };
  }
  throw new Error(`The server responded with ${res.status}.`);
}

export type DiscoveredMcpAuth = {
  mcpUrl: string;
  resource: string;
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  scopes: string[];
};

export async function discoverMcpOAuth(mcpUrl: string, resourceMetadataUrl?: string): Promise<DiscoveredMcpAuth> {
  const target = assertMcpServerUrl(mcpUrl);
  const metadataUrl = resourceMetadataUrl
    || `${new URL(target).origin}/.well-known/oauth-protected-resource`;
  const resource = await getJson(metadataUrl);
  const resourceId = String(resource.resource ?? target);
  const servers = Array.isArray(resource.authorization_servers) ? resource.authorization_servers.map(String) : [];
  const authorizationServer = (servers[0] || new URL(target).origin).replace(/\/+$/, '');
  const as = await getJson(`${authorizationServer}/.well-known/oauth-authorization-server`);
  const authorizationEndpoint = String(as.authorization_endpoint ?? '');
  const tokenEndpoint = String(as.token_endpoint ?? '');
  const registrationEndpoint = String(as.registration_endpoint ?? '');
  if (!authorizationEndpoint || !tokenEndpoint || !registrationEndpoint) {
    throw new Error('Authorization server metadata is missing endpoints.');
  }
  const supported = Array.isArray(as.scopes_supported) ? as.scopes_supported.map(String) : [];
  const preferred = PREFERRED_SCOPES.filter((scope) => supported.includes(scope));
  const scopes = supported.length > 0 ? (preferred.length > 0 ? preferred : supported) : PREFERRED_SCOPES;
  return {
    mcpUrl: target,
    resource: resourceId,
    authorizationServer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    scopes,
  };
}

export async function registerPublicClient(registrationEndpoint: string, redirectUri: string, scopes: string[]): Promise<string> {
  const res = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Index',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: scopes.join(' '),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Dynamic client registration failed (${res.status}).`);
  const body = (await res.json()) as { client_id?: string };
  if (!body.client_id) throw new Error('Dynamic client registration did not return a client_id.');
  return body.client_id;
}

export function buildMcpAuthorizeUrl(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  verifier: string;
  resource: string;
  scopes: string[];
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: opts.scopes.join(' '),
    state: opts.state,
    code_challenge: codeChallenge(opts.verifier),
    code_challenge_method: 'S256',
    resource: opts.resource,
  });
  return `${opts.authorizationEndpoint}?${params.toString()}`;
}

export type McpTokenSet = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
};

export async function exchangeMcpCode(opts: {
  tokenEndpoint: string;
  clientId: string;
  redirectUri: string;
  code: string;
  verifier: string;
}): Promise<McpTokenSet> {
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
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.access_token) {
    throw new Error(body.error_description || body.error || 'Token exchange failed.');
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : undefined,
    tokenEndpoint: opts.tokenEndpoint,
    clientId: opts.clientId,
  };
}

export async function refreshMcpToken(tokens: McpTokenSet): Promise<McpTokenSet> {
  if (!tokens.refreshToken) throw new Error('No refresh token is stored for this connection.');
  const res = await fetch(tokens.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.access_token) {
    throw new Error(body.error_description || body.error || 'Token refresh failed.');
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token || tokens.refreshToken,
    expiresAt: typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : undefined,
    tokenEndpoint: tokens.tokenEndpoint,
    clientId: tokens.clientId,
  };
}

export function serializeMcpTokens(tokens: McpTokenSet): string {
  return JSON.stringify({
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    expires_at: tokens.expiresAt,
    token_endpoint: tokens.tokenEndpoint,
    client_id: tokens.clientId,
  });
}

export function parseMcpTokens(raw: string, fallback?: { tokenEndpoint?: string; clientId?: string }): McpTokenSet | { accessToken: string } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.access_token === 'string') {
      return {
        accessToken: parsed.access_token,
        refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : undefined,
        expiresAt: typeof parsed.expires_at === 'number' ? parsed.expires_at : undefined,
        tokenEndpoint: typeof parsed.token_endpoint === 'string' ? parsed.token_endpoint : (fallback?.tokenEndpoint ?? ''),
        clientId: typeof parsed.client_id === 'string' ? parsed.client_id : (fallback?.clientId ?? ''),
      };
    }
  } catch {
    // Legacy connections stored a bare access token.
  }
  return { accessToken: raw };
}

function schemaProperties(tool: McpTool): Record<string, unknown> {
  const schema = tool.inputSchema ?? {};
  const properties = schema.properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {};
}

function looksLikeDateTime(name: string, spec: unknown): boolean {
  const lower = name.toLowerCase();
  if (['from', 'to', 'start', 'end', 'timemin', 'timemax', 'time_min', 'time_max', 'after', 'before'].includes(lower)) return true;
  if (typeof spec !== 'object' || !spec) return false;
  const row = spec as { format?: unknown; description?: unknown };
  const format = typeof row.format === 'string' ? row.format.toLowerCase() : '';
  const description = typeof row.description === 'string' ? row.description.toLowerCase() : '';
  return format.includes('date') || description.includes('iso') || description.includes('timestamp');
}

function startLike(name: string): boolean {
  return ['from', 'start', 'timemin', 'time_min', 'after', 'timeMin'].includes(name) || name.toLowerCase() === 'from';
}

function endLike(name: string): boolean {
  return ['to', 'end', 'timemax', 'time_max', 'before', 'timeMax'].includes(name) || name.toLowerCase() === 'to';
}

function timezoneLike(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'timezone' || lower === 'time_zone' || lower === 'tz';
}

function availabilityToolScore(tool: McpTool): number {
  const name = tool.name.toLowerCase();
  let score = 0;
  if (name.includes('free') || name.includes('busy') || name.includes('availability')) score += 3;
  if (name.includes('list')) score += 1;
  return score;
}

/** Infer an availability mapping from a tool's advertised name and input schema. */
export function suggestAvailabilityMapping(tool: McpTool): CustomMcpToolMapping | null {
  const properties = schemaProperties(tool);
  const names = Object.keys(properties);
  const dateNames = names.filter((name) => looksLikeDateTime(name, properties[name]));
  const start = dateNames.find((name) => startLike(name)) ?? dateNames[0];
  const end = dateNames.find((name) => endLike(name) && name !== start) ?? dateNames.find((name) => name !== start);
  if (!start || !end) return null;
  const timezoneArg = names.find((name) => timezoneLike(name));
  const args: Record<string, string> = { start, end };
  if (timezoneArg) args.timezone = timezoneArg;
  return {
    capability: 'availability',
    tool: tool.name,
    args,
    timezone: timezoneArg ?? 'offset_in_args',
    output: { busyPath: 'busy' },
  };
}

export function suggestCapabilityMappings(tools: McpTool[]): CustomMcpToolMapping[] {
  const candidates = tools
    .map((tool) => ({ tool, mapping: suggestAvailabilityMapping(tool), score: availabilityToolScore(tool) }))
    .filter((row): row is { tool: McpTool; mapping: CustomMcpToolMapping; score: number } => row.mapping !== null)
    .sort((a, b) => b.score - a.score);
  const best = candidates[0];
  return best ? [best.mapping] : [];
}

export function mappedToolArguments(
  mapping: CustomMcpToolMapping,
  window: { start: string; end: string; timezone?: string },
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (mapping.args.start) args[mapping.args.start] = window.start;
  if (mapping.args.end) args[mapping.args.end] = window.end;
  if (mapping.args.timezone) args[mapping.args.timezone] = window.timezone ?? 'America/Chicago';
  return args;
}

export function readBusyBlocks(payload: unknown, busyPath = 'busy'): { busy: { start: string; end: string }[]; timeZone?: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const parts = busyPath.split('.').filter(Boolean);
  let cursor: unknown = payload;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return null;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (!Array.isArray(cursor)) return null;
  const busy = cursor.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as { start?: unknown; end?: unknown };
    if (typeof row.start !== 'string' || typeof row.end !== 'string') return [];
    return [{ start: row.start, end: row.end }];
  });
  const root = payload as { timeZone?: unknown; timezone?: unknown };
  const timeZone = typeof root.timeZone === 'string' ? root.timeZone : typeof root.timezone === 'string' ? root.timezone : undefined;
  return { busy, timeZone };
}

export async function listToolsWithToken(mcpUrl: string, accessToken: string): Promise<McpTool[]> {
  const { tools } = await listMcpTools(mcpUrl, { token: accessToken });
  return tools;
}
