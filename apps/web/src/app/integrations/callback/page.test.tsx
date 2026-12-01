import { cleanup, render, screen } from "@testing-library/react";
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

  test("lists the server tools as a view-only catalog after a custom connect", async () => {
    mocks.listPlugins.mockResolvedValue([plugin]);
    renderPage("/integrations/callback?status=connected&connectionId=conn-1");
    await screen.findByText("list_events");
    expect(screen.getByText("the custom mcp server is connected. 3 tools available.")).toBeInTheDocument();
    expect(screen.getByText("List calendar events")).toBeInTheDocument();
    expect(screen.getByText("create_event")).toBeInTheDocument();
    expect(screen.getByText("ping")).toBeInTheDocument();
    expect(screen.getByText("3 tools")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /select|deselect/ })).toBeNull();
    expect(screen.getByRole("link", { name: "back to integrations" })).toHaveAttribute("href", "/settings/integrations");
    expect(mocks.updateConnection).not.toHaveBeenCalled();
  });
});
