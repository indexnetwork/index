import { describe, expect, test } from "bun:test";

import { generateCustomPluginSlug, isCustomPluginSlug, isPluginSlug, isUserPluginSlug, listEnabledPluginManifests, listPluginManifests, matchesPluginQuery, parseCapabilityParams, parseEnabledPlugins, pluginCapabilities, pluginHasAllCapabilities, pluginHasAnyCapability, pluginHasCapability } from "./manifests";

describe("plugin catalog search", () => {
  const google = listPluginManifests().find((plugin) => plugin.slug === "google-calendar")!;
  const calendly = listPluginManifests().find((plugin) => plugin.slug === "calendly")!;

  test("matches name, publisher, and tags", () => {
    expect(matchesPluginQuery(google, "")).toBe(true);
    expect(matchesPluginQuery(google, "  ")).toBe(true);
    expect(matchesPluginQuery(google, "google calendar")).toBe(true);
    expect(matchesPluginQuery(google, "Google")).toBe(true);
    expect(matchesPluginQuery(google, "availability")).toBe(true);
    expect(matchesPluginQuery(google, "calendar")).toBe(true);
    expect(matchesPluginQuery(calendly, "booking")).toBe(true);
    expect(matchesPluginQuery(google, "calendly")).toBe(false);
    expect(matchesPluginQuery(calendly, "google")).toBe(false);
  });
});

describe("ENABLED_PLUGINS", () => {
  test("defaults to every registered catalog slug", () => {
    const all = listPluginManifests().map((plugin) => plugin.slug);
    expect(parseEnabledPlugins(undefined).slugs).toEqual(all);
    expect(parseEnabledPlugins("").slugs).toEqual(all);
    expect(parseEnabledPlugins(" * ").slugs).toEqual(all);
    expect(parseEnabledPlugins("all").slugs).toEqual(all);
    expect(parseEnabledPlugins(undefined).unknown).toEqual([]);
  });

  test("allowlists known slugs and reports unknown ones", () => {
    expect(parseEnabledPlugins("calendly, google-calendar, calendly").slugs).toEqual(["calendly", "google-calendar"]);
    expect(parseEnabledPlugins("calendly,nope,cal-com").unknown).toEqual(["nope"]);
  });

  test("filters the catalog by allowlist and search", () => {
    const raw = "google-calendar,calendly";
    expect(listEnabledPluginManifests(raw).map((plugin) => plugin.slug)).toEqual(["google-calendar", "calendly"]);
    expect(listEnabledPluginManifests(raw, "booking").map((plugin) => plugin.slug)).toEqual(["calendly"]);
    expect(listEnabledPluginManifests(raw, "no-such-plugin")).toEqual([]);
  });

  test("hides the dev plugin in production unless it is explicitly allowlisted", () => {
    expect(listEnabledPluginManifests(undefined, undefined, { production: true }).map((plugin) => plugin.slug))
      .toEqual(["google-calendar", "calendly", "cal-com"]);
    expect(listEnabledPluginManifests(undefined).map((plugin) => plugin.slug)).toContain("dev-test-calendar");
    expect(listEnabledPluginManifests("dev-test-calendar", undefined, { production: true }).map((plugin) => plugin.slug))
      .toEqual(["dev-test-calendar"]);
  });

  test("matches the dev test plugin by name, publisher, and tags", () => {
    const dev = listPluginManifests().find((plugin) => plugin.slug === "dev-test-calendar")!;
    expect(matchesPluginQuery(dev, "dev test")).toBe(true);
    expect(matchesPluginQuery(dev, "Index")).toBe(true);
    expect(matchesPluginQuery(dev, "dev")).toBe(true);
  });
});

describe("connector capabilities", () => {
  test("derives plugin capabilities from connectors", () => {
    const google = listPluginManifests().find((plugin) => plugin.slug === "google-calendar")!;
    const calendly = listPluginManifests().find((plugin) => plugin.slug === "calendly")!;
    const dev = listPluginManifests().find((plugin) => plugin.slug === "dev-test-calendar")!;
    expect(pluginCapabilities(google)).toEqual(["availability"]);
    expect(pluginCapabilities(dev)).toEqual(["availability", "booking_links"]);
    expect(pluginCapabilities(calendly)).toEqual(["availability", "booking_links"]);
    expect(pluginHasCapability(google, "availability")).toBe(true);
    expect(pluginHasCapability(google, "booking_links")).toBe(false);
    expect(pluginHasCapability(calendly, "booking_links")).toBe(true);
  });

  test("filters the catalog by capability", () => {
    const available = listEnabledPluginManifests(undefined, undefined, { capabilities: ["availability"] });
    expect(available.map((plugin) => plugin.slug)).toEqual([
      "google-calendar",
      "calendly",
      "cal-com",
      "dev-test-calendar",
    ]);
    const booking = listEnabledPluginManifests(undefined, undefined, { capabilities: ["booking_links"] });
    expect(booking.map((plugin) => plugin.slug)).toEqual(["calendly", "cal-com", "dev-test-calendar"]);
  });

  test("multi-value filters match ANY capability by default and ALL when requested", () => {
    const any = listEnabledPluginManifests(undefined, undefined, {
      capabilities: ["booking_links", "availability"],
      match: "any",
    });
    expect(any.map((plugin) => plugin.slug)).toEqual([
      "google-calendar",
      "calendly",
      "cal-com",
      "dev-test-calendar",
    ]);
    const all = listEnabledPluginManifests(undefined, undefined, {
      capabilities: ["availability", "booking_links"],
      match: "all",
    });
    expect(all.map((plugin) => plugin.slug)).toEqual(["calendly", "cal-com", "dev-test-calendar"]);
    const calendly = listPluginManifests().find((plugin) => plugin.slug === "calendly")!;
    const google = listPluginManifests().find((plugin) => plugin.slug === "google-calendar")!;
    expect(pluginHasAnyCapability(google, ["booking_links", "availability"])).toBe(true);
    expect(pluginHasAllCapabilities(google, ["availability", "booking_links"])).toBe(false);
    expect(pluginHasAllCapabilities(calendly, ["availability", "booking_links"])).toBe(true);
  });

  test("parses repeated and comma-separated capability params and reports unknown values", () => {
    expect(parseCapabilityParams(["availability", "booking_links,availability"])).toEqual({
      capabilities: ["availability", "booking_links"],
      unknown: [],
    });
    expect(parseCapabilityParams("availability,nope,booking_links")).toEqual({
      capabilities: ["availability", "booking_links"],
      unknown: ["nope"],
    });
    expect(parseCapabilityParams(null)).toEqual({ capabilities: [], unknown: [] });
  });
});

describe("plugin slugs", () => {
  test("catalog slugs must match a registered manifest", () => {
    expect(isPluginSlug("google-calendar")).toBe(true);
    expect(isPluginSlug("mcp-a1b2c3")).toBe(false);
    expect(isPluginSlug("mcp")).toBe(false);
  });

  test("custom slugs are mcp- plus 6 lowercase hex and are not catalog slugs", () => {
    expect(isCustomPluginSlug("mcp-a1b2c3")).toBe(true);
    expect(isCustomPluginSlug("mcp-A1B2C3")).toBe(false);
    expect(isCustomPluginSlug("mcp-a1b2c")).toBe(false);
    expect(isCustomPluginSlug("mcp")).toBe(false);
    expect(isCustomPluginSlug("google-calendar")).toBe(false);
    expect(isUserPluginSlug("google-calendar")).toBe(true);
    expect(isUserPluginSlug("mcp-a1b2c3")).toBe(true);
    expect(isUserPluginSlug("mcp")).toBe(false);
  });

  test("generates unique custom slugs of the form mcp-<6 hex>", () => {
    const first = generateCustomPluginSlug(() => "abcdef");
    const second = generateCustomPluginSlug(() => "000001");
    expect(first).toBe("mcp-abcdef");
    expect(second).toBe("mcp-000001");
    expect(isCustomPluginSlug(generateCustomPluginSlug())).toBe(true);
    const many = new Set(Array.from({ length: 40 }, () => generateCustomPluginSlug()));
    expect(many.size).toBeGreaterThan(1);
  });
});
