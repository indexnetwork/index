/**
 * Frontend-only demo state for the integrations UI.
 *
 * This is not an API and does not persist on the server. It exists so the
 * Settings → Access and /settings/integrations screens can be previewed
 * without OAuth clients. Real Google Calendar OAuth replaces the demo
 * connection path whenever GOOGLE_CALENDAR_CLIENT_ID and
 * GOOGLE_CALENDAR_CLIENT_SECRET are set on the API. Calendly and Cal.com
 * have no OAuth in this branch — they only use this store for connections.
 * Installed/enabled plugins are also kept here so Access can list only
 * plugins you have added. Set DEMO_INTEGRATIONS to false to hide demo
 * connections; add/remove plugin still uses this store.
 *
 * Legacy v1 keys (`google`, `cal.com`) are migrated to `google-calendar`
 * and `cal-com` when the store is read.
 */
import { PLUGIN_SLUGS, type PluginSlug } from "@indexnetwork/protocol";

export const DEMO_INTEGRATIONS = true;

export const DEMO_STORAGE_KEY = "index.demo-integrations.v1";

export type DemoPluginId = PluginSlug;
export type DemoConnectorId = "google-calendar" | "calendly" | "cal-com";

export interface DemoConnection {
  pluginId: DemoPluginId;
  connectorId: DemoConnectorId;
}

export interface DemoIntegrationsState {
  installed: DemoPluginId[];
  connections: DemoConnection[];
}

const PLUGIN_IDS: DemoPluginId[] = [...PLUGIN_SLUGS];

const PLUGIN_ALIASES: Record<string, DemoPluginId> = {
  google: "google-calendar",
  "google-calendar": "google-calendar",
  calendly: "calendly",
  "cal.com": "cal-com",
  "cal-com": "cal-com",
};

const CONNECTOR_ALIASES: Record<string, DemoConnectorId> = {
  "google-calendar": "google-calendar",
  calendly: "calendly",
  "cal.com": "cal-com",
  "cal-com": "cal-com",
};

const listeners = new Set<() => void>();
let snapshot = 0;

function emit() {
  snapshot += 1;
  listeners.forEach((listener) => listener());
}

function isPluginId(value: unknown): value is DemoPluginId {
  if (typeof value !== "string") return false;
  return (PLUGIN_IDS as string[]).includes(PLUGIN_ALIASES[value] ?? value);
}

function normalizePluginId(value: unknown): DemoPluginId | null {
  if (typeof value !== "string") return null;
  return PLUGIN_ALIASES[value] ?? (isPluginId(value) ? value : null);
}

function normalizeConnectorId(value: unknown): DemoConnectorId | null {
  if (typeof value !== "string") return null;
  return CONNECTOR_ALIASES[value] ?? null;
}

function isConnection(value: unknown): value is DemoConnection {
  if (!value || typeof value !== "object") return false;
  const row = value as DemoConnection;
  return normalizePluginId(row.pluginId) !== null && normalizeConnectorId(row.connectorId) !== null;
}

function uniquePlugins(ids: DemoPluginId[]): DemoPluginId[] {
  const seen = new Set<DemoPluginId>();
  const result: DemoPluginId[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Accept the current object shape, or migrate a v1 array of connections and old slugs. */
export function parseDemoState(raw: unknown): DemoIntegrationsState {
  if (raw == null || typeof raw !== "object") return { installed: [], connections: [] };
  const source = Array.isArray(raw)
    ? { installed: [], connections: raw }
    : raw as { installed?: unknown; connections?: unknown };
  const connections = (Array.isArray(source.connections) ? source.connections : [])
    .filter(isConnection)
    .map((row) => ({
      pluginId: normalizePluginId(row.pluginId)!,
      connectorId: normalizeConnectorId(row.connectorId)!,
    }));
  const listed = Array.isArray(raw)
    ? connections.map((row) => row.pluginId)
    : Array.isArray(source.installed)
      ? source.installed.map(normalizePluginId).filter((id): id is DemoPluginId => id !== null)
      : [];
  return {
    installed: uniquePlugins(listed),
    connections,
  };
}

function read(): DemoIntegrationsState {
  if (typeof localStorage === "undefined") return { installed: [], connections: [] };
  try {
    const raw = localStorage.getItem(DEMO_STORAGE_KEY);
    if (!raw) return { installed: [], connections: [] };
    return parseDemoState(JSON.parse(raw) as unknown);
  } catch {
    return { installed: [], connections: [] };
  }
}

function write(state: DemoIntegrationsState) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify({
    installed: uniquePlugins(state.installed),
    connections: state.connections.filter(isConnection).map((row) => ({
      pluginId: normalizePluginId(row.pluginId)!,
      connectorId: normalizeConnectorId(row.connectorId)!,
    })),
  }));
  emit();
}

export function listDemoConnections(): DemoConnection[] {
  if (!DEMO_INTEGRATIONS) return [];
  return read().connections;
}

export function isDemoConnected(connectorId: DemoConnectorId): boolean {
  return listDemoConnections().some((row) => row.connectorId === connectorId);
}

export function listDemoInstalled(): DemoPluginId[] {
  return read().installed;
}

export function isDemoInstalled(pluginId: DemoPluginId): boolean {
  return listDemoInstalled().includes(pluginId);
}

export function installDemoPlugin(pluginId: DemoPluginId): void {
  const current = read();
  const slug = normalizePluginId(pluginId);
  if (!slug || current.installed.includes(slug)) return;
  write({ ...current, installed: [...current.installed, slug] });
}

export function uninstallDemoPlugin(pluginId: DemoPluginId): void {
  const slug = normalizePluginId(pluginId);
  if (!slug) return;
  const current = read();
  write({
    installed: current.installed.filter((id) => id !== slug),
    connections: current.connections.filter((row) => row.pluginId !== slug),
  });
}

export function connectDemo(pluginId: DemoPluginId, connectorId: DemoConnectorId): void {
  if (!DEMO_INTEGRATIONS) return;
  const slug = normalizePluginId(pluginId);
  const connector = normalizeConnectorId(connectorId);
  if (!slug || !connector) return;
  const current = read();
  const connections = current.connections.some((row) => row.connectorId === connector)
    ? current.connections
    : [...current.connections, { pluginId: slug, connectorId: connector }];
  const installed = current.installed.includes(slug)
    ? current.installed
    : [...current.installed, slug];
  write({ installed, connections });
}

export function disconnectDemo(connectorId: DemoConnectorId): void {
  if (!DEMO_INTEGRATIONS) return;
  const connector = normalizeConnectorId(connectorId);
  if (!connector) return;
  const current = read();
  write({ ...current, connections: current.connections.filter((row) => row.connectorId !== connector) });
}

export function disconnectDemoPlugin(pluginId: DemoPluginId): void {
  if (!DEMO_INTEGRATIONS) return;
  const slug = normalizePluginId(pluginId);
  if (!slug) return;
  const current = read();
  write({ ...current, connections: current.connections.filter((row) => row.pluginId !== slug) });
}

/** Subscribe to demo connection changes, including other tabs. */
export function subscribeDemo(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined") {
    const onStorage = (event: StorageEvent) => {
      if (event.key === DEMO_STORAGE_KEY) {
        snapshot += 1;
        listener();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => { listeners.delete(listener); };
}

export function getDemoSnapshot(): number {
  return snapshot;
}

