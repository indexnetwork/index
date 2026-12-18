import { describe, expect, test } from 'bun:test';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';

import { mcpError, mcpSuccess } from './mcp.results';
import { extractMcpErrorCode, instrumentMcpServer, type McpToolCallRecord } from './mcp.telemetry';
import type { McpPrincipal } from './mcp.types';

function createFakeServer() {
  const handlers = new Map<string, (...args: unknown[]) => Promise<CallToolResult>>();
  const server = {
    registerTool(name: string, _config: unknown, cb: (...args: unknown[]) => Promise<CallToolResult>) {
      handlers.set(name, cb);
    },
  };
  return { server: server as unknown as McpServer, handlers };
}

describe('extractMcpErrorCode', () => {
  test('returns null for successful tool results', () => {
    expect(extractMcpErrorCode(mcpSuccess({ count: 2 }))).toBeNull();
  });

  test('extracts machine error code from mcpError without leaking message text', () => {
    expect(extractMcpErrorCode(mcpError('intent_not_found', 'Sensitive message text'))).toBe('intent_not_found');
  });

  test('falls back to unknown_error for non-JSON error bodies', () => {
    expect(extractMcpErrorCode({ isError: true, content: [{ type: 'text', text: 'boom' }] })).toBe('unknown_error');
  });
});

describe('instrumentMcpServer', () => {
  test('records tool name, oauth client id, success, and duration', async () => {
    const records: McpToolCallRecord[] = [];
    const { server, handlers } = createFakeServer();
    const principal: McpPrincipal = {
      userId: 'user-1',
      authKind: 'session',
      credential: { kind: 'oauth', id: 'client-123' },
    };

    instrumentMcpServer(server, principal, (entry) => records.push(entry));
    server.registerTool('list_opportunities', {}, async () => mcpSuccess({ items: [] }));

    const result = await handlers.get('list_opportunities')!({}, {});
    expect(result.isError).toBeUndefined();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      userId: 'user-1',
      authKind: 'oauth',
      credentialId: 'client-123',
      tool: 'list_opportunities',
      ok: true,
      errorCode: null,
    });
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('records domain error code when a tool returns mcpError', async () => {
    const records: McpToolCallRecord[] = [];
    const { server, handlers } = createFakeServer();
    const principal: McpPrincipal = {
      userId: 'user-2',
      authKind: 'api_key',
      credential: { kind: 'api_key', id: 'key-456' },
    };

    instrumentMcpServer(server, principal, (entry) => records.push(entry));
    server.registerTool('get_intent', {}, async () => mcpError('intent_not_found', 'Not found'));

    const result = await handlers.get('get_intent')!({}, {});
    expect(result.isError).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      userId: 'user-2',
      authKind: 'api_key',
      credentialId: 'key-456',
      tool: 'get_intent',
      ok: false,
      errorCode: 'intent_not_found',
    });
  });

  test('records unhandled_error and rethrows if a handler throws', async () => {
    const records: McpToolCallRecord[] = [];
    const { server, handlers } = createFakeServer();
    const principal: McpPrincipal = { userId: 'user-3', authKind: 'session' };

    instrumentMcpServer(server, principal, (entry) => records.push(entry));
    server.registerTool('broken_tool', {}, async () => {
      throw new Error('unexpected crash');
    });

    await expect(handlers.get('broken_tool')!({}, {})).rejects.toThrow('unexpected crash');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      userId: 'user-3',
      authKind: 'session',
      credentialId: null,
      tool: 'broken_tool',
      ok: false,
      errorCode: 'unhandled_error',
    });
  });
});
