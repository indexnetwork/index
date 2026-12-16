/**
 * Integration plugin catalog, keyed by slug.
 *
 * This is the source of truth for which plugins exist. Plugin slugs and
 * connector ids are stored as text and validated against this catalog,
 * the same way `user_socials.label` is a text value checked in code.
 * Tags are optional and used for search.
 */

export const CONNECTOR_KINDS = ["readable_calendar", "booking_link"] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

/** What a connector can be used for. Start with availability; booking_links is for scheduling links. */
export const CONNECTOR_CAPABILITIES = ["availability", "booking_links"] as const;
export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];

/** Generated slugs for future custom MCP plugin rows. Not validated against the catalog. */
export const CUSTOM_PLUGIN_SLUG_PATTERN = /^mcp-[0-9a-f]{6}$/;

export const PLUGIN_SLUGS = ["google-calendar", "calendly", "cal-com", "dev-test-calendar"] as const;
export const DEV_PLUGIN_SLUGS = ["dev-test-calendar"] as const;
export type PluginSlug = (typeof PLUGIN_SLUGS)[number];

export interface PluginConnectorManifest {
  id: string;
  kind: ConnectorKind;
  scopes: string[];
  capabilities: ConnectorCapability[];
}

export interface PluginManifest {
  slug: PluginSlug;
  name: string;
  publisher: string;
  description: string;
  icon: string;
  version: string;
  tags?: string[];
  /** Present only on development/testing plugins. Hidden in production unless allowlisted. */
  dev?: boolean;
  connectors: PluginConnectorManifest[];
}

export const GOOGLE_CALENDAR_FREEBUSY_SCOPE = "https://www.googleapis.com/auth/calendar.freebusy";

export const PLUGIN_MANIFESTS: Record<PluginSlug, PluginManifest> = {
  "google-calendar": {
    slug: "google-calendar",
    name: "Google Calendar",
    publisher: "Google",
    description: "free/busy on demand, never stored",
    icon: "G",
    version: "1",
    tags: ["calendar", "availability", "google"],
    connectors: [
      {
        id: "google-calendar",
        kind: "readable_calendar",
        scopes: [GOOGLE_CALENDAR_FREEBUSY_SCOPE],
        capabilities: ["availability"],
      },
    ],
  },
  calendly: {
    slug: "calendly",
    name: "Calendly",
    publisher: "Calendly",
    description: "availability when suggesting times",
    icon: "CY",
    version: "1",
    tags: ["calendar", "booking"],
    connectors: [{ id: "calendly", kind: "booking_link", scopes: [], capabilities: ["availability", "booking_links"] }],
  },
  "cal-com": {
    slug: "cal-com",
    name: "Cal.com",
    publisher: "Cal.com",
    description: "busy times when suggesting times",
    icon: "C.",
    version: "1",
    tags: ["calendar", "booking"],
    connectors: [{ id: "cal-com", kind: "booking_link", scopes: [], capabilities: ["availability", "booking_links"] }],
  },
  "dev-test-calendar": {
    slug: "dev-test-calendar",
    name: "Dev Test Calendar",
    publisher: "Index (dev)",
    description: "deterministic busy times for local development, never stored",
    icon: "DT",
    version: "1",
    tags: ["calendar", "dev"],
    dev: true,
    connectors: [{ id: "dev-test-calendar", kind: "readable_calendar", scopes: [], capabilities: ["availability", "booking_links"] }],
  },
};

export function isPluginSlug(value: string): value is PluginSlug {
  return (PLUGIN_SLUGS as readonly string[]).includes(value);
}

export function isDevPluginSlug(value: string): boolean {
  return (DEV_PLUGIN_SLUGS as readonly string[]).includes(value);
}

export function getPluginManifest(slug: string): PluginManifest | undefined {
  return isPluginSlug(slug) ? PLUGIN_MANIFESTS[slug] : undefined;
}

export function listPluginManifests(): PluginManifest[] {
  return PLUGIN_SLUGS.map((slug) => PLUGIN_MANIFESTS[slug]);
}

export function getConnectorManifest(pluginSlug: string, connectorId: string): PluginConnectorManifest | undefined {
  return getPluginManifest(pluginSlug)?.connectors.find((connector) => connector.id === connectorId);
}

export function isCatalogConnector(pluginSlug: string, connectorId: string): boolean {
  return getConnectorManifest(pluginSlug, connectorId) !== undefined;
}

export function matchesPluginSearch(fields: Array<string | undefined | null>, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.filter((value): value is string => Boolean(value)).join(" ").toLowerCase().includes(needle);
}

/** Filter a catalog plugin by name, publisher, description, and tags. */
export function matchesPluginQuery(plugin: PluginManifest, query: string): boolean {
  return matchesPluginSearch([plugin.name, plugin.publisher, plugin.description, ...(plugin.tags ?? [])], query);
}

export interface EnabledPluginsConfig {
  slugs: PluginSlug[];
  unknown: string[];
  /** True when ENABLED_PLUGINS was set to an explicit slug list (not the default-all). */
  explicit: boolean;
}

/**
 * Parse ENABLED_PLUGINS (comma- or whitespace-separated slugs).
 * Unset, empty, `*`, or `all` means every registered catalog slug.
 * Unknown tokens are returned in `unknown` for the host to reject.
 */
export function parseEnabledPlugins(raw?: string | null): EnabledPluginsConfig {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "all") {
    return { slugs: [...PLUGIN_SLUGS], unknown: [], explicit: false };
  }
  const tokens = trimmed.split(/[,\s]+/).map((token) => token.trim()).filter(Boolean);
  const slugs: PluginSlug[] = [];
  const unknown: string[] = [];
  const seen = new Set<PluginSlug>();
  for (const token of tokens) {
    if (isPluginSlug(token)) {
      if (!seen.has(token)) {
        seen.add(token);
        slugs.push(token);
      }
      continue;
    }
    unknown.push(token);
  }
  return { slugs, unknown, explicit: true };
}

/**
 * Catalog plugins after the ENABLED_PLUGINS allowlist and search.
 * Dev-only plugins are hidden when `production` is true, unless they were
 * explicitly listed in ENABLED_PLUGINS.
 */
export function listEnabledPluginManifests(
  raw?: string | null,
  query?: string,
  opts?: { production?: boolean; capabilities?: string[]; match?: "any" | "all" },
): PluginManifest[] {
  const parsed = parseEnabledPlugins(raw);
  const allowed = new Set(parsed.slugs);
  return listPluginManifests()
    .filter((plugin) => allowed.has(plugin.slug))
    .filter((plugin) => {
      if (!plugin.dev && !isDevPluginSlug(plugin.slug)) return true;
      if (!opts?.production) return true;
      return parsed.explicit && allowed.has(plugin.slug);
    })
    .filter((plugin) => matchesPluginQuery(plugin, query ?? ""))
    .filter((plugin) => pluginMatchesCapabilities(plugin, opts?.capabilities ?? [], opts?.match ?? "any"));
}

export function isCustomPluginSlug(value: string): boolean {
  return CUSTOM_PLUGIN_SLUG_PATTERN.test(value);
}

export function isUserPluginSlug(value: string): boolean {
  return isPluginSlug(value) || isCustomPluginSlug(value);
}

/** 6 lowercase hex chars, e.g. mcp-a1b2c3. Caller must retry on (user_id, slug) collisions. */
export function generateCustomPluginSlug(randomHex?: () => string): string {
  const hex = (randomHex ?? defaultCustomSlugHex)();
  if (!/^[0-9a-f]{6}$/.test(hex)) {
    throw new Error("custom plugin slug entropy must be 6 lowercase hex characters");
  }
  return `mcp-${hex}`;
}

function defaultCustomSlugHex(): string {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Unique capabilities advertised by any of the plugin's connectors, in catalog order. */
export function pluginCapabilities(plugin: PluginManifest): ConnectorCapability[] {
  const seen = new Set<ConnectorCapability>();
  for (const connector of plugin.connectors) {
    for (const capability of connector.capabilities) seen.add(capability);
  }
  return CONNECTOR_CAPABILITIES.filter((capability) => seen.has(capability));
}

export function isConnectorCapability(value: string): value is ConnectorCapability {
  return (CONNECTOR_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Flatten repeated and comma-separated `capability` query values.
 * Unknown tokens are returned in `unknown` so the host can reject them with 400.
 */
export function parseCapabilityParams(raw?: string | string[] | null): { capabilities: ConnectorCapability[]; unknown: string[] } {
  const values = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  const tokens: string[] = [];
  for (const value of values) {
    for (const token of value.split(",").map((part) => part.trim()).filter(Boolean)) {
      tokens.push(token);
    }
  }
  const capabilities: ConnectorCapability[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isConnectorCapability(key)) capabilities.push(key);
    else unknown.push(token);
  }
  return { capabilities, unknown };
}

export function pluginHasCapability(plugin: PluginManifest, capability: string): boolean {
  return pluginCapabilities(plugin).includes(capability as ConnectorCapability);
}

export function pluginHasAnyCapability(plugin: PluginManifest, capabilities: string[]): boolean {
  if (capabilities.length === 0) return true;
  return capabilities.some((capability) => pluginHasCapability(plugin, capability));
}

export function pluginHasAllCapabilities(plugin: PluginManifest, capabilities: string[]): boolean {
  if (capabilities.length === 0) return true;
  return capabilities.every((capability) => pluginHasCapability(plugin, capability));
}

export function pluginMatchesCapabilities(
  plugin: PluginManifest,
  capabilities: string[],
  match: "any" | "all" = "any",
): boolean {
  return match === "all"
    ? pluginHasAllCapabilities(plugin, capabilities)
    : pluginHasAnyCapability(plugin, capabilities);
}

export function connectorHasCapability(pluginSlug: string, connectorId: string, capability: string): boolean {
  const connector = getConnectorManifest(pluginSlug, connectorId);
  return Boolean(connector && (connector.capabilities as string[]).includes(capability));
}

export function customManifestHasCapability(
  manifest: { capabilities?: string[] } | null | undefined,
  capability: string,
): boolean {
  return Boolean(manifest?.capabilities?.includes(capability));
}

