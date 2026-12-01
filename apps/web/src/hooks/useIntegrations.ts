import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAvailability } from "@/contexts/APIContext";
import { isCustomPluginSlug, isPluginSlug, listEnabledPluginManifests, matchesPluginSearch, type PluginConnectorManifest, type PluginManifest } from "@indexnetwork/protocol";
import { getDemoSnapshot, installDemoPlugin, isDemoInstalled, isDemoPluginEnabled, setDemoPluginEnabled, subscribeDemo, uninstallDemoPlugin, type DemoConnectorId, type DemoPluginId } from "@/lib/integrations-demo";
import type { PluginConnection, AvailabilityTestResult, CatalogPlugin, UserPlugin } from "@/services/availability";

export type IntegrationPluginId = string;
export type PluginUnavailableReason = "oauth_unavailable";
export type IntegrationAuthType = "mcp_oauth" | "api_key" | "none" | "oauth";
export type IntegrationAccountStatus = "pending" | "connected" | "error" | "expired";

export interface IntegrationAccount {
  id: string;
  connectorId: string;
  pluginId: IntegrationPluginId;
  name: string;
  detail: string;
  email?: string | null;
  availability: boolean;
  enabledCapabilities: string[];
  disabledTools?: string[];
  lastError?: string | null;
  status: IntegrationAccountStatus;
  authType?: IntegrationAuthType;
}

export interface IntegrationConnector {
  id: string;
  pluginId: IntegrationPluginId;
  name: string;
  /** Short muted status line under the connector name when no account is linked. */
  detail: string;
  connected: boolean;
  accounts: IntegrationAccount[];
  capabilities?: string[];
  connectable: boolean;
  reason?: PluginUnavailableReason;
  /** Tooltip, e.g. env-var hint. */
  title?: string;
  /** Stored MCP server URL for custom connectors. */
  endpointUrl?: string;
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
  source?: "catalog" | "custom";
  toolCount?: number;
  connectors: IntegrationConnector[];
}


function accountStatus(connection: { status?: string; lastError?: string | null }): IntegrationAccountStatus {
  if (connection.status === "expired") return "expired";
  if (connection.status === "error") return "error";
  if (connection.status === "pending") return "pending";
  const error = (connection.lastError ?? "").toLowerCase();
  if (error.includes("expired")) return "expired";
  if (error) return "error";
  return "connected";
}

const CAPABILITY_LABELS: Record<string, string> = {
  availability: "availability",
  booking_links: "booking links",
  booking_link: "booking links",
};

export function capabilityLabel(id: string): string {
  return CAPABILITY_LABELS[id] ?? id.replace(/_/g, " ");
}

export function capabilitiesText(ids: string[]): string {
  return ids.map(capabilityLabel).join(" · ");
}

export function toolsOnLabel(toolCount: number, disabledTools?: string[] | null): string {
  const disabled = Array.isArray(disabledTools) ? new Set(disabledTools.filter(Boolean)).size : 0;
  const word = toolCount === 1 ? "tool" : "tools";
  if (toolCount <= 0) return `0 ${word}`;
  if (disabled <= 0) return `${toolCount} ${word}`;
  const enabled = Math.max(0, toolCount - disabled);
  return `${enabled} of ${toolCount} ${word} on`;
}

/** Catalog connectors take their capabilities from the manifest. Custom servers have none. */
export function capabilitiesForConnector(opts: { custom?: boolean; declared?: string[] }): string[] {
  if (opts.custom) return [];
  return (opts.declared ?? []).filter((item) => typeof item === "string" && item.trim().length > 0);
}

function accountFromConnection(connection: PluginConnection, opts: { connectorId: string; pluginId: string; fallbackName: string; authType?: IntegrationAuthType; declaredCapabilities?: string[]; custom?: boolean }): IntegrationAccount {
  const enabledCapabilities = capabilitiesForConnector({
    custom: opts.custom ?? isCustomPluginSlug(opts.pluginId),
    declared: opts.declaredCapabilities,
  });
  const availability = enabledCapabilities.includes("availability");
  return {
    id: connection.id,
    connectorId: opts.connectorId,
    pluginId: opts.pluginId,
    name: accountName(connection, opts.fallbackName),
    email: connection.accountEmail,
    availability,
    enabledCapabilities,
    disabledTools: opts.custom ? (Array.isArray(connection.disabledTools) ? connection.disabledTools : []) : undefined,
    lastError: connection.lastError,
    status: accountStatus(connection),
    authType: opts.authType,
    detail: accountDetail({
      capabilities: enabledCapabilities,
      email: connection.accountEmail,
      lastError: connection.lastError,
    }),
  };
}

function monogramFromName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  return (name.trim().slice(0, 2) || "cm").toUpperCase();
}

function publisherOfCustom(row: UserPlugin): string {
  const url = typeof row.customManifest?.endpointUrl === "string" ? row.customManifest.endpointUrl : "";
  try {
    if (url) return new URL(url).host;
  } catch {
    /* ignore invalid */
  }
  return "you";
}

function customPluginFromRow(row: UserPlugin, connections: PluginConnection[]): IntegrationPlugin {
  const manifest = (row.customManifest ?? {}) as {
    name?: string;
    description?: string;
    authType?: IntegrationAuthType;
    endpointUrl?: string;
    capabilities?: string[];
    tools?: unknown[];
  };
  const name = manifest.name?.trim() || "custom mcp server";
  const pluginId = row.slug;
  const rows = connections.filter((item) => item.pluginSlug === pluginId);
  const connectorId = rows[0]?.connectorId || "custom-mcp";
  const authType = manifest.authType;
  const accounts = rows.map((connection) => accountFromConnection(connection, { connectorId, pluginId, fallbackName: name, authType, custom: true, declaredCapabilities: [] }));
  const capabilities: string[] = [];
  return {
    id: pluginId,
    name,
    monogram: monogramFromName(name),
    by: publisherOfCustom(row),
    tags: [],
    description: manifest.description?.trim() || "custom mcp server",
    installed: true,
    enabled: row.enabled,
    connectable: true,
    dev: true,
    source: "custom",
    toolCount: Array.isArray(manifest.tools) ? manifest.tools.length : 0,
    connectors: [{
      id: connectorId,
      pluginId,
      name,
      detail: "custom mcp server",
      connected: accounts.length > 0,
      accounts,
      capabilities,
      connectable: true,
      endpointUrl: manifest.endpointUrl?.trim() || rows[0]?.endpointUrl || undefined,
    }],
  };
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

function accountDetail(opts: { capabilities: string[]; email?: string | null; lastError?: string | null }): string {
  const caps = capabilitiesText(opts.capabilities);
  const parts = [opts.email || undefined, caps || undefined, opts.lastError ? `last error: ${opts.lastError}` : undefined].filter(Boolean);
  return parts.join(" · ") || "connected";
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
    const mapped: IntegrationPlugin[] = sources.map((entry) => {
      const manifest = manifestFromCatalog(entry);
      const pluginId = manifest.slug;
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
        source: "catalog" as const,
        connectors: manifest.connectors.map((connector) => {
          const connectorId = connector.id as DemoConnectorId;
          const name = manifest.connectors.length === 1 ? manifest.name : connector.id;
          const idleDetail = connectable ? manifest.description : "Not available yet";
          const rows = connectorId === "google-calendar"
            ? googleConnections
            : (connections ?? []).filter((item) => item.pluginSlug === pluginId && item.connectorId === connectorId);
          const accounts = rows.map((connection) => accountFromConnection(connection, { connectorId, pluginId, fallbackName: name, declaredCapabilities: connector.capabilities ?? [], custom: false }));
          return {
            id: connectorId,
            pluginId,
            name,
            detail: idleDetail,
            connected: accounts.length > 0,
            accounts,
            capabilities: connector.capabilities ?? [],
            connectable,
            reason,
            title: connectable ? undefined : "Not available yet",
          };
        }),
      };
    });
    const seen = new Set(mapped.map((plugin) => plugin.id));
    for (const row of apiPlugins ?? []) {
      if (!(row.source === "custom" || isCustomPluginSlug(row.slug)) || seen.has(row.slug)) continue;
      mapped.push(customPluginFromRow(row, connections ?? []));
      seen.add(row.slug);
    }
    return mapped;
  }, [demoVersion, googleConfigured, googleConnections, connections, apiPlugins, catalog]);

  const connect = useCallback(async (connector: IntegrationConnector, opts?: { additional?: boolean; connectionId?: string }) => {
    const startKey = opts?.connectionId ?? `${connector.id}:new`;
    setStarting(startKey);
    try {
      const authorizeUrl = await authorizeConnector(availability, connector, {
        additional: opts?.additional,
        connectionId: opts?.connectionId,
        googleConfigured: Boolean(googleConfigured),
      });
      window.location.assign(authorizeUrl);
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
    if (isPluginSlug(plugin.id)) installDemoPlugin(plugin.id);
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
    if (isPluginSlug(plugin.id)) uninstallDemoPlugin(plugin.id);
    try {
      await availability.removePlugin(plugin.id);
    } catch {
      // Local demo state is already cleared.
    }
    setApiPlugins((current) => current?.filter((item) => item.slug !== plugin.id) ?? null);
  }, [availability, disconnect]);

  const setEnabled = useCallback(async (plugin: IntegrationPlugin, enabled: boolean) => {
    if (isPluginSlug(plugin.id)) setDemoPluginEnabled(plugin.id, enabled);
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
      return testAccount(accountFromConnection(first, {
        connectorId: "google-calendar",
        pluginId: "google-calendar",
        fallbackName: first.name,
        declaredCapabilities: ["availability"],
        custom: false,
      }));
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

export function pluginSummaryLine(plugin: IntegrationPlugin): string {
  if (!plugin.connectable && plugin.connectors.every((connector) => connector.accounts.length === 0)) {
    return "not available yet";
  }
  const accounts = plugin.connectors.flatMap((connector) => connector.accounts);
  if (accounts.length === 0) {
    return "no account connected";
  }
  if (plugin.source === "custom") {
    const account = accounts[0];
    return `connected · ${toolsOnLabel(plugin.toolCount ?? 0, account?.disabledTools)}`;
  }
  return plugin.connectors.flatMap((connector) => {
    const caps = capabilitiesText(capabilitiesForConnector({ custom: plugin.source === "custom", declared: connector.capabilities }));
    return connector.accounts.map((account) => {
      const who = account.email || account.name || "connected";
      return caps ? `${who} · ${caps}` : who;
    });
  }).join(" · ");
}

export function findConnectorForAccount(plugins: IntegrationPlugin[], account: Pick<IntegrationAccount, "connectorId" | "pluginId">): IntegrationConnector | undefined {
  return plugins.flatMap((plugin) => plugin.connectors).find((item) => item.id === account.connectorId && item.pluginId === account.pluginId);
}

export function isCustomMcpConnector(connector: Pick<IntegrationConnector, "id" | "pluginId">): boolean {
  return connector.id === "custom-mcp" || isCustomPluginSlug(connector.pluginId);
}

type ConnectorAuthStart = {
  startGoogle: (opts?: { additional?: boolean; connectionId?: string }) => Promise<{ authorizeUrl: string }>;
  startDevTest: (opts?: { additional?: boolean; connectionId?: string }) => Promise<{ authorizeUrl: string }>;
  startCustomMcp: (input: string | { url?: string; connectionId?: string }) => Promise<{ authorizeUrl: string }>;
};

export async function authorizeConnector(
  availability: ConnectorAuthStart,
  connector: IntegrationConnector,
  opts: { additional?: boolean; connectionId?: string; googleConfigured?: boolean } = {},
): Promise<string> {
  if (!connector.connectable) throw new Error("Not available yet");
  if (connector.id === "google-calendar") {
    if (!opts.googleConfigured) throw new Error("Not available yet");
    const { authorizeUrl } = await availability.startGoogle({
      additional: opts.additional,
      connectionId: opts.connectionId,
    });
    return authorizeUrl;
  }
  if (connector.id === "dev-test-calendar") {
    const { authorizeUrl } = await availability.startDevTest({
      additional: opts.additional,
      connectionId: opts.connectionId,
    });
    return authorizeUrl;
  }
  if (isCustomMcpConnector(connector)) {
    const { authorizeUrl } = await availability.startCustomMcp({
      url: connector.endpointUrl,
      connectionId: opts.connectionId,
    });
    return authorizeUrl;
  }
  throw new Error("Not available yet");
}

export function accountNeedsReauth(account: IntegrationAccount): boolean {
  return account.status === "error" || account.status === "expired";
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
