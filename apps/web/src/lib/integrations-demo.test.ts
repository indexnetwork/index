import { beforeEach, describe, expect, test } from "vitest";

import { listPluginManifests, matchesPluginQuery, parseEnabledPlugins } from "@indexnetwork/protocol";
import { DEMO_STORAGE_KEY, connectDemo, disconnectDemo, disconnectDemoPlugin, installDemoPlugin, isDemoConnected, isDemoInstalled, isDemoPluginEnabled, listDemoConnections, listDemoInstalled, parseDemoState, setDemoPluginEnabled, uninstallDemoPlugin, updateDemoConnection } from "./integrations-demo";

function googleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "demo:google-calendar:google-calendar",
    pluginId: "google-calendar",
    connectorId: "google-calendar",
    availability: true,
    ...overrides,
  };
}

function calendlyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "demo:calendly:calendly",
    pluginId: "calendly",
    connectorId: "calendly",
    availability: true,
    ...overrides,
  };
}

describe("integrations demo store", () => {
  beforeEach(() => {
    localStorage.removeItem(DEMO_STORAGE_KEY);
  });

  test("defaults to no installed plugins", () => {
    expect(listDemoInstalled()).toEqual([]);
    expect(isDemoInstalled("google-calendar")).toBe(false);
    expect(listDemoConnections()).toEqual([]);
  });

  test("connects and disconnects a connector", () => {
    expect(isDemoConnected("google-calendar")).toBe(false);
    const row = connectDemo("google-calendar", "google-calendar");
    expect(row?.id).toBe("demo:google-calendar:google-calendar");
    expect(isDemoConnected("google-calendar")).toBe(true);
    expect(listDemoConnections()).toEqual([googleRow({ accountEmail: "demo@google-calendar.example" })]);
    expect(isDemoInstalled("google-calendar")).toBe(true);
    disconnectDemo("google-calendar");
    expect(isDemoConnected("google-calendar")).toBe(false);
    expect(isDemoInstalled("google-calendar")).toBe(true);
  });

  test("add and remove plugin is separate from connecting", () => {
    installDemoPlugin("calendly");
    expect(isDemoInstalled("calendly")).toBe(true);
    expect(isDemoConnected("calendly")).toBe(false);
    connectDemo("calendly", "calendly");
    expect(isDemoConnected("calendly")).toBe(true);
    uninstallDemoPlugin("calendly");
    expect(isDemoInstalled("calendly")).toBe(false);
    expect(isDemoConnected("calendly")).toBe(false);
  });

  test("remove plugin drops every connector for that plugin", () => {
    connectDemo("calendly", "calendly");
    connectDemo("cal-com", "cal-com");
    disconnectDemoPlugin("calendly");
    expect(isDemoConnected("calendly")).toBe(false);
    expect(isDemoConnected("cal-com")).toBe(true);
    expect(isDemoInstalled("calendly")).toBe(true);
    uninstallDemoPlugin("calendly");
    expect(isDemoInstalled("calendly")).toBe(false);
    expect(isDemoInstalled("cal-com")).toBe(true);
  });

  test("migrates a legacy connection array and marks those plugins installed", () => {
    const legacy = [
      { pluginId: "google", connectorId: "google-calendar" },
      { pluginId: "calendly", connectorId: "calendly" },
      { nope: true },
    ];
    expect(parseDemoState(legacy)).toEqual({
      installed: ["google-calendar", "calendly"],
      enabled: {},
      connections: [
        googleRow(),
        calendlyRow(),
      ],
    });
    localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(legacy));
    expect(listDemoInstalled()).toEqual(["google-calendar", "calendly"]);
    expect(isDemoConnected("google-calendar")).toBe(true);
  });

  test("migrates legacy google and cal.com slugs in the object shape", () => {
    expect(parseDemoState({
      installed: ["google", "cal.com"],
      connections: [{ pluginId: "cal.com", connectorId: "cal.com" }],
    })).toEqual({
      installed: ["google-calendar", "cal-com"],
      enabled: {},
      connections: [{
        id: "demo:cal-com:cal-com",
        pluginId: "cal-com",
        connectorId: "cal-com",
        availability: true,
      }],
    });
  });

  test("reads the object shape and treats invalid payloads as empty", () => {
    expect(parseDemoState({
      installed: ["google-calendar", "google-calendar", "nope"],
      connections: [{ pluginId: "google-calendar", connectorId: "google-calendar" }],
    })).toEqual({
      installed: ["google-calendar"],
      enabled: {},
      connections: [googleRow()],
    });
    expect(parseDemoState(null)).toEqual({ installed: [], enabled: {}, connections: [] });
    expect(parseDemoState("nope")).toEqual({ installed: [], enabled: {}, connections: [] });
    localStorage.setItem(DEMO_STORAGE_KEY, "{not json");
    expect(listDemoInstalled()).toEqual([]);
    expect(listDemoConnections()).toEqual([]);
  });

  test("enable and disable keep the plugin and its connections", () => {
    connectDemo("calendly", "calendly");
    expect(isDemoPluginEnabled("calendly")).toBe(true);
    setDemoPluginEnabled("calendly", false);
    expect(isDemoPluginEnabled("calendly")).toBe(false);
    expect(isDemoInstalled("calendly")).toBe(true);
    expect(isDemoConnected("calendly")).toBe(true);
    setDemoPluginEnabled("calendly", true);
    expect(isDemoPluginEnabled("calendly")).toBe(true);
  });

  test("adds another account and updates availability", () => {
    const first = connectDemo("calendly", "calendly");
    const second = connectDemo("calendly", "calendly", { additional: true });
    expect(first?.id).not.toBe(second?.id);
    expect(listDemoConnections()).toHaveLength(2);
    const updated = updateDemoConnection(first!.id, { availability: false, displayName: "work" });
    expect(updated).toMatchObject({ id: first!.id, availability: false, displayName: "work" });
    expect(listDemoConnections().find((row) => row.id === second!.id)?.availability).toBe(true);
    disconnectDemo(second!.id);
    expect(listDemoConnections().map((row) => row.id)).toEqual([first!.id]);
  });
});

describe("plugin catalog search", () => {
  const google = listPluginManifests().find((plugin) => plugin.slug === "google-calendar")!;
  const calendly = listPluginManifests().find((plugin) => plugin.slug === "calendly")!;

  test("filters by name, publisher, and tags", () => {
    expect(matchesPluginQuery(google, "google calendar")).toBe(true);
    expect(matchesPluginQuery(google, "Google")).toBe(true);
    expect(matchesPluginQuery(google, "availability")).toBe(true);
    expect(matchesPluginQuery(calendly, "booking")).toBe(true);
    expect(matchesPluginQuery(google, "calendly")).toBe(false);
  });

  test("allowlist defaults to all catalog slugs", () => {
    expect(parseEnabledPlugins(undefined).slugs).toEqual(listPluginManifests().map((plugin) => plugin.slug));
    expect(parseEnabledPlugins("calendly,nope").unknown).toEqual(["nope"]);
  });
});
