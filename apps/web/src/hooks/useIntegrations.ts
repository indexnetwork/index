import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAvailability } from "@/contexts/APIContext";
import { listEnabledPluginManifests, matchesPluginSearch, type PluginConnectorManifest, type PluginManifest } from "@indexnetwork/protocol";
import { getDemoSnapshot, installDemoPlugin, isDemoInstalled, isDemoPluginEnabled, setDemoPluginEnabled, subscribeDemo, uninstallDemoPlugin, type DemoConnectorId, type DemoPluginId } from "@/lib/integrations-demo";
import type { PluginConnection, AvailabilityTestResult, CatalogPlugin, UserPlugin } from "@/services/availability";

export type IntegrationPluginId = DemoPluginId;
export type PluginUnavailableReason = "oauth_unavailable";

export interface IntegrationAccount {
  id: string;
  connectorId: DemoConnectorId;
  pluginId: IntegrationPluginId;
  name: string;
  detail: string;
  email?: string | null;
  availability: boolean;
  lastError?: string | null;
}

export interface IntegrationConnector {
  id: DemoConnectorId;
  pluginId: IntegrationPluginId;
  name: string;
  /** Short muted status line under the connector name when no account is linked. */
  detail: string;
  connected: boolean;
  accounts: IntegrationAccount[];
  connectable: boolean;
  reason?: PluginUnavailableReason;
  /** Tooltip, e.g. env-var hint. */
  title?: string;
}

export interface IntegrationPlugin {
  id: IntegrationPluginId;
  name: string;
  monogram: string;
  by: string;
  tags: string[];
  description: string;
  installed: boolean;
  enabled: boolean;
  connectable: boolean;
  reason?: PluginUnavailableReason;
  dev?: boolean;
  connectors: IntegrationConnector[];
}

function fallbackCatalog(): PluginManifest[] {
  return listEnabledPluginManifests(undefined, undefined, { production: import.meta.env.MODE === "production" });
}

function manifestFromCatalog(plugin: CatalogPlugin | PluginManifest): PluginManifest {
  return {
    slug: plugin.slug as DemoPluginId,
    name: plugin.name,
    publisher: plugin.publisher,
    description: plugin.description,
    icon: plugin.icon,
    version: plugin.version,
    tags: plugin.tags,
    dev: "dev" in plugin ? Boolean(plugin.dev) : plugin.slug === "dev-test-calendar",
    connectors: plugin.connectors.map((connector): PluginConnectorManifest => {
      const manifestConnector = connector as PluginConnectorManifest;
      return {
        id: manifestConnector.id,
        kind: manifestConnector.kind,
        scopes: manifestConnector.scopes,
        capabilities: manifestConnector.capabilities ?? [],
      };
    }),
  };
}

function isGoogleConnection(connection: PluginConnection): boolean {
  return connection.pluginSlug === "google-calendar"
    || connection.connectorId === "google-calendar"
    || ((connection.kind === "oauth" || connection.kind === "readable_calendar") && connection.provider === "google");
}

function accountName(connection: { name?: string | null; accountEmail?: string | null }, fallback: string): string {
  return connection.name?.trim() || connection.accountEmail || fallback;
}

function accountDetail(opts: { availability: boolean; email?: string | null; lastError?: string | null }): string {
  const flag = opts.availability ? "availability on" : "availability off";
  if (opts.lastError) return `${flag} · last error: ${opts.lastError}`;
  if (opts.email) return `${opts.email} · ${flag}`;
  return `${flag} · free/busy read when suggesting times`;
}

/**
 * Integrations hook.
 *
 * The catalog is filtered by the API allowlist. A plugin is connectable only
 * when its OAuth flow is implemented and configured (Google Calendar, when
 * GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET are set).
 * Calendly and Cal.com stay visible but not connectable until those flows ship.
 */
export function useIntegrations() {
  const availability = useAvailability();
  const demoVersion = useSyncExternalStore(subscribeDemo, getDemoSnapshot, () => 0);

  const [connections, setConnections] = useState<PluginConnection[] | null>(null);
  const [apiPlugins, setApiPlugins] = useState<UserPlugin[] | null>(null);
  const [catalog, setCatalog] = useState<Array<CatalogPlugin | PluginManifest> | null>(null);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, AvailabilityTestResult>>({});
  const [customMcpServersEnabled, setCustomMcpServersEnabled] = useState(false);

  const applyLoaded = useCallback((list: PluginConnection[], status: { configured: boolean }, installed: UserPlugin[], plugins: Array<CatalogPlugin | PluginManifest>, customEnabled = false) => {
    setConnections(list);
    setGoogleConfigured(status.configured);
    setApiPlugins(installed);
    setCatalog(plugins);
    setCustomMcpServersEnabled(customEnabled);
    setLoadError(null);
  }, []);

  const reload = useCallback(async () => {
    const [list, status, installed, plugins] = await Promise.all([
      availability.list(),
      availability.googleStatus(),
      availability.listPlugins().catch(() => [] as UserPlugin[]),
      availability.listCatalog().then((result) => result).catch(() => ({ plugins: fallbackCatalog(), customMcpServersEnabled: false })),
    ]);
    applyLoaded(list, status, installed, plugins.plugins ?? plugins, plugins.customMcpServersEnabled === true);
  }, [availability, applyLoaded]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      availability.list(),
      availability.googleStatus(),
      availability.listPlugins().catch(() => [] as UserPlugin[]),
      availability.listCatalog().then((result) => result).catch(() => ({ plugins: fallbackCatalog(), customMcpServersEnabled: false })),
    ])
      .then(([list, status, installed, plugins]) => {
        if (!cancelled) applyLoaded(list, status, installed, plugins.plugins ?? plugins, plugins.customMcpServersEnabled === true);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : "couldn't load integrations");
      });
    return () => { cancelled = true; };
  }, [availability, applyLoaded]);

  const googleConnections = useMemo(
    () => (connections ?? []).filter(isGoogleConnection),
    [connections],
  );

  const plugins = useMemo<IntegrationPlugin[]>(() => {
    void demoVersion;
    const sources = catalog ?? fallbackCatalog();
    return sources.map((entry) => {
      const manifest = manifestFromCatalog(entry);
      const pluginId = manifest.slug as IntegrationPluginId;
      const apiRow = apiPlugins?.find((item) => item.slug === pluginId);
      const fromCatalog = "connectable" in entry && typeof entry.connectable === "boolean";
      const connectable = fromCatalog
        ? Boolean(entry.connectable)
        : pluginId === "google-calendar" && Boolean(googleConfigured);
      const reason: PluginUnavailableReason | undefined = connectable
        ? undefined
        : ("reason" in entry && entry.reason === "oauth_unavailable" ? "oauth_unavailable" : "oauth_unavailable");
      const installed = isDemoInstalled(pluginId) || Boolean(apiRow) || (pluginId === "google-calendar" && googleConnections.length > 0);
      const enabled = apiRow ? apiRow.enabled : isDemoPluginEnabled(pluginId);
      return {
        id: pluginId,
        name: manifest.name,
        monogram: manifest.icon,
        by: manifest.publisher,
        tags: manifest.tags ?? [],
        description: manifest.description,
        installed,
        enabled,
        connectable,
        reason,
        dev: Boolean(manifest.dev) || pluginId === "dev-test-calendar",
        connectors: manifest.connectors.map((connector) => {
          const connectorId = connector.id as DemoConnectorId;
          const name = manifest.connectors.length === 1 ? manifest.name : connector.id;
          const idleDetail = connectable ? manifest.description : "Not available yet";
          const rows = connectorId === "google-calendar"
            ? googleConnections
            : (connections ?? []).filter((item) => item.pluginSlug === pluginId && item.connectorId === connectorId);
          const accounts = rows.map((connection) => ({
            id: connection.id,
            connectorId,
            pluginId,
            name: accountName(connection, name),
            email: connection.accountEmail,
            availability: connection.availability !== false,
            lastError: connection.lastError,
            detail: accountDetail({
              availability: connection.availability !== false,
              email: connection.accountEmail,
              lastError: connection.lastError,
            }),
          }));
          return {
            id: connectorId,
            pluginId,
            name,
            detail: idleDetail,
            connected: accounts.length > 0,
            accounts,
            connectable,
            reason,
            title: connectable ? undefined : "Not available yet",
          };
        }),
      };
    });
  }, [demoVersion, googleConfigured, googleConnections, connections, apiPlugins, catalog]);

  const connect = useCallback(async (connector: IntegrationConnector, opts?: { additional?: boolean; connectionId?: string }) => {
    if (!connector.connectable) {
      throw new Error("Not available yet");
    }
    const startKey = opts?.connectionId ?? `${connector.id}:new`;
    setStarting(startKey);
    try {
      if (connector.id === "google-calendar") {
        if (!googleConfigured) throw new Error("Not available yet");
        const { authorizeUrl } = await availability.startGoogle({
          additional: opts?.additional,
          connectionId: opts?.connectionId,
        });
        window.location.assign(authorizeUrl);
        return;
      }
      if (connector.id === "dev-test-calendar") {
        const { authorizeUrl } = await availability.startDevTest({
          additional: opts?.additional,
          connectionId: opts?.connectionId,
        });
        window.location.assign(authorizeUrl);
        return;
      }
      throw new Error("Not available yet");
    } finally {
      setStarting(null);
    }
  }, [availability, googleConfigured]);

  const disconnect = useCallback(async (account: IntegrationAccount) => {
    await availability.remove(account.id);
    setConnections((current) => current?.filter((item) => item.id !== account.id) ?? null);
    setResults((current) => {
      const next = { ...current };
      delete next[account.id];
      return next;
    });
  }, [availability]);

  const addPlugin = useCallback((plugin: IntegrationPlugin) => {
    if (!plugin.connectable) return;
    installDemoPlugin(plugin.id);
    void availability.addPlugin(plugin.id).then((row) => {
      setApiPlugins((current) => {
        const list = current ?? [];
        return list.some((item) => item.slug === row.slug) ? list.map((item) => item.slug === row.slug ? row : item) : [row, ...list];
      });
    }).catch(() => {
      // Demo store still recorded the add if the API is unavailable.
    });
  }, [availability]);

  const removePlugin = useCallback(async (plugin: IntegrationPlugin) => {
    for (const connector of plugin.connectors) {
      for (const account of connector.accounts) {
        await disconnect(account);
      }
    }
    uninstallDemoPlugin(plugin.id);
    try {
      await availability.removePlugin(plugin.id);
    } catch {
      // Local demo state is already cleared.
    }
    setApiPlugins((current) => current?.filter((item) => item.slug !== plugin.id) ?? null);
  }, [availability, disconnect]);

  const setEnabled = useCallback(async (plugin: IntegrationPlugin, enabled: boolean) => {
    setDemoPluginEnabled(plugin.id, enabled);
    try {
      const row = await availability.setPluginEnabled(plugin.id, enabled);
      setApiPlugins((current) => {
        const list = current ?? [];
        return list.some((item) => item.slug === row.slug) ? list.map((item) => item.slug === row.slug ? row : item) : [row, ...list];
      });
    } catch {
      // Demo store already recorded the toggle if the API is unavailable.
    }
  }, [availability]);

  const updateAccount = useCallback(async (account: IntegrationAccount, patch: { availability?: boolean; name?: string }) => {
    const row = await availability.updateConnection(account.id, patch);
    setConnections((current) => current?.map((item) => item.id === row.id ? row : item) ?? null);
  }, [availability]);

  const testAccount = useCallback(async (account: IntegrationAccount) => {
    setTestingId(account.id);
    try {
      const result = await availability.test(account.id);
      setResults((current) => ({ ...current, [account.id]: result }));
      setConnections((current) => current?.map((item) => item.id === account.id ? result.connection : item) ?? null);
      return result;
    } finally {
      setTestingId(null);
    }
  }, [availability]);

  return {
    plugins,
    loading: connections === null || googleConfigured === null,
    loadError,
    reload,
    googleConfigured,
    googleConnection: googleConnections[0] ?? null,
    googleConnectDisabled: !googleConfigured,
    starting,
    testingId,
    results,
    connect,
    disconnect,
    addPlugin,
    customMcpServersEnabled,
    removePlugin,
    setEnabled,
    updateAccount,
    testAccount,
    testGoogle: async () => {
      const first = googleConnections[0];
      if (!first) return undefined;
      return testAccount({
        id: first.id,
        connectorId: "google-calendar",
        pluginId: "google-calendar",
        name: first.name,
        detail: "",
        availability: first.availability !== false,
      });
    },
  };
}

export function connectionCountLabel(plugins: IntegrationPlugin[]): { plugins: number; connections: number } {
  const installed = plugins.filter((plugin) => plugin.installed);
  const connections = plugins.reduce((sum, plugin) => sum + plugin.connectors.reduce((inner, connector) => inner + connector.accounts.length, 0), 0);
  return { plugins: installed.length, connections };
}

export function pluginDetailLine(plugin: IntegrationPlugin): string {
  if (!plugin.connectable && plugin.connectors.every((connector) => connector.accounts.length === 0)) {
    return "Not available yet";
  }
  const accounts = plugin.connectors.flatMap((connector) => connector.accounts);
  if (accounts.length === 0) {
    return plugin.connectors.map((connector) => connector.name).join(" · ");
  }
  return accounts.map((account) => `${account.name}: ${account.detail}`).join("  ·  ");
}

export function pluginMatchesQuery(plugin: IntegrationPlugin, query: string): boolean {
  return matchesPluginSearch([
    plugin.name,
    plugin.by,
    plugin.description,
    ...plugin.tags,
    ...plugin.connectors.flatMap((connector) => [connector.name, connector.detail, ...connector.accounts.map((account) => `${account.name} ${account.email ?? ""}`)]),
  ], query);
}
