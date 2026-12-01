import { beforeEach, describe, expect, test } from "vitest";

import { DEMO_STORAGE_KEY, connectDemo, disconnectDemo, disconnectDemoPlugin, installDemoPlugin, isDemoConnected, isDemoInstalled, listDemoConnections, listDemoInstalled, parseDemoState, uninstallDemoPlugin } from "./integrations-demo";

describe("integrations demo store", () => {
  beforeEach(() => {
    localStorage.removeItem(DEMO_STORAGE_KEY);
  });

  test("defaults to no installed plugins", () => {
    expect(listDemoInstalled()).toEqual([]);
    expect(isDemoInstalled("google")).toBe(false);
    expect(listDemoConnections()).toEqual([]);
  });

  test("connects and disconnects a connector", () => {
    expect(isDemoConnected("google-calendar")).toBe(false);
    connectDemo("google", "google-calendar");
    expect(isDemoConnected("google-calendar")).toBe(true);
    expect(listDemoConnections()).toEqual([{ pluginId: "google", connectorId: "google-calendar" }]);
    expect(isDemoInstalled("google")).toBe(true);
    disconnectDemo("google-calendar");
    expect(isDemoConnected("google-calendar")).toBe(false);
    expect(isDemoInstalled("google")).toBe(true);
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
    connectDemo("cal.com", "cal.com");
    disconnectDemoPlugin("calendly");
    expect(isDemoConnected("calendly")).toBe(false);
    expect(isDemoConnected("cal.com")).toBe(true);
    expect(isDemoInstalled("calendly")).toBe(true);
    uninstallDemoPlugin("calendly");
    expect(isDemoInstalled("calendly")).toBe(false);
    expect(isDemoInstalled("cal.com")).toBe(true);
  });

  test("migrates a legacy connection array and marks those plugins installed", () => {
    const legacy = [
      { pluginId: "google", connectorId: "google-calendar" },
      { pluginId: "calendly", connectorId: "calendly" },
      { nope: true },
    ];
    expect(parseDemoState(legacy)).toEqual({
      installed: ["google", "calendly"],
      connections: [
        { pluginId: "google", connectorId: "google-calendar" },
        { pluginId: "calendly", connectorId: "calendly" },
      ],
    });
    localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(legacy));
    expect(listDemoInstalled()).toEqual(["google", "calendly"]);
    expect(isDemoConnected("google-calendar")).toBe(true);
  });

  test("reads the object shape and treats invalid payloads as empty", () => {
    expect(parseDemoState({
      installed: ["google", "google", "nope"],
      connections: [{ pluginId: "google", connectorId: "google-calendar" }],
    })).toEqual({
      installed: ["google"],
      connections: [{ pluginId: "google", connectorId: "google-calendar" }],
    });
    expect(parseDemoState(null)).toEqual({ installed: [], connections: [] });
    expect(parseDemoState("nope")).toEqual({ installed: [], connections: [] });
    localStorage.setItem(DEMO_STORAGE_KEY, "{not json");
    expect(listDemoInstalled()).toEqual([]);
    expect(listDemoConnections()).toEqual([]);
  });
});
