import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import { accountNeedsReauth, pluginSummaryLine, type IntegrationPlugin } from "@/hooks/useIntegrations";
import { PluginRow } from "./PluginRows";

const noop = {
  onConnect: vi.fn(),
  onDisconnect: vi.fn(),
  onRemove: vi.fn(),
  onToggleAvailability: vi.fn(),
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
    connectors: [{
      id: "dev-test-calendar",
      pluginId: "dev-test-calendar",
      name: "Dev Test Calendar",
      detail: "a local calendar for development",
      connected: true,
      accounts: [{
        id: "conn-1",
        connectorId: "dev-test-calendar",
        pluginId: "dev-test-calendar",
        name: "dev@example.com",
        email: "dev@example.com",
        detail: "dev@example.com · availability on",
        availability: true,
        status: "connected",
        ...accountOverrides,
      }],
      connectable: true,
    }],
    ...overrides,
  };
}

describe("pluginSummaryLine", () => {
  test("uses the account email and availability flag", () => {
    expect(pluginSummaryLine(plugin())).toBe("dev@example.com · availability on");
    expect(pluginSummaryLine(plugin({}, { availability: false }))).toBe("dev@example.com · availability off");
  });

  test("falls back when there is no account", () => {
    const empty = plugin({
      connectors: [{
        id: "dev-test-calendar",
        pluginId: "dev-test-calendar",
        name: "Dev Test Calendar",
        detail: "",
        connected: false,
        accounts: [],
        connectable: true,
      }],
    });
    expect(pluginSummaryLine(empty)).toBe("no account connected");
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
    expect(screen.getByText("dev@example.com · availability on")).toBeInTheDocument();
    expect(screen.getByText("Dev only")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "availability" })).toBeNull();
    expect(screen.queryByRole("button", { name: "remove plugin" })).toBeNull();
  });

  test("expands into one flat panel with a real availability switch and quiet actions", () => {
    render(<ul><PluginRow plugin={plugin()} {...noop} onTest={vi.fn()} onSetEnabled={vi.fn()} /></ul>);
    fireEvent.click(screen.getByRole("button", { name: "manage ▾" }));
    expect(screen.getByRole("button", { name: "manage ▴" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByText("settings ▾")).toBeNull();
    expect(screen.queryByText("Dev Test Calendar", { selector: ".ig-connector-label" })).toBeNull();
    expect(screen.getByRole("switch", { name: "availability" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: "enabled" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "test" })).toHaveClass("ag-link");
    expect(screen.getByRole("button", { name: "disconnect" })).toHaveClass("ag-danger");
    expect(screen.queryByRole("button", { name: "re-auth" })).toBeNull();
    const add = screen.getByRole("button", { name: "+ add account" });
    expect(add).toBeDisabled();
    expect(screen.getByText("one account per plugin for now")).toBeInTheDocument();
    expect(screen.getByText("by Index · 1 connector")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "remove plugin" })).toHaveClass("danger");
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
