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

export const PLUGIN_SLUGS = ["google-calendar", "calendly", "cal-com", "dev-test-calendar"] as const;
export const DEV_PLUGIN_SLUGS = ["dev-test-calendar"] as const;
export type PluginSlug = (typeof PLUGIN_SLUGS)[number];

export interface PluginConnectorManifest {
  id: string;
  kind: ConnectorKind;
  scopes: string[];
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
    connectors: [{ id: "calendly", kind: "booking_link", scopes: [] }],
  },
  "cal-com": {
    slug: "cal-com",
    name: "Cal.com",
    publisher: "Cal.com",
    description: "busy times when suggesting times",
    icon: "C.",
    version: "1",
    tags: ["calendar", "booking"],
    connectors: [{ id: "cal-com", kind: "booking_link", scopes: [] }],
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
    connectors: [{ id: "dev-test-calendar", kind: "readable_calendar", scopes: [] }],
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
  opts?: { production?: boolean },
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
    .filter((plugin) => matchesPluginQuery(plugin, query ?? ""));
}

