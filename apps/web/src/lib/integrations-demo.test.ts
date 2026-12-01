import { beforeEach, describe, expect, test } from "vitest";

import { DEMO_STORAGE_KEY, connectDemo, disconnectDemo, disconnectDemoPlugin, isDemoConnected, listDemoConnections } from "./integrations-demo";

describe("integrations demo store", () => {
  beforeEach(() => {
    localStorage.removeItem(DEMO_STORAGE_KEY);
  });

  test("connects and disconnects a connector", () => {
    expect(isDemoConnected("google-calendar")).toBe(false);
    connectDemo("google", "google-calendar");
    expect(isDemoConnected("google-calendar")).toBe(true);
    expect(listDemoConnections()).toEqual([{ pluginId: "google", connectorId: "google-calendar" }]);
    disconnectDemo("google-calendar");
    expect(isDemoConnected("google-calendar")).toBe(false);
  });

  test("remove plugin drops every connector for that plugin", () => {
    connectDemo("calendly", "calendly");
    connectDemo("cal.com", "cal.com");
    disconnectDemoPlugin("calendly");
    expect(isDemoConnected("calendly")).toBe(false);
    expect(isDemoConnected("cal.com")).toBe(true);
  });
});
