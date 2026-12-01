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
 * and `cal-com` when the store is read. Legacy connection rows without an
 * id or availability flag get a stable id and availability on.
 */
import { PLUGIN_SLUGS, type PluginSlug } from "@indexnetwork/protocol";

export const DEMO_INTEGRATIONS = true;

export const DEMO_STORAGE_KEY = "index.demo-integrations.v1";

export type DemoPluginId = PluginSlug;
export type DemoConnectorId = "google-calendar" | "calendly" | "cal-com" | "dev-test-calendar";

export interface DemoConnection {
  id: string;
  pluginId: DemoPluginId;
  connectorId: DemoConnectorId;
  accountEmail?: string | null;
  displayName?: string;
  availability: boolean;
}

export interface DemoIntegrationsState {
  installed: DemoPluginId[];
  enabled: Record<string, boolean>;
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
  "dev-test-calendar": "dev-test-calendar",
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

function stableConnectionId(pluginId: DemoPluginId, connectorId: DemoConnectorId, index = 0): string {
  return index === 0 ? `demo:${pluginId}:${connectorId}` : `demo:${pluginId}:${connectorId}:${index + 1}`;
}

function normalizeConnection(value: unknown, usedIds: Set<string>): DemoConnection | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const pluginId = normalizePluginId(row.pluginId);
  const connectorId = normalizeConnectorId(row.connectorId);
  if (!pluginId || !connectorId) return null;
  let id = typeof row.id === "string" && row.id.trim() ? row.id.trim() : stableConnectionId(pluginId, connectorId);
  if (usedIds.has(id)) {
    let n = 2;
    while (usedIds.has(`${id}:${n}`)) n += 1;
    id = `${id}:${n}`;
  }
  usedIds.add(id);
  const connection: DemoConnection = { id, pluginId, connectorId, availability: row.availability !== false };
  if (typeof row.accountEmail === "string") connection.accountEmail = row.accountEmail;
  if (typeof row.displayName === "string") connection.displayName = row.displayName;
  return connection;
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

function uniqueConnections(rows: DemoConnection[]): DemoConnection[] {
  const seen = new Set<string>();
  const result: DemoConnection[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    result.push(row);
  }
  return result;
}

function normalizeEnabled(raw: unknown, installed: DemoPluginId[]): Record<string, boolean> {
  const enabled: Record<string, boolean> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const slug = normalizePluginId(key);
      if (slug && typeof value === "boolean") enabled[slug] = value;
    }
  }
  for (const slug of Object.keys(enabled)) {
    if (!installed.includes(slug as DemoPluginId)) delete enabled[slug];
  }
  return enabled;
}

function emptyState(): DemoIntegrationsState {
  return { installed: [], enabled: {}, connections: [] };
}

/** Accept the current object shape, or migrate a v1 array of connections and old slugs. */
export function parseDemoState(raw: unknown): DemoIntegrationsState {
  if (raw == null || typeof raw !== "object") return emptyState();
  const source = Array.isArray(raw)
    ? { installed: [], connections: raw, enabled: {} }
    : raw as { installed?: unknown; connections?: unknown; enabled?: unknown };
  const usedIds = new Set<string>();
  const connections = uniqueConnections(
    (Array.isArray(source.connections) ? source.connections : [])
      .map((row) => normalizeConnection(row, usedIds))
      .filter((row): row is DemoConnection => row !== null),
  );
  const listed = Array.isArray(raw)
    ? connections.map((row) => row.pluginId)
    : Array.isArray(source.installed)
      ? source.installed.map(normalizePluginId).filter((id): id is DemoPluginId => id !== null)
      : [];
  const installed = uniquePlugins(listed);
  return {
    installed,
    enabled: normalizeEnabled(source.enabled, installed),
    connections,
  };
}

function read(): DemoIntegrationsState {
  if (typeof localStorage === "undefined") return emptyState();
  try {
    const raw = localStorage.getItem(DEMO_STORAGE_KEY);
    if (!raw) return emptyState();
    return parseDemoState(JSON.parse(raw) as unknown);
  } catch {
    return emptyState();
  }
}

function write(state: DemoIntegrationsState) {
  if (typeof localStorage === "undefined") return;
  const installed = uniquePlugins(state.installed);
  localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify({
    installed,
    enabled: normalizeEnabled(state.enabled, installed),
    connections: uniqueConnections(state.connections),
  }));
  emit();
}

function demoEmail(connectorId: DemoConnectorId, index: number): string {
  return index === 0 ? `demo@${connectorId}.example` : `demo+${index + 1}@${connectorId}.example`;
}

export function listDemoConnections(): DemoConnection[] {
  if (!DEMO_INTEGRATIONS) return [];
  return read().connections;
}

export function getDemoConnection(id: string): DemoConnection | undefined {
  return listDemoConnections().find((row) => row.id === id);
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

export function isDemoPluginEnabled(pluginId: DemoPluginId): boolean {
  const current = read();
  if (!current.installed.includes(pluginId)) return true;
  return current.enabled[pluginId] !== false;
}

export function setDemoPluginEnabled(pluginId: DemoPluginId, enabled: boolean): void {
  const slug = normalizePluginId(pluginId);
  if (!slug) return;
  const current = read();
  if (!current.installed.includes(slug)) return;
  write({ ...current, enabled: { ...current.enabled, [slug]: enabled } });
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
  const enabled = { ...current.enabled };
  delete enabled[slug];
  write({
    installed: current.installed.filter((id) => id !== slug),
    enabled,
    connections: current.connections.filter((row) => row.pluginId !== slug),
  });
}

export function connectDemo(pluginId: DemoPluginId, connectorId: DemoConnectorId, opts?: { additional?: boolean }): DemoConnection | undefined {
  if (!DEMO_INTEGRATIONS) return undefined;
  const slug = normalizePluginId(pluginId);
  const connector = normalizeConnectorId(connectorId);
  if (!slug || !connector) return undefined;
  const current = read();
  if (!opts?.additional) {
    const existing = current.connections.find((row) => row.pluginId === slug && row.connectorId === connector);
    if (existing) {
      const installed = current.installed.includes(slug) ? current.installed : [...current.installed, slug];
      if (installed !== current.installed) write({ ...current, installed });
      return existing;
    }
  }
  const index = current.connections.filter((row) => row.connectorId === connector).length;
  const row: DemoConnection = {
    id: opts?.additional ? stableConnectionId(slug, connector, index) + `:${Date.now()}` : stableConnectionId(slug, connector, index),
    pluginId: slug,
    connectorId: connector,
    accountEmail: demoEmail(connector, index),
    availability: true,
  };
  const installed = current.installed.includes(slug) ? current.installed : [...current.installed, slug];
  write({ ...current, installed, connections: [...current.connections, row] });
  return row;
}

/** Remove one connection by id, or every connection on a connector id. */
export function disconnectDemo(id: string): void {
  if (!DEMO_INTEGRATIONS) return;
  const current = read();
  const byId = current.connections.some((row) => row.id === id);
  const connector = normalizeConnectorId(id);
  write({
    ...current,
    connections: byId
      ? current.connections.filter((row) => row.id !== id)
      : current.connections.filter((row) => row.connectorId !== connector),
  });
}

export function disconnectDemoPlugin(pluginId: DemoPluginId): void {
  if (!DEMO_INTEGRATIONS) return;
  const slug = normalizePluginId(pluginId);
  if (!slug) return;
  const current = read();
  write({ ...current, connections: current.connections.filter((row) => row.pluginId !== slug) });
}

export function updateDemoConnection(id: string, patch: { availability?: boolean; displayName?: string }): DemoConnection | undefined {
  const current = read();
  let updated: DemoConnection | undefined;
  const connections = current.connections.map((row) => {
    if (row.id !== id) return row;
    updated = {
      ...row,
      availability: patch.availability ?? row.availability,
      displayName: patch.displayName !== undefined ? (patch.displayName.trim() || undefined) : row.displayName,
    };
    return updated;
  });
  if (!updated) return undefined;
  write({ ...current, connections });
  return updated;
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
