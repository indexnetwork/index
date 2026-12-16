import { describe, expect, test } from 'bun:test';

import { capabilitiesForConnection, connectionHasCapability, isCustomConnection } from './connection-capabilities';

describe('capabilitiesForConnection', () => {
  test('returns the catalog manifest capabilities', () => {
    expect(capabilitiesForConnection({ source: 'catalog', pluginSlug: 'google-calendar', connectorId: 'google-calendar' })).toEqual(['availability']);
    expect(capabilitiesForConnection({ source: 'catalog', pluginSlug: 'dev-test-calendar', connectorId: 'dev-test-calendar' })).toEqual(['availability', 'booking_links']);
    expect(capabilitiesForConnection({ source: 'catalog', pluginSlug: 'calendly', connectorId: 'calendly' })).toEqual(['availability', 'booking_links']);
  });

  test('returns nothing for custom MCP servers, even with a catalog-looking connector id', () => {
    expect(capabilitiesForConnection({ source: 'custom', pluginSlug: 'mcp-ddb23b', connectorId: 'custom-mcp' })).toEqual([]);
    expect(capabilitiesForConnection({ pluginSlug: 'mcp-abc123', connectorId: 'custom-mcp' })).toEqual([]);
  });

  test('unknown catalog connectors have no capabilities', () => {
    expect(capabilitiesForConnection({ source: 'catalog', pluginSlug: 'google-calendar', connectorId: 'missing' })).toEqual([]);
  });
});

describe('connectionHasCapability', () => {
  test('is true only for manifest capabilities on catalog connectors', () => {
    expect(connectionHasCapability({ source: 'catalog', pluginSlug: 'google-calendar', connectorId: 'google-calendar' }, 'availability')).toBe(true);
    expect(connectionHasCapability({ source: 'catalog', pluginSlug: 'google-calendar', connectorId: 'google-calendar' }, 'booking_links')).toBe(false);
    expect(connectionHasCapability({ source: 'custom', pluginSlug: 'mcp-ddb23b', connectorId: 'custom-mcp' }, 'availability')).toBe(false);
  });
});

describe('isCustomConnection', () => {
  test('matches custom source, custom slugs, and the custom-mcp connector', () => {
    expect(isCustomConnection({ source: 'custom', pluginSlug: 'google-calendar' })).toBe(true);
    expect(isCustomConnection({ pluginSlug: 'mcp-ddb23b' })).toBe(true);
    expect(isCustomConnection({ pluginSlug: 'google-calendar', connectorId: 'custom-mcp' })).toBe(true);
    expect(isCustomConnection({ source: 'catalog', pluginSlug: 'google-calendar', connectorId: 'google-calendar' })).toBe(false);
  });
});
