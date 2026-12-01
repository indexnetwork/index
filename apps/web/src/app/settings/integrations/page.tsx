import { useMemo, useState } from "react";
import { Stage, Window } from "@/components/workbench/Workbench";
import PageHead from "@/components/intents-home/PageHead";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { useBack } from "@/hooks/useBack";
import { useCompact } from "@/hooks/useCompact";
import { connectionCountLabel, useIntegrations, type IntegrationPlugin } from "@/hooks/useIntegrations";
import { PluginRow } from "@/components/settings/PluginRows";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import "@/styles/plain.css";

type Filter = "all" | "installed" | "available";

function matchesQuery(plugin: IntegrationPlugin, query: string): boolean {
  if (!query) return true;
  const haystack = [
    plugin.name,
    plugin.by,
    ...plugin.connectors.map((connector) => `${connector.name} ${connector.detail}`),
  ].join(" ").toLowerCase();
  return haystack.includes(query);
}

function IntegrationsCatalog() {
  const { success, error } = useNotifications();
  const integrations = useIntegrations();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const normalized = query.trim().toLowerCase();

  const installed = useMemo(
    () => integrations.plugins.filter((plugin) => plugin.installed && matchesQuery(plugin, normalized)),
    [integrations.plugins, normalized],
  );
  const available = useMemo(
    () => integrations.plugins.filter((plugin) => !plugin.installed && matchesQuery(plugin, normalized)),
    [integrations.plugins, normalized],
  );
  const counts = connectionCountLabel(integrations.plugins);
  const pluginWord = counts.plugins === 1 ? "plugin" : "plugins";
  const connectionWord = counts.connections === 1 ? "connection" : "connections";
  const summary = `${counts.plugins} ${pluginWord} installed · ${counts.connections} ${connectionWord}`;

  async function onConnect(connector: Parameters<typeof integrations.connect>[0]) {
    try {
      await integrations.connect(connector);
    } catch (err) {
      error("Couldn't start the connection", err instanceof Error ? err.message : undefined);
    }
  }

  async function onDisconnect(connector: Parameters<typeof integrations.disconnect>[0]) {
    try {
      await integrations.disconnect(connector);
      success(connector.id === "google-calendar" ? "google calendar disconnected" : "connection removed");
    } catch (err) {
      error("Couldn't disconnect", err instanceof Error ? err.message : undefined);
    }
  }

  function onAdd(plugin: Parameters<typeof integrations.addPlugin>[0]) {
    integrations.addPlugin(plugin);
    success(`${plugin.name} plugin added`);
  }

  async function onRemove(plugin: Parameters<typeof integrations.removePlugin>[0]) {
    try {
      await integrations.removePlugin(plugin);
      success(`${plugin.name} plugin removed`);
    } catch (err) {
      error("Couldn't remove the plugin", err instanceof Error ? err.message : undefined);
    }
  }

  async function onTest() {
    try {
      const result = await integrations.testGoogle();
      if (result) {
        success("tested google calendar", result.call ? `Called ${result.call.tool}` : `Listed ${result.tools.length} tools`);
      }
    } catch (err) {
      error("Test failed", err instanceof Error ? err.message : undefined);
      try { await integrations.reload(); } catch { /* keep current list */ }
    }
  }

  function list(plugins: IntegrationPlugin[], empty: string) {
    if (integrations.loading) return <Placeholder.Rows count={3} avatar={false} label="loading integrations" />;
    if (integrations.loadError && integrations.loading) {
      return (
        <EmptyState
          tone="error"
          align="start"
          style={{ padding: 0 }}
          message="couldn't load integrations."
          action={{ label: "try again", onClick: () => void integrations.reload() }}
        />
      );
    }
    if (plugins.length === 0) return <p className="st-note">{empty}</p>;
    return (
      <ul className="st-list">
        {plugins.map((plugin) => (
          <PluginRow
            key={plugin.id}
            plugin={plugin}
            catalog
            onConnect={(connector) => void onConnect(connector)}
            onDisconnect={(connector) => void onDisconnect(connector)}
            onAdd={(item) => onAdd(item)}
            onRemove={(item) => void onRemove(item)}
            onTest={plugin.id === "google" ? () => void onTest() : undefined}
            connectingId={integrations.starting ? "google-calendar" : null}
            testing={Boolean(integrations.testingId)}
            connectDisabledFor={(connector) => Boolean(connector.id === "google-calendar" && integrations.googleConnectDisabled)}
          />
        ))}
      </ul>
    );
  }

  return (
    <>
      <p className="st-note ig-summary">{summary}</p>
      <div className="ig-toolbar">
        <label className="st-well ig-search">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="search plugins and connectors"
            aria-label="search plugins and connectors"
            autoComplete="off"
          />
        </label>
        <div className="ig-filters" role="tablist" aria-label="filter plugins">
          {(["all", "installed", "available"] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={filter === item}
              className={filter === item ? "on" : undefined}
              onClick={() => setFilter(item)}
            >
              {item}
            </button>
          ))}
        </div>
      </div>

      <h2 className="st-h">plugins</h2>
      {(filter === "all" || filter === "installed") && (
        <div>
          <h3 className="ig-sub">installed</h3>
          {list(installed, normalized ? "no installed plugins match that search." : "no plugins installed yet.")}
        </div>
      )}
      {(filter === "all" || filter === "available") && (
        <div>
          <h3 className="ig-sub">available</h3>
          {list(available, normalized ? "no available plugins match that search." : "no other plugins available.")}
        </div>
      )}
    </>
  );
}

export default function IntegrationsPage() {
  const compact = useCompact();
  const plain = useInAppFrame();
  const back = useBack("/settings/access");

  const catalog = <IntegrationsCatalog />;

  if (plain) {
    return (
      <div className="ih-view pl">
        <div className="pl-col">
          <PageHead title="integrations" back={{ label: "settings", onClick: back }} />
          <div className="pl-page pl-settings">
            <div className="st-body">{catalog}</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <Stage width={860} height="min(660px, calc(100vh - 112px))">
      <Window title="integrations" onClose={back} style={{ height: "100%" }}>
        <div
          className="mac-scroll"
          style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: compact ? "14px 16px 22px" : "18px 24px 22px" }}
        >
          {!compact && <PageHead title="integrations" back={{ label: "settings", onClick: back }} />}
          <div className="st-body">{catalog}</div>
        </div>
      </Window>
    </Stage>
  );
}

export const Component = IntegrationsPage;
