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

export const PLUGIN_SLUGS = ["google-calendar", "calendly", "cal-com"] as const;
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
};

export function isPluginSlug(value: string): value is PluginSlug {
  return (PLUGIN_SLUGS as readonly string[]).includes(value);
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
