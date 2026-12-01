import { describe, expect, test, vi } from "vitest";

import { authorizeConnector, capabilitiesForConnector, capabilitiesText, findConnectorForAccount, isCustomMcpConnector, toolsOnLabel, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "./useIntegrations";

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

describe("capabilitiesForConnector", () => {
  test("always returns no capabilities for custom servers", () => {
    expect(capabilitiesForConnector({ custom: true })).toEqual([]);
    expect(capabilitiesForConnector({ custom: true, declared: ["availability", "booking_links"] })).toEqual([]);
  });

  test("uses the catalog manifest capabilities as declared", () => {
    expect(capabilitiesForConnector({ declared: ["availability"] })).toEqual(["availability"]);
    expect(capabilitiesForConnector({ declared: ["availability", "booking_links"] })).toEqual(["availability", "booking_links"]);
    expect(capabilitiesForConnector({ declared: [] })).toEqual([]);
    expect(capabilitiesForConnector({})).toEqual([]);
  });
});

describe("capabilitiesText", () => {
  test("joins known capability labels with a middot", () => {
    expect(capabilitiesText(["availability"])).toBe("availability");
    expect(capabilitiesText(["availability", "booking_links"])).toBe("availability · booking links");
  });
});

describe("toolsOnLabel", () => {
  test("uses a plain count when every tool is on, and a fraction when some are off", () => {
    expect(toolsOnLabel(41)).toBe("41 tools");
    expect(toolsOnLabel(41, [])).toBe("41 tools");
    expect(toolsOnLabel(1, [])).toBe("1 tool");
    expect(toolsOnLabel(41, ["a", "b", "c"])).toBe("38 of 41 tools on");
    expect(toolsOnLabel(1, ["only"])).toBe("0 of 1 tool on");
  });
});
