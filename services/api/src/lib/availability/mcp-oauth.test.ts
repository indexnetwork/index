import { describe, expect, test } from 'bun:test';

import { assertMcpServerUrl, parseWwwAuthenticate, readBusyBlocks, mappedToolArguments, suggestAvailabilityMapping, suggestCapabilityMappings } from './mcp-oauth';
import type { McpTool } from './mcp-client';

describe('mcp oauth helpers', () => {
  test('parses WWW-Authenticate resource_metadata', () => {
    const parsed = parseWwwAuthenticate(
      'Bearer realm="mcp", resource_metadata="https://example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(parsed.scheme).toBe('Bearer');
    expect(parsed.resource_metadata).toBe('https://example.com/.well-known/oauth-protected-resource/mcp');
  });

  test('suggests an availability mapping from two date-time inputs and a busy array contract', () => {
    const tool: McpTool = {
      name: 'list_free_busy',
      description: 'List busy intervals',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Inclusive start, ISO 8601 with offset' },
          to: { type: 'string', description: 'Exclusive end, ISO 8601 with offset' },
        },
        required: ['from', 'to'],
      },
    };
    const mapping = suggestAvailabilityMapping(tool);
    expect(mapping).toEqual({
      capability: 'availability',
      tool: 'list_free_busy',
      args: { start: 'from', end: 'to' },
      timezone: 'offset_in_args',
      output: { busyPath: 'busy' },
    });
    expect(mappedToolArguments(mapping!, { start: '2026-01-01T00:00:00-06:00', end: '2026-01-08T00:00:00-06:00' })).toEqual({
      from: '2026-01-01T00:00:00-06:00',
      to: '2026-01-08T00:00:00-06:00',
    });
    expect(suggestCapabilityMappings([
      { name: 'other', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      tool,
    ])).toEqual([mapping]);
  });

  test('reads busy blocks from a mapped output path', () => {
    expect(readBusyBlocks({ busy: [{ start: 'a', end: 'b', extra: 1 }] }, 'busy')).toEqual({
      busy: [{ start: 'a', end: 'b' }],
    });
    expect(readBusyBlocks({ ok: true }, 'busy')).toBeNull();
  });

  test('rejects non-local http URLs and accepts https', () => {
    expect(() => assertMcpServerUrl('not-a-url')).toThrow();
    expect(() => assertMcpServerUrl('http://example.com/mcp')).toThrow(/localhost/);
    expect(assertMcpServerUrl('https://example.com/mcp')).toBe('https://example.com/mcp');
    expect(assertMcpServerUrl('http://127.0.0.1:3920/mcp')).toBe('http://127.0.0.1:3920/mcp');
  });
});
