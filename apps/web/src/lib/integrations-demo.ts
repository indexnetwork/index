/**
 * Frontend-only demo connections for the integrations UI.
 *
 * This is not an API and does not persist on the server. It exists so the
 * Settings → Access and /settings/integrations screens can be previewed
 * without OAuth clients. Real Google Calendar OAuth replaces the demo path
 * whenever GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET are
 * set on the API. Calendly and Cal.com have no OAuth in this branch — they
 * only use this store. Set DEMO_INTEGRATIONS to false to hide the demo path.
 */
export const DEMO_INTEGRATIONS = true;

export const DEMO_STORAGE_KEY = "index.demo-integrations.v1";

export type DemoPluginId = "google" | "calendly" | "cal.com";
export type DemoConnectorId = "google-calendar" | "calendly" | "cal.com";

export interface DemoConnection {
  pluginId: DemoPluginId;
  connectorId: DemoConnectorId;
}

const listeners = new Set<() => void>();
let snapshot = 0;

function emit() {
  snapshot += 1;
  listeners.forEach((listener) => listener());
}

function read(): DemoConnection[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(DEMO_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is DemoConnection => {
      if (!item || typeof item !== "object") return false;
      const row = item as DemoConnection;
      return typeof row.pluginId === "string" && typeof row.connectorId === "string";
    });
  } catch {
    return [];
  }
}

function write(rows: DemoConnection[]) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(rows));
  emit();
}

export function listDemoConnections(): DemoConnection[] {
  if (!DEMO_INTEGRATIONS) return [];
  return read();
}

export function isDemoConnected(connectorId: DemoConnectorId): boolean {
  return listDemoConnections().some((row) => row.connectorId === connectorId);
}

export function connectDemo(pluginId: DemoPluginId, connectorId: DemoConnectorId): void {
  if (!DEMO_INTEGRATIONS) return;
  const current = read();
  if (current.some((row) => row.connectorId === connectorId)) return;
  write([...current, { pluginId, connectorId }]);
}

export function disconnectDemo(connectorId: DemoConnectorId): void {
  if (!DEMO_INTEGRATIONS) return;
  write(read().filter((row) => row.connectorId !== connectorId));
}

export function disconnectDemoPlugin(pluginId: DemoPluginId): void {
  if (!DEMO_INTEGRATIONS) return;
  write(read().filter((row) => row.pluginId !== pluginId));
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
