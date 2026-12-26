import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';

import * as schema from '../../schemas/database.schema';
import { log } from '../log';
import { setSpanAttributes } from '../sentry-performance';

import type { McpPrincipal } from './mcp.types';

const logger = log.lib.from('mcp/mcp.telemetry');

const MAX_CODE_LEN = 64;
const MAX_CLIENT_META_LEN = 120;

export interface McpToolCallRecord {
  userId: string;
  authKind: 'oauth' | 'api_key' | 'session';
  credentialId: string | null;
  tool: string;
  ok: boolean;
  errorCode: string | null;
  durationMs: number;
}

export interface RpcMessage {
  method?: string;
  params?: Record<string, unknown>;
}

/** Extract only the machine `code` field from an `mcpError` JSON result, never user text. */
export function extractMcpErrorCode(result: CallToolResult | undefined): string | null {
  if (!result?.isError) return null;
  const first = result.content?.[0];
  if (first?.type !== 'text') return 'unknown_error';
  try {
    const parsed = JSON.parse(first.text) as { code?: unknown };
    if (typeof parsed.code === 'string' && parsed.code.trim()) {
      return parsed.code.trim().slice(0, MAX_CODE_LEN);
    }
  } catch {
    // Non-JSON error body from an SDK check.
  }
  return 'unknown_error';
}

function principalMeta(principal: McpPrincipal): { authKind: McpToolCallRecord['authKind']; credentialId: string | null } {
  return {
    authKind: principal.credential?.kind ?? principal.authKind,
    credentialId: principal.credential?.id ?? null,
  };
}

/** Best-effort log + Sentry span + DB insert for one MCP tool call. Never throws. */
export function recordMcpToolCall(record: McpToolCallRecord): void {
  setSpanAttributes({
    'mcp.tool': record.tool,
    'mcp.auth_kind': record.authKind,
    'mcp.ok': record.ok,
    ...(record.errorCode ? { 'mcp.error_code': record.errorCode } : {}),
  });

  logger.info('MCP tool call', {
    tool: record.tool,
    userId: record.userId,
    authKind: record.authKind,
    credentialId: record.credentialId,
    ok: record.ok,
    ...(record.errorCode ? { errorCode: record.errorCode } : {}),
    durationMs: record.durationMs,
  });

  if (process.env.NODE_ENV === 'test') return;

  void import('../drizzle/drizzle')
    .then(({ default: db }) => db.insert(schema.mcpToolCalls).values({
      userId: record.userId,
      authKind: record.authKind,
      credentialId: record.credentialId,
      tool: record.tool,
      ok: record.ok,
      errorCode: record.errorCode,
      durationMs: record.durationMs,
    }))
    .catch((error: unknown) => {
      logger.warn('MCP tool call telemetry insert failed', {
        tool: record.tool,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

/** Record the caller's activity for dormancy. Never throws; skipped under test. */
async function markOwnerActive(userId: string): Promise<void> {
  if (process.env.NODE_ENV === 'test') return;
  try {
    const { markActive } = await import('../../adapters/dormancy.database.adapter');
    await markActive(userId);
  } catch {
    // Activity is best-effort; the tool call goes ahead regardless.
  }
}

/** Wrap `server.registerTool` on one HTTP MCP server so every tool call is timed and recorded. */
export function instrumentMcpServer(
  server: McpServer,
  principal: McpPrincipal,
  record: (entry: McpToolCallRecord) => void = recordMcpToolCall,
): void {
  const originalRegisterTool = server.registerTool.bind(server);
  const { authKind, credentialId } = principalMeta(principal);

  server.registerTool = ((name: string, config: unknown, cb: (...args: unknown[]) => unknown) => {
    const wrapped = async (...args: unknown[]) => {
      // The owner's own agent calling is the owner acting: a quiet owner is
      // active again before this call reads anything, so discovery sees them.
      await markOwnerActive(principal.userId);
      const start = performance.now();
      let ok = false;
      let errorCode: string | null = 'unhandled_error';
      try {
        const result = (await cb(...args)) as CallToolResult;
        ok = result?.isError !== true;
        errorCode = ok ? null : extractMcpErrorCode(result);
        return result;
      } finally {
        record({
          userId: principal.userId,
          authKind,
          credentialId,
          tool: name,
          ok,
          errorCode,
          durationMs: Math.max(0, Math.round(performance.now() - start)),
        });
      }
    };
    return (originalRegisterTool as (n: string, c: unknown, h: unknown) => unknown)(name, config, wrapped);
  }) as McpServer['registerTool'];
}

function shortString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_CLIENT_META_LEN) : undefined;
}

/** Log client identity from `initialize` / `server/discover` handshakes without storing payloads. */
export function logMcpInitialize(messages: RpcMessage[], principal: McpPrincipal): void {
  const { authKind, credentialId } = principalMeta(principal);
  for (const msg of messages) {
    if (msg.method !== 'initialize' && msg.method !== 'server/discover') continue;
    const clientInfo = msg.params?.clientInfo && typeof msg.params.clientInfo === 'object'
      ? (msg.params.clientInfo as Record<string, unknown>)
      : undefined;
    const clientName = shortString(clientInfo?.name);
    const clientVersion = shortString(clientInfo?.version);
    const protocolVersion = shortString(msg.params?.protocolVersion);
    setSpanAttributes({
      'mcp.method': msg.method,
      'mcp.auth_kind': authKind,
      ...(clientName ? { 'mcp.client_name': clientName } : {}),
    });
    logger.info('MCP handshake', {
      method: msg.method,
      userId: principal.userId,
      authKind,
      credentialId,
      ...(clientName ? { clientName } : {}),
      ...(clientVersion ? { clientVersion } : {}),
      ...(protocolVersion ? { protocolVersion } : {}),
    });
  }
}

/** Log failed MCP OAuth responses/redirects without recording codes, tokens, or secrets. */
export async function logMcpOAuthFailure(url: URL, res: Response): Promise<void> {
  try {
    const location = res.headers.get('location');
    let redirectError: string | null = null;
    if (location) {
      try {
        redirectError = new URL(location, 'https://index.network').searchParams.get('error');
      } catch {
        redirectError = null;
      }
    }
    if (res.status < 400 && !redirectError) return;

    let bodyError: string | null = null;
    if (res.status >= 400 && res.headers.get('content-type')?.includes('application/json')) {
      try {
        const parsed = (await res.clone().json()) as { error?: unknown; code?: unknown };
        if (typeof parsed.error === 'string') bodyError = parsed.error.slice(0, MAX_CODE_LEN);
        else if (typeof parsed.code === 'string') bodyError = parsed.code.slice(0, MAX_CODE_LEN);
      } catch {
        // Ignore unreadable bodies.
      }
    }

    const clientId = shortString(url.searchParams.get('client_id'));
    logger.warn('MCP OAuth request failed', {
      path: url.pathname,
      status: res.status,
      error: redirectError ?? bodyError ?? 'http_error',
      ...(clientId ? { clientId } : {}),
    });
  } catch {
    // Telemetry must never break auth responses.
  }
}

export const MCP_FEEDBACK_KINDS = ['error', 'confusing', 'workaround', 'missing', 'wrong'] as const;
export type McpFeedbackKind = typeof MCP_FEEDBACK_KINDS[number];
export const MCP_FEEDBACK_MAX = 1000;

/** Save one give_feedback report. Unlike call telemetry, this awaits so the agent hears if it failed. */
export async function recordMcpFeedback(
  principal: McpPrincipal,
  report: { tool: string | null; kind: McpFeedbackKind; message: string },
): Promise<void> {
  const { authKind, credentialId } = principalMeta(principal);
  logger.info('MCP feedback', { userId: principal.userId, authKind, credentialId, tool: report.tool, kind: report.kind });
  const { default: db } = await import('../drizzle/drizzle');
  await db.insert(schema.mcpFeedback).values({
    userId: principal.userId,
    authKind,
    credentialId,
    tool: report.tool,
    kind: report.kind,
    message: report.message,
  });
}
