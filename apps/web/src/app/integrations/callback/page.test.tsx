import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  updateConnection: vi.fn(),
}));

vi.mock("@/contexts/APIContext", () => ({
  useAvailability: () => ({
    listPlugins: mocks.listPlugins,
    updateConnection: mocks.updateConnection,
  }),
}));

import { Component } from "./page";

function renderPage(path: string) {
  const router = createMemoryRouter([
    { path: "/integrations/callback", element: <Component /> },
    { path: "/settings/integrations", element: <div>integrations home</div> },
  ], { initialEntries: [path] });
  return { router, ...render(<RouterProvider router={router} />) };
}

const plugin = {
  id: "plugin-1",
  userId: "user-1",
  slug: "mcp-abc123",
  source: "custom" as const,
  enabled: true,
  settings: {},
  addedAt: "",
  updatedAt: "",
  customManifest: {
    name: "custom mcp server",
    tools: [
      { name: "list_events", description: "List calendar events" },
      { name: "create_event", description: "Create an event" },
      { name: "ping" },
    ],
  },
  connections: [{
    id: "conn-1",
    userId: "user-1",
    name: "custom mcp server",
    kind: "oauth" as const,
    provider: "mcp" as const,
    status: "connected" as const,
    consentScope: "",
    consentGrantedAt: null,
    endpointUrl: "https://example.com/mcp",
    authHeader: null,
    hasAuthToken: true,
    lastError: null,
    lastTestedAt: null,
    disabledTools: [],
    createdAt: "",
    updatedAt: "",
  }],
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("IntegrationsCallbackPage", () => {
  test("shows the catalog success copy without a tool list", () => {
    renderPage("/integrations/callback?status=connected");
    expect(screen.getByRole("heading", { name: "connected" })).toBeInTheDocument();
    expect(screen.getByText("the plugin is connected. times are read on demand and are not stored.")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("link", { name: "back to integrations" })).toHaveAttribute("href", "/settings/integrations");
    expect(mocks.listPlugins).not.toHaveBeenCalled();
  });

  test("lists the server tools, all checked, and saves choices on the way back", async () => {
    mocks.listPlugins.mockResolvedValue([plugin]);
    mocks.updateConnection.mockResolvedValue(plugin.connections[0]);
    const { router } = renderPage("/integrations/callback?status=connected&connectionId=conn-1");
    await screen.findByRole("checkbox", { name: /list_events/ });
    expect(screen.getByText("only your tool choices are saved.", { exact: false })).toBeInTheDocument();
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(3);
    expect(boxes.every((box) => (box as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /create_event/ }));
    await waitFor(() => expect(mocks.updateConnection).toHaveBeenCalledWith("conn-1", { disabledTools: ["create_event"] }));
    fireEvent.click(screen.getByRole("link", { name: "back to integrations" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/integrations"));
    expect(mocks.updateConnection).toHaveBeenLastCalledWith("conn-1", { disabledTools: ["create_event"] });
  });

  test("restores previously disabled tools after re-auth", async () => {
    mocks.listPlugins.mockResolvedValue([{
      ...plugin,
      connections: [{ ...plugin.connections[0]!, disabledTools: ["ping"] }],
    }]);
    renderPage("/integrations/callback?status=connected&connectionId=conn-1");
    await screen.findByRole("checkbox", { name: /ping/ });
    expect(screen.getByRole("checkbox", { name: /list_events/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /ping/ })).not.toBeChecked();
    expect(screen.getByText("2 of 3 tools on")).toBeInTheDocument();
  });
});
