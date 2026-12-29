import { readFileSync } from 'node:fs';

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';

import { eq } from 'drizzle-orm';

import { getRedisClient } from '../../adapters/cache.adapter';
import { authenticateApiKey, SessionOnlyGuard } from '../../guards/auth.guard';
import { oauthApplications } from '../../schemas/database.schema';
import { userService } from '../../services/user.service';
import { knownMcpClientName } from '../betterauth/mcp-known-clients';
import db from '../drizzle/drizzle';
import { log } from '../log';

import { attachWidgetsToTools, mcpAppsEnabled, registerWidgetResources, stripStructuredContent } from './apps/mcp.apps';
import { registerEventTools, registerMcpEvents } from './mcp.events';
import { registerSeatTools, seatWakeEvent } from './mcp.seat';
import { mcpInstructions } from './mcp.instructions';
import { checkProfile } from './mcp.profile';
import { instrumentMcpServer, logMcpInitialize, type RpcMessage } from './mcp.telemetry';
import { registerMcpTools } from './mcp.tools';
import { mcpLastCallKey, type McpCredential, type McpPrincipal } from './mcp.types';

// `src/` and `dist/` sit at the same depth, and `package.json` is outside `rootDir`, so it cannot be imported.
const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

const WEB_APP_URL = (process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '');

const logger = log.lib.from('mcp/mcp.server');

/** Methods whose result carries the instructions, and the one that ends onboarding. */
const INSTRUCTION_METHODS = new Set(['initialize', 'server/discover']);
const TOOL_CALL = 'tools/call';

/**
 * An MCP OAuth access token is an opaque string, so a failed session check
 * still has to look it up. Expired rows are rejected so the client refreshes.
 */
async function authenticateMcpOAuthToken(request: Request): Promise<McpPrincipal | null> {
  try {
    const { auth } = await import('../betterauth/auth.instance');
    const session = await auth.api.getMcpSession({ headers: request.headers });
    if (!session?.userId) return null;
    const expiresAt = new Date(session.accessTokenExpiresAt).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    return { userId: session.userId, authKind: 'session', credential: { kind: 'oauth', id: session.clientId } };
  } catch {
    // Do not attach the SDK error: authentication failures must never carry a raw token into logs or Sentry.
    throw new Error('Session verification failed');
  }
}

/** Authenticate `/mcp` with a Better Auth session, an MCP OAuth access token, or an API key. */
export async function authenticateMcpRequest(request: Request): Promise<McpPrincipal | null> {
  const authorization = request.headers.get('Authorization');
  if (authorization?.startsWith('Bearer ')) {
    try {
      const user = await SessionOnlyGuard(request);
      return {
        userId: user.id,
        authKind: 'session',
        ...(user.sessionId && { credential: { kind: 'session', id: user.sessionId } }),
      };
    } catch (error) {
      if (error instanceof Error && (
        error.message === 'Access token required'
        || error.message === 'Invalid or expired access token'
      )) return authenticateMcpOAuthToken(request);
      // Do not attach the SDK error: authentication failures must never carry a raw token into logs or Sentry.
      // eslint-disable-next-line preserve-caught-error
      throw new Error('Session verification failed');
    }
  }

  const apiKey = request.headers.get('x-api-key');
  if (!apiKey) return null;

  try {
    const user = await authenticateApiKey(request, apiKey);
    // A steward key is good only for its network's steward routes, never MCP.
    if (user.stewardNetworkId !== undefined) return null;
    return {
      userId: user.id,
      authKind: 'api_key',
      ...(user.apiKeyId && { credential: { kind: 'api_key', id: user.apiKeyId } }),
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'Invalid API key') return null;
    // Do not attach the SDK error: authentication failures must never carry a raw key into logs or Sentry.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('API key verification failed');
  }
}

/** JSON-RPC messages in one POST body, single or batched. Anything unreadable yields none. */
async function parseRpcMessages(request: Request): Promise<RpcMessage[]> {
  if (request.method !== 'POST') return [];
  try {
    const body: unknown = await request.clone().json();
    return (Array.isArray(body) ? body : [body])
      .filter((message): message is Record<string, unknown> => Boolean(message) && typeof message === 'object')
      .map((message) => ({
        method: typeof message.method === 'string' ? message.method : undefined,
        params: message.params && typeof message.params === 'object' ? (message.params as Record<string, unknown>) : undefined,
      }));
  } catch {
    return [];
  }
}

/**
 * Where this request should carry onboarding: the handshake's instructions, or
 * the result of the owner's first tool call. Onboarding lasts until that call,
 * so a client that probes the server more than once still sees it, and later
 * sessions don't.
 */
async function firstConnection(messages: RpcMessage[], principal: McpPrincipal): Promise<'instructions' | 'result' | null> {
  const methods = messages.map((message) => message.method).filter((method): method is string => typeof method === 'string');
  const handshake = methods.some((method) => INSTRUCTION_METHODS.has(method));
  const toolCall = methods.includes(TOOL_CALL);
  if (!handshake && !toolCall) return null;
  try {
    if (await userService.isMcpOnboarded(principal.userId)) return null;
    if (!toolCall) return 'instructions';
    await userService.markMcpOnboarded(principal.userId);
    return 'result';
  } catch (error) {
    // Onboarding is a nicety: a failed read must never break the connection.
    logger.warn('MCP onboarding state unavailable', { userId: principal.userId, error: String(error) });
    return null;
  }
}

/**
 * Whether the credential is ChatGPT's own OAuth client: its redirect goes to
 * chatgpt.com, which a client can't claim by name alone.
 */
async function isChatGptClient(credential: McpCredential | undefined): Promise<boolean> {
  if (credential?.kind !== 'oauth') return false;
  const known = chatGptClients.get(credential.id);
  if (known !== undefined) return known;
  try {
    const [row] = await db.select({ urls: oauthApplications.redirectUrls }).from(oauthApplications)
      .where(eq(oauthApplications.clientId, credential.id)).limit(1);
    const chatgpt = (row?.urls ?? '').split(/[\s,]+/).some((url) => knownMcpClientName(url) === 'ChatGPT');
    chatGptClients.set(credential.id, chatgpt);
    return chatgpt;
  } catch {
    // Not cached: the next request looks again.
    return false;
  }
}

/** OAuth client id → is ChatGPT's. Redirect URLs don't change once registered. */
const chatGptClients = new Map<string, boolean>();

/** Build a fresh owner-scoped MCP server for one stateless HTTP request. */
function createIndexMcpServer(
  principal: McpPrincipal,
  onboarding: 'instructions' | 'result' | null,
  profileMissing: McpPrincipal['profileMissing'] | null,
  chatgpt: boolean,
): McpServer {
  const server = new McpServer({
    name: 'index',
    title: 'Index',
    version,
    websiteUrl: WEB_APP_URL,
    // The bare mark, one colour per host theme (ChatGPT's sidebar shows it at 24px).
    // PNGs first for hosts that skip SVG; dark first for hosts that ignore `theme`.
    icons: (['dark', 'light'] as const).flatMap((theme) => [
      { src: `${WEB_APP_URL}/app-icon-${theme}.png`, mimeType: 'image/png', sizes: ['512x512'], theme },
      { src: `${WEB_APP_URL}/app-icon-${theme}.svg`, mimeType: 'image/svg+xml', sizes: ['any'], theme },
    ]),
  }, { instructions: mcpInstructions(onboarding === 'instructions') });
  instrumentMcpServer(server, principal);
  // The Index app is ChatGPT's alone (its sidebar); other hosts get text with links.
  if (chatgpt) {
    attachWidgetsToTools(server);
    registerWidgetResources(server);
  } else {
    stripStructuredContent(server);
  }
  registerMcpTools(server, {
    ...principal,
    ...(onboarding === 'result' && { onboarding: true }),
    ...(profileMissing && { profileMissing }),
  }, chatgpt);
  registerMcpEvents(server, principal, seatWakeEvent(principal));
  registerEventTools(server, principal);
  registerSeatTools(server, principal);
  return server;
}

/** Stamp the user's last MCP call; never blocks or fails the request. */
function stampLastCall(userId: string): void {
  getRedisClient().set(mcpLastCallKey(userId), String(Date.now()), 'EX', 7 * 24 * 60 * 60)
    .catch((error: unknown) => logger.warn('MCP last-call stamp failed', { userId, error: String(error) }));
}

/** Serve one stateless MCP request, in either protocol era, with no protocol session state. */
export async function handleMcpRequest(request: Request, principal: McpPrincipal): Promise<Response> {
  const messages = await parseRpcMessages(request);
  stampLastCall(principal.userId);
  logMcpInitialize(messages, principal);
  const onboarding = await firstConnection(messages, principal);
  const profileMissing = await checkProfile(messages, principal, onboarding === 'result');
  const chatgpt = mcpAppsEnabled() && await isChatGptClient(principal.credential);
  const handler = createMcpHandler(() => createIndexMcpServer(principal, onboarding, profileMissing, chatgpt));
  return handler.fetch(request);
}
