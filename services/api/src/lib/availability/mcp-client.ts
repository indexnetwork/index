/**
 * Minimal Streamable HTTP MCP client (JSON or SSE responses).
 * @modelcontextprotocol/sdk is not a dependency in this repo; this follows the
 * same JSON-RPC approach as `lib/network-mcp/network-mcp.client.ts`.
 */
import { log } from '../log';

const logger = log.lib.from('availability/mcp-client');
const TIMEOUT_MS = 12_000;
const PROTOCOL_VERSION = '2025-06-18';

export interface McpAuth {
  /** Header name. Defaults to Authorization when a token is set. */
  header?: string | null;
  token?: string | null;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  isError?: boolean;
  text: string;
  raw: unknown;
}

interface RpcReply {
  session?: string;
  result?: unknown;
}

function authHeaders(auth?: McpAuth): Record<string, string> {
  if (!auth?.token) return {};
  const header = (auth.header || 'Authorization').trim() || 'Authorization';
  const value = header.toLowerCase() === 'authorization' && !/^(bearer|basic)\s/i.test(auth.token)
    ? `Bearer ${auth.token}`
    : auth.token;
  return { [header]: value };
}

function parseSseOrJson(body: string, id?: number): { result?: unknown; error?: { message?: string } } {
  const trimmed = body.trimStart();
  if (trimmed.startsWith('{')) {
    return JSON.parse(body) as { result?: unknown; error?: { message?: string } };
  }
  const messages = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()) as { id?: number; result?: unknown; error?: { message?: string } });
  const reply = id === undefined ? messages[0] : messages.find((m) => m.id === id) ?? messages[0];
  return reply ?? {};
}

async function rpc(
  url: string,
  auth: McpAuth | undefined,
  session: string | undefined,
  message: { id?: number; method: string; params?: unknown },
): Promise<RpcReply> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
      ...authHeaders(auth),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`MCP server answered ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const body = await res.text();
  if (!body && message.id === undefined) {
    return { session: res.headers.get('mcp-session-id') ?? session };
  }
  const reply = parseSseOrJson(body, message.id);
  if (reply?.error) throw new Error(reply.error.message ?? 'MCP error');
  return { session: res.headers.get('mcp-session-id') ?? session, result: reply?.result };
}

function serverNameFromInitialize(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const name = (result as { serverInfo?: { name?: unknown } }).serverInfo?.name;
  if (typeof name !== 'string') return undefined;
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

export async function listMcpTools(url: string, auth?: McpAuth): Promise<{ tools: McpTool[]; session?: string; serverName?: string }> {
  const init = await rpc(url, auth, undefined, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'index-network', version: '1' } },
  });
  await rpc(url, auth, init.session, { method: 'notifications/initialized' }).catch((err) => {
    logger.verbose('initialized notification failed', { error: err instanceof Error ? err.message : String(err) });
  });
  const listed = await rpc(url, auth, init.session, { id: 2, method: 'tools/list' });
  const tools = ((listed.result as { tools?: McpTool[] } | undefined)?.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  return { tools, session: listed.session ?? init.session, serverName: serverNameFromInitialize(init.result) };
}

export async function callMcpTool(
  url: string,
  auth: McpAuth | undefined,
  name: string,
  args: Record<string, unknown> = {},
  session?: string,
): Promise<McpToolCallResult> {
  let activeSession = session;
  if (!activeSession) {
    const init = await rpc(url, auth, undefined, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'index-network', version: '1' } },
    });
    activeSession = init.session;
    await rpc(url, auth, activeSession, { method: 'notifications/initialized' }).catch(() => undefined);
  }
  const { result } = await rpc(url, auth, activeSession, {
    id: 3,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const payload = result as { isError?: boolean; content?: { type: string; text?: string }[] } | undefined;
  const text = (payload?.content ?? [])
    .filter((part) => part.type === 'text' && part.text)
    .map((part) => part.text as string)
    .join('\n')
    .trim();
  return { isError: !!payload?.isError, text, raw: result };
}

const AVAILABILITY_TOOL_NAMES = ['free_busy', 'freebusy', 'list_events', 'list-events', 'get_events', 'list_calendars'];

export function pickAvailabilityTool(tools: McpTool[], preferred?: string): string | undefined {
  if (preferred && tools.some((tool) => tool.name === preferred)) return preferred;
  const lower = new Map(tools.map((tool) => [tool.name.toLowerCase(), tool.name]));
  for (const name of AVAILABILITY_TOOL_NAMES) {
    const found = lower.get(name);
    if (found) return found;
  }
  return tools[0]?.name;
}
