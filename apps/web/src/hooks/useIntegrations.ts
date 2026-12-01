import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAvailability } from "@/contexts/APIContext";
import { DEMO_INTEGRATIONS, connectDemo, disconnectDemo, getDemoSnapshot, installDemoPlugin, isDemoConnected, isDemoInstalled, subscribeDemo, uninstallDemoPlugin, type DemoConnectorId, type DemoPluginId } from "@/lib/integrations-demo";
import type { AvailabilityConnection, AvailabilityTestResult } from "@/services/availability";

export type IntegrationPluginId = DemoPluginId;

export interface IntegrationConnector {
  id: DemoConnectorId;
  pluginId: IntegrationPluginId;
  name: string;
  /** Short muted status line under the connector name. */
  detail: string;
  connected: boolean;
  /** True when this connection came from the frontend demo store, not the API. */
  demo: boolean;
  /** Tooltip, e.g. env-var hint. */
  title?: string;
}

export interface IntegrationPlugin {
  id: IntegrationPluginId;
  name: string;
  monogram: string;
  by: string;
  /** Enabled on Access, either added in the demo store or via a real connection. */
  installed: boolean;
  connectors: IntegrationConnector[];
}

const CATALOG: Array<{
  id: IntegrationPluginId;
  name: string;
  monogram: string;
  by: string;
  connectors: Array<{ id: DemoConnectorId; name: string; idleDetail: string }>;
}> = [
  {
    id: "google",
    name: "google",
    monogram: "G",
    by: "google",
    connectors: [{ id: "google-calendar", name: "google calendar", idleDetail: "free/busy on demand, never stored" }],
  },
  {
    id: "calendly",
    name: "calendly",
    monogram: "CY",
    by: "calendly",
    connectors: [{ id: "calendly", name: "calendly", idleDetail: "availability when suggesting times" }],
  },
  {
    id: "cal.com",
    name: "cal.com",
    monogram: "C.",
    by: "cal.com",
    connectors: [{ id: "cal.com", name: "cal.com", idleDetail: "busy times when suggesting times" }],
  },
];

function googleConnectorState(
  googleConfigured: boolean | null,
  googleConnection: AvailabilityConnection | null,
): Pick<IntegrationConnector, "connected" | "demo" | "detail" | "title"> {
  if (googleConfigured && googleConnection) {
    return {
      connected: true,
      demo: false,
      detail: googleConnection.lastError
        ? `availability on · last error: ${googleConnection.lastError}`
        : "availability on · free/busy read when suggesting times",
    };
  }
  if (!googleConfigured && DEMO_INTEGRATIONS && isDemoConnected("google-calendar")) {
    return {
      connected: true,
      demo: true,
      detail: "demo · availability on",
    };
  }
  return {
    connected: false,
    demo: false,
    detail: "free/busy on demand, never stored",
    title: !googleConfigured && !DEMO_INTEGRATIONS
      ? "Add GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET, then restart the API."
      : undefined,
  };
}

/**
 * Integrations hook.
 *
 * Google calendar uses the real OAuth API when GOOGLE_CALENDAR_CLIENT_ID/SECRET
 * are configured. If they are not, and DEMO_INTEGRATIONS is true, a frontend-only
 * localStorage connection is used instead. Calendly and Cal.com are demo-only.
 */
export function useIntegrations() {
  const availability = useAvailability();
  const demoVersion = useSyncExternalStore(subscribeDemo, getDemoSnapshot, () => 0);

  const [connections, setConnections] = useState<AvailabilityConnection[] | null>(null);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [results, setResults] = useState<Record<string, AvailabilityTestResult>>({});

  const reload = useCallback(async () => {
    const [list, status] = await Promise.all([availability.list(), availability.googleStatus()]);
    setConnections(list);
    setGoogleConfigured(status.configured);
    setLoadError(null);
  }, [availability]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([availability.list(), availability.googleStatus()])
      .then(([list, status]) => {
        if (cancelled) return;
        setConnections(list);
        setGoogleConfigured(status.configured);
        setLoadError(null);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : "couldn't load integrations");
      });
    return () => { cancelled = true; };
  }, [availability]);

  const googleConnection = connections?.find((connection) => connection.kind === "oauth" && connection.provider === "google") ?? null;

  const plugins = useMemo<IntegrationPlugin[]>(() => {
    void demoVersion;
    const google = googleConnectorState(googleConfigured, googleConnection);
    return CATALOG.map((plugin) => ({
      ...plugin,
      installed: isDemoInstalled(plugin.id) || (plugin.id === "google" && Boolean(googleConnection)),
      connectors: plugin.connectors.map((connector) => {
        if (connector.id === "google-calendar") {
          return { ...connector, pluginId: plugin.id, ...google };
        }
        const connected = DEMO_INTEGRATIONS && isDemoConnected(connector.id);
        return {
          ...connector,
          pluginId: plugin.id,
          connected,
          demo: connected,
          detail: connected ? "demo · connected" : connector.idleDetail,
        };
      }),
    }));
  }, [demoVersion, googleConfigured, googleConnection]);

  const connect = useCallback(async (connector: IntegrationConnector) => {
    if (connector.id === "google-calendar" && googleConfigured) {
      setStarting(true);
      try {
        const { authorizeUrl } = await availability.startGoogle();
        window.location.assign(authorizeUrl);
      } catch (err) {
        setStarting(false);
        throw err;
      }
      return;
    }
    if (connector.id === "google-calendar" && !googleConfigured && !DEMO_INTEGRATIONS) {
      return;
    }
    connectDemo(connector.pluginId, connector.id);
  }, [availability, googleConfigured]);

  const disconnect = useCallback(async (connector: IntegrationConnector) => {
    if (connector.id === "google-calendar" && googleConnection && !connector.demo) {
      await availability.remove(googleConnection.id);
      setConnections((current) => current?.filter((item) => item.id !== googleConnection.id) ?? null);
      setResults((current) => {
        const next = { ...current };
        delete next[googleConnection.id];
        return next;
      });
      return;
    }
    disconnectDemo(connector.id);
  }, [availability, googleConnection]);

  const addPlugin = useCallback((plugin: IntegrationPlugin) => {
    installDemoPlugin(plugin.id);
  }, []);

  const removePlugin = useCallback(async (plugin: IntegrationPlugin) => {
    for (const connector of plugin.connectors.filter((item) => item.connected)) {
      await disconnect(connector);
    }
    uninstallDemoPlugin(plugin.id);
  }, [disconnect]);

  const testGoogle = useCallback(async () => {
    if (!googleConnection) return undefined;
    setTestingId(googleConnection.id);
    try {
      const result = await availability.test(googleConnection.id);
      setResults((current) => ({ ...current, [googleConnection.id]: result }));
      setConnections((current) => current?.map((item) => item.id === googleConnection.id ? result.connection : item) ?? null);
      return result;
    } finally {
      setTestingId(null);
    }
  }, [availability, googleConnection]);

  return {
    plugins,
    loading: connections === null || googleConfigured === null,
    loadError,
    reload,
    googleConfigured,
    googleConnection,
    googleConnectDisabled: googleConfigured === false && !DEMO_INTEGRATIONS,
    starting,
    testingId,
    results,
    connect,
    disconnect,
    addPlugin,
    removePlugin,
    testGoogle,
  };
}

export function connectionCountLabel(plugins: IntegrationPlugin[]): { plugins: number; connections: number } {
  const installed = plugins.filter((plugin) => plugin.installed);
  const connections = plugins.reduce((sum, plugin) => sum + plugin.connectors.filter((connector) => connector.connected).length, 0);
  return { plugins: installed.length, connections };
}

export function pluginDetailLine(plugin: IntegrationPlugin): string {
  const connected = plugin.connectors.filter((connector) => connector.connected);
  if (connected.length === 0) {
    return plugin.connectors.map((connector) => connector.name).join(" · ");
  }
  return connected
    .map((connector) => `${connector.name}${connector.connected ? `: ${connector.detail}` : ""}`)
    .join("  ·  ");
}
