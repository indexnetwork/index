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
 */
export const DEMO_INTEGRATIONS = true;

export const DEMO_STORAGE_KEY = "index.demo-integrations.v1";

export type DemoPluginId = "google" | "calendly" | "cal.com";
export type DemoConnectorId = "google-calendar" | "calendly" | "cal.com";

export interface DemoConnection {
  pluginId: DemoPluginId;
  connectorId: DemoConnectorId;
}

export interface DemoIntegrationsState {
  installed: DemoPluginId[];
  connections: DemoConnection[];
}

const PLUGIN_IDS: DemoPluginId[] = ["google", "calendly", "cal.com"];

const listeners = new Set<() => void>();
let snapshot = 0;

function emit() {
  snapshot += 1;
  listeners.forEach((listener) => listener());
}

function isPluginId(value: unknown): value is DemoPluginId {
  return typeof value === "string" && (PLUGIN_IDS as string[]).includes(value);
}

function isConnection(value: unknown): value is DemoConnection {
  if (!value || typeof value !== "object") return false;
  const row = value as DemoConnection;
  return isPluginId(row.pluginId) && typeof row.connectorId === "string";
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

const EMPTY: DemoIntegrationsState = { installed: [], connections: [] };

/** Accept the current object shape, or migrate a v1 array of connections. */
export function parseDemoState(raw: unknown): DemoIntegrationsState {
  if (raw == null) return { ...EMPTY, installed: [], connections: [] };
  if (Array.isArray(raw)) {
    const connections = raw.filter(isConnection);
    return {
      installed: uniquePlugins(connections.map((row) => row.pluginId)),
      connections,
    };
  }
  if (typeof raw !== "object") return { installed: [], connections: [] };
  const record = raw as { installed?: unknown; connections?: unknown };
  const connections = Array.isArray(record.connections) ? record.connections.filter(isConnection) : [];
  const listed = Array.isArray(record.installed) ? record.installed.filter(isPluginId) : [];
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
    installed: uniquePlugins(state.installed.filter(isPluginId)),
    connections: state.connections.filter(isConnection),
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
  if (current.installed.includes(pluginId)) return;
  write({ ...current, installed: [...current.installed, pluginId] });
}

export function uninstallDemoPlugin(pluginId: DemoPluginId): void {
  const current = read();
  write({
    installed: current.installed.filter((id) => id !== pluginId),
    connections: current.connections.filter((row) => row.pluginId !== pluginId),
  });
}

export function connectDemo(pluginId: DemoPluginId, connectorId: DemoConnectorId): void {
  if (!DEMO_INTEGRATIONS) return;
  const current = read();
  const connections = current.connections.some((row) => row.connectorId === connectorId)
    ? current.connections
    : [...current.connections, { pluginId, connectorId }];
  const installed = current.installed.includes(pluginId)
    ? current.installed
    : [...current.installed, pluginId];
  write({ installed, connections });
}

export function disconnectDemo(connectorId: DemoConnectorId): void {
  if (!DEMO_INTEGRATIONS) return;
  const current = read();
  write({ ...current, connections: current.connections.filter((row) => row.connectorId !== connectorId) });
}

export function disconnectDemoPlugin(pluginId: DemoPluginId): void {
  if (!DEMO_INTEGRATIONS) return;
  const current = read();
  write({ ...current, connections: current.connections.filter((row) => row.pluginId !== pluginId) });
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
