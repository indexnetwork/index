import { describe, expect, test, vi } from "vitest";

import { authorizeConnector, enabledCapabilitiesForAccount, findConnectorForAccount, isCustomMcpConnector, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "./useIntegrations";

function customConnector(overrides: Partial<IntegrationConnector> = {}): IntegrationConnector {
  return {
    id: "custom-mcp",
    pluginId: "mcp-ddb23b",
    name: "custom mcp server",
    detail: "custom mcp server",
    connected: true,
    accounts: [],
    capabilities: [],
    connectable: true,
    endpointUrl: "https://example.com/mcp",
    ...overrides,
  };
}

function pluginWith(connector: IntegrationConnector): IntegrationPlugin {
  return {
    id: connector.pluginId,
    name: connector.name,
    monogram: "CM",
    by: "example.com",
    tags: [],
    description: "custom mcp server",
    installed: true,
    enabled: true,
    connectable: true,
    source: "custom",
    connectors: [connector],
  };
}

describe("findConnectorForAccount", () => {
  test("finds a custom MCP connector by id and plugin slug", () => {
    const connector = customConnector();
    const account = { connectorId: "custom-mcp", pluginId: "mcp-ddb23b" } as Pick<IntegrationAccount, "connectorId" | "pluginId">;
    expect(findConnectorForAccount([pluginWith(connector)], account)).toEqual(connector);
    expect(findConnectorForAccount([pluginWith(connector)], { connectorId: "custom-mcp", pluginId: "mcp-other" })).toBeUndefined();
  });
});

describe("isCustomMcpConnector", () => {
  test("matches the custom-mcp connector id or a custom plugin slug", () => {
    expect(isCustomMcpConnector(customConnector())).toBe(true);
    expect(isCustomMcpConnector({ id: "other", pluginId: "mcp-abc123" })).toBe(true);
    expect(isCustomMcpConnector({ id: "google-calendar", pluginId: "google-calendar" })).toBe(false);
  });
});

describe("authorizeConnector", () => {
  test("starts custom MCP OAuth with the stored server URL and connection id", async () => {
    const startCustomMcp = vi.fn().mockResolvedValue({ authorizeUrl: "https://example.com/authorize" });
    const availability = {
      startGoogle: vi.fn(),
      startDevTest: vi.fn(),
      startCustomMcp,
    };
    const url = await authorizeConnector(availability, customConnector(), { connectionId: "conn-1" });
    expect(url).toBe("https://example.com/authorize");
    expect(startCustomMcp).toHaveBeenCalledWith({
      url: "https://example.com/mcp",
      connectionId: "conn-1",
    });
    expect(availability.startGoogle).not.toHaveBeenCalled();
    expect(availability.startDevTest).not.toHaveBeenCalled();
  });

  test("does not fall through to the catalog start for a custom server", async () => {
    const availability = {
      startGoogle: vi.fn(),
      startDevTest: vi.fn(),
      startCustomMcp: vi.fn().mockResolvedValue({ authorizeUrl: "https://example.com/authorize" }),
    };
    await authorizeConnector(availability, customConnector({ id: "custom-mcp", pluginId: "mcp-ddb23b" }));
    expect(availability.startCustomMcp).toHaveBeenCalled();
    expect(availability.startGoogle).not.toHaveBeenCalled();
    expect(availability.startDevTest).not.toHaveBeenCalled();
  });
});

describe("enabledCapabilitiesForAccount", () => {
  test("keeps a new custom connection at no enabled capabilities", () => {
    expect(enabledCapabilitiesForAccount({ enabledCapabilities: [], availability: false }, { custom: true })).toEqual([]);
  });

  test("does not infer availability when a custom connection is missing the array", () => {
    expect(enabledCapabilitiesForAccount({}, { custom: true })).toEqual([]);
    expect(enabledCapabilitiesForAccount({ availability: false }, { custom: true })).toEqual([]);
  });

  test("preserves availability on a legacy custom connection that had it enabled", () => {
    expect(enabledCapabilitiesForAccount({ availability: true }, { custom: true })).toEqual(["availability"]);
  });

  test("uses the stored array when present", () => {
    expect(enabledCapabilitiesForAccount({ enabledCapabilities: ["booking_links"], availability: false }, { custom: true })).toEqual(["booking_links"]);
  });

  test("falls back to availability only for catalog connections without an array", () => {
    expect(enabledCapabilitiesForAccount({})).toEqual(["availability"]);
    expect(enabledCapabilitiesForAccount({ availability: false })).toEqual([]);
    expect(enabledCapabilitiesForAccount({ availability: true })).toEqual(["availability"]);
  });
});
