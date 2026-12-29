import type { CallToolResult } from '@modelcontextprotocol/server';

import { log } from '../log';
import { captureAppException } from '../sentry';

import { mcpAppsEnabled } from './apps/mcp.apps';

import type { McpPrincipal } from './mcp.types';

const logger = log.server.from('mcp');

type JsonObject = Record<string, unknown>;

/**
 * Return one successful MCP tool result as JSON text, led by an optional
 * markdown summary. Models copy links they can read far more reliably than
 * they assemble them from JSON fields, so entity names arrive pre-linked.
 *
 * Summary and JSON share one content item so hosts that only surface the first
 * (or only) text block still deliver the links together with the structured
 * payload.
 */
export function mcpSuccess(result: JsonObject = {}, summary?: string): CallToolResult {
  const structured = { success: true, ...result };
  const payload = JSON.stringify(structured);
  return {
    content: [{ type: 'text', text: summary ? `${summary}\n\n${payload}` : payload }],
    // MCP Apps widgets read the payload here; off (and absent) unless MCP_APPS_ENABLED.
    ...(mcpAppsEnabled() && { structuredContent: structured }),
  };
}

/**
 * Return one ChatGPT app result: the payload once, as structuredContent (which
 * ChatGPT hands to both the model and the app), and only the summary as text.
 * mcpSuccess would send the whole payload twice, which slows every open.
 * For tools only ChatGPT's client gets, where MCP Apps are always on.
 */
export function mcpAppSuccess(result: JsonObject, summary: string): CallToolResult {
  return { content: [{ type: 'text', text: summary }], structuredContent: { success: true, ...result } };
}

/** Return one expected domain failure as JSON text. */
export function mcpError(code: string, error: string, details: JsonObject = {}): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ success: false, code, error, ...details }) }],
  };
}

/** Capture an unexpected tool failure without exposing its details to the caller. */
export function captureMcpToolFailure(
  error: unknown,
  tool: string,
  principal: McpPrincipal,
): CallToolResult {
  logger.error('MCP tool failed', {
    tool,
    userId: principal.userId,
    error: error instanceof Error ? error.message : String(error),
  });
  captureAppException(error, {
    subsystem: 'mcp',
    operation: 'mcp.tool',
    tags: { tool },
    userId: principal.userId,
  });
  return mcpError('internal_error', 'The tool could not complete the request.');
}
