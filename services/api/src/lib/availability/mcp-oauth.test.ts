import { describe, expect, test } from 'bun:test';

import { assertMcpServerUrl, parseWwwAuthenticate } from './mcp-oauth';

describe('mcp oauth helpers', () => {
  test('parses WWW-Authenticate resource_metadata', () => {
    const parsed = parseWwwAuthenticate(
      'Bearer realm="mcp", resource_metadata="https://example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(parsed.scheme).toBe('Bearer');
    expect(parsed.resource_metadata).toBe('https://example.com/.well-known/oauth-protected-resource/mcp');
  });

  test('rejects non-local http URLs and accepts https', () => {
    expect(() => assertMcpServerUrl('not-a-url')).toThrow();
    expect(() => assertMcpServerUrl('http://example.com/mcp')).toThrow(/localhost/);
    expect(assertMcpServerUrl('https://example.com/mcp')).toBe('https://example.com/mcp');
    expect(assertMcpServerUrl('http://127.0.0.1:3920/mcp')).toBe('http://127.0.0.1:3920/mcp');
  });
});
