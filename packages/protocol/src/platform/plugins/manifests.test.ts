import { describe, expect, test } from "bun:test";

import { listEnabledPluginManifests, listPluginManifests, matchesPluginQuery, parseEnabledPlugins } from "./manifests";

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
