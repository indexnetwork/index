import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import { accountNeedsReauth, pluginSummaryLine, toolsOnLabel, type IntegrationPlugin } from "@/hooks/useIntegrations";
import { PluginRow } from "./PluginRows";

const noop = {
  onConnect: vi.fn(),
  onDisconnect: vi.fn(),
  onRemove: vi.fn(),
};

function plugin(overrides: Partial<IntegrationPlugin> = {}, accountOverrides: Record<string, unknown> = {}): IntegrationPlugin {
  return {
    id: "dev-test-calendar",
    name: "Dev Test Calendar",
    monogram: "DT",
    by: "Index",
    tags: [],
    description: "a local calendar for development",
    installed: true,
    enabled: true,
    connectable: true,
    dev: true,
    source: "catalog",
    connectors: [{
      id: "dev-test-calendar",
      pluginId: "dev-test-calendar",
      name: "Dev Test Calendar",
      detail: "a local calendar for development",
      connected: true,
      capabilities: ["availability"],
      accounts: [{
        id: "conn-1",
        connectorId: "dev-test-calendar",
        pluginId: "dev-test-calendar",
        name: "dev@example.com",
        email: "dev@example.com",
        detail: "dev@example.com · availability",
        availability: true,
        enabledCapabilities: ["availability"],
        status: "connected",
        ...accountOverrides,
      }],
      connectable: true,
    }],
    ...overrides,
  };
}

describe("pluginSummaryLine", () => {
  test("uses the account email and the connector's manifest capabilities", () => {
    expect(pluginSummaryLine(plugin())).toBe("dev@example.com · availability");
    expect(pluginSummaryLine(plugin({}, { availability: false, enabledCapabilities: [] }))).toBe("dev@example.com · availability");
  });

  test("falls back when there is no account", () => {
    const empty = plugin({
      connectors: [{
        id: "dev-test-calendar",
        pluginId: "dev-test-calendar",
        name: "Dev Test Calendar",
        detail: "",
        connected: false,
        capabilities: ["availability"],
        accounts: [],
        connectable: true,
      }],
    });
    expect(pluginSummaryLine(empty)).toBe("no account connected");
  });

  test("summarizes a connected custom server by tool count", () => {
    const custom = plugin({
      id: "mcp-abc123",
      name: "custom mcp server",
      source: "custom",
      toolCount: 41,
      connectors: [{
        id: "custom-mcp",
        pluginId: "mcp-abc123",
        name: "custom mcp server",
        detail: "custom mcp server",
        connected: true,
        capabilities: [],
        accounts: [{
          id: "conn-custom",
          connectorId: "custom-mcp",
          pluginId: "mcp-abc123",
          name: "custom mcp server",
          detail: "connected",
          availability: false,
          enabledCapabilities: [],
          status: "connected",
        }],
        connectable: true,
      }],
    });
    expect(pluginSummaryLine(custom)).toBe("connected · 41 tools");
  });

  test("notes how many custom tools are on when some are turned off", () => {
    const custom = plugin({
      id: "mcp-abc123",
      name: "custom mcp server",
      source: "custom",
      toolCount: 41,
      connectors: [{
        id: "custom-mcp",
        pluginId: "mcp-abc123",
        name: "custom mcp server",
        detail: "custom mcp server",
        connected: true,
        capabilities: [],
        accounts: [{
          id: "conn-custom",
          connectorId: "custom-mcp",
          pluginId: "mcp-abc123",
          name: "custom mcp server",
          detail: "connected",
          availability: false,
          enabledCapabilities: [],
          disabledTools: ["a", "b", "c"],
          status: "connected",
        }],
        connectable: true,
      }],
    });
    expect(pluginSummaryLine(custom)).toBe("connected · 38 of 41 tools on");
    expect(toolsOnLabel(41, ["a", "b", "c"])).toBe("38 of 41 tools on");
  });
});

describe("accountNeedsReauth", () => {
  test("is true only for error or expired connections", () => {
    expect(accountNeedsReauth(plugin().connectors[0]!.accounts[0]!)).toBe(false);
    expect(accountNeedsReauth(plugin({}, { status: "error" }).connectors[0]!.accounts[0]!)).toBe(true);
    expect(accountNeedsReauth(plugin({}, { status: "expired" }).connectors[0]!.accounts[0]!)).toBe(true);
  });
});

describe("PluginRow", () => {
  test("stays collapsed and shows a manage toggle, not a settings menu", () => {
    render(<ul><PluginRow plugin={plugin()} {...noop} onTest={vi.fn()} onSetEnabled={vi.fn()} /></ul>);
    expect(screen.getByRole("button", { name: "manage ▾" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("settings ▾")).toBeNull();
    expect(screen.getByText("dev@example.com · availability")).toBeInTheDocument();
    expect(screen.getByText("Dev only")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "availability" })).toBeNull();
    expect(screen.queryByRole("button", { name: "remove plugin" })).toBeNull();
  });

  test("expands into a two-row connection block with read-only capabilities and quiet actions", () => {
    render(<ul><PluginRow plugin={plugin()} {...noop} onTest={vi.fn()} onSetEnabled={vi.fn()} /></ul>);
    fireEvent.click(screen.getByRole("button", { name: "manage ▾" }));
    expect(screen.getByRole("button", { name: "manage ▴" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByText("settings ▾")).toBeNull();
    expect(screen.queryByText("Dev Test Calendar", { selector: ".ig-connector-label" })).toBeNull();
    expect(screen.getByText("availability", { selector: ".ig-cap-text" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "capabilities" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("switch", { name: "enabled" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "test" })).toHaveClass("wb-btn");
    expect(screen.getByRole("button", { name: "disconnect" })).toHaveClass("wb-btn");
    expect(screen.queryByRole("button", { name: "re-auth" })).toBeNull();
    expect(screen.queryByRole("button", { name: "+ add account" })).toBeNull();
    expect(screen.queryByText("one account per plugin for now")).toBeNull();
    expect(screen.getByText("by Index · 1 connector")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "remove plugin" })).toHaveClass("danger");
  });

  test("shows catalog capabilities as read-only muted text", () => {
    const withBooking = plugin({
      connectors: [{
        ...plugin().connectors[0]!,
        capabilities: ["availability", "booking_links"],
      }],
    });
    render(<ul><PluginRow plugin={withBooking} {...noop} onTest={vi.fn()} onSetEnabled={vi.fn()} defaultOpen /></ul>);
    expect(screen.getByText("availability · booking links", { selector: ".ig-cap-text" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "capabilities" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  test("omits capabilities on a custom server and shows the tool count", () => {
    const custom = plugin({
      id: "mcp-abc123",
      name: "custom mcp server",
      source: "custom",
      toolCount: 12,
      connectors: [{
        id: "custom-mcp",
        pluginId: "mcp-abc123",
        name: "custom mcp server",
        detail: "",
        connected: true,
        capabilities: [],
        accounts: [{
          id: "conn-custom",
          connectorId: "custom-mcp",
          pluginId: "mcp-abc123",
          name: "custom mcp server",
          detail: "",
          availability: false,
          enabledCapabilities: [],
          status: "connected",
        }],
        connectable: true,
      }],
    });
    render(<ul><PluginRow plugin={custom} {...noop} defaultOpen /></ul>);
    expect(screen.queryByText("capabilities")).toBeNull();
    expect(screen.queryByText("none mapped yet")).toBeNull();
    expect(screen.queryByRole("button", { name: "capabilities" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("12 tools", { selector: ".ig-cap-text" })).toBeInTheDocument();
    expect(screen.getByText("connected · 12 tools")).toBeInTheDocument();
  });

  test("shows how many custom tools are on when some are turned off", () => {
    const custom = plugin({
      id: "mcp-abc123",
      name: "custom mcp server",
      source: "custom",
      toolCount: 41,
      connectors: [{
        id: "custom-mcp",
        pluginId: "mcp-abc123",
        name: "custom mcp server",
        detail: "",
        connected: true,
        capabilities: [],
        accounts: [{
          id: "conn-custom",
          connectorId: "custom-mcp",
          pluginId: "mcp-abc123",
          name: "custom mcp server",
          detail: "",
          availability: false,
          enabledCapabilities: [],
          disabledTools: ["a", "b", "c"],
          status: "connected",
        }],
        connectable: true,
      }],
    });
    render(<ul><PluginRow plugin={custom} {...noop} defaultOpen /></ul>);
    expect(screen.getByText("38 of 41 tools on", { selector: ".ig-cap-text" })).toBeInTheDocument();
    expect(screen.getByText("connected · 38 of 41 tools on")).toBeInTheDocument();
  });

  test("shows re-auth only when the connection is in an error state, and update key for api_key", () => {
    const { rerender } = render(<ul><PluginRow plugin={plugin({}, { status: "error" })} {...noop} onReauth={vi.fn()} defaultOpen /></ul>);
    expect(screen.getByRole("button", { name: "re-auth" })).toBeInTheDocument();
    rerender(<ul><PluginRow plugin={plugin({}, { status: "error", authType: "api_key" })} {...noop} onReauth={vi.fn()} defaultOpen /></ul>);
    expect(screen.getByRole("button", { name: "update key" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "re-auth" })).toBeNull();
  });

  test("labels connectors only when a plugin has more than one", () => {
    const multi = plugin({
      connectors: [
        plugin().connectors[0]!,
        {
          id: "other",
          pluginId: "dev-test-calendar",
          name: "Other Connector",
          detail: "",
          connected: false,
          capabilities: [],
          accounts: [],
          connectable: true,
        },
      ],
    });
    render(<ul><PluginRow plugin={multi} {...noop} defaultOpen /></ul>);
    expect(screen.getByText("Other Connector")).toHaveClass("ig-connector-label");
  });

  test("available plugins use the same head layout with an add action", () => {
    const available = plugin({ installed: false, enabled: false, connectors: [{ ...plugin().connectors[0]!, accounts: [], connected: false }] });
    render(<ul><PluginRow plugin={available} catalog onAdd={vi.fn()} {...noop} /></ul>);
    expect(screen.getByRole("button", { name: "add" })).toBeEnabled();
    expect(screen.getByText("a local calendar for development")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /manage/ })).toBeNull();
  });
});
