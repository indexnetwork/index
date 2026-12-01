import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { Stage, Window } from "@/components/workbench/Workbench";
import PageHead from "@/components/intents-home/PageHead";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { useBack } from "@/hooks/useBack";
import { useCompact } from "@/hooks/useCompact";
import { connectionCountLabel, findConnectorForAccount, pluginMatchesQuery, useIntegrations, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";
import { PluginRow } from "@/components/settings/PluginRows";
import DevTestSetupDialog from "@/components/settings/DevTestSetupDialog";
import CustomMcpDialog from "@/components/settings/CustomMcpDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import "@/styles/plain.css";

function IntegrationsCatalog() {
  const { success, error } = useNotifications();
  const integrations = useIntegrations();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [setupPlugin, setSetupPlugin] = useState<IntegrationPlugin | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [startingSetup, setStartingSetup] = useState(false);
  const normalized = query.trim().toLowerCase();

  const installed = useMemo(
    () => integrations.plugins.filter((plugin) => plugin.installed && pluginMatchesQuery(plugin, normalized)),
    [integrations.plugins, normalized],
  );
  const available = useMemo(
    () => integrations.plugins.filter((plugin) => !plugin.installed && pluginMatchesQuery(plugin, normalized)),
    [integrations.plugins, normalized],
  );
  const counts = connectionCountLabel(integrations.plugins);
  const pluginWord = counts.plugins === 1 ? "plugin" : "plugins";
  const connectionWord = counts.connections === 1 ? "connection" : "connections";
  const summary = `${counts.plugins} ${pluginWord} installed · ${counts.connections} ${connectionWord}`;

  async function onConnect(connector: IntegrationConnector, opts?: { additional?: boolean; connectionId?: string }) {
    try {
      await integrations.connect(connector, opts);
    } catch (err) {
      error("Couldn't start the connection", err instanceof Error ? err.message : undefined);
    }
  }

  async function onDisconnect(account: IntegrationAccount) {
    try {
      await integrations.disconnect(account);
      success(account.connectorId === "google-calendar" ? "google calendar disconnected" : "connection removed");
    } catch (err) {
      error("Couldn't disconnect", err instanceof Error ? err.message : undefined);
    }
  }

  async function onAdd(plugin: IntegrationPlugin) {
    if (plugin.id === "dev-test-calendar") {
      setSetupPlugin(plugin);
      return;
    }
    try {
      await integrations.addPlugin(plugin);
      success(`${plugin.name} plugin added`);
    } catch (err) {
      error("Couldn't add the plugin", err instanceof Error ? err.message : undefined);
    }
  }

  async function onConfirmDevTest() {
    const plugin = setupPlugin;
    if (!plugin) return;
    const connector = plugin.connectors[0];
    if (!connector) return;
    setStartingSetup(true);
    try {
      await integrations.connect(connector);
    } catch (err) {
      error("Couldn't start the connection", err instanceof Error ? err.message : undefined);
      setStartingSetup(false);
    }
  }

  async function onRemove(plugin: IntegrationPlugin) {
    try {
      await integrations.removePlugin(plugin);
      success(`${plugin.name} plugin removed`);
    } catch (err) {
      error("Couldn't remove the plugin", err instanceof Error ? err.message : undefined);
    }
  }

  async function onSetEnabled(plugin: IntegrationPlugin, enabled: boolean) {
    try {
      await integrations.setEnabled(plugin, enabled);
      success(enabled ? `${plugin.name} enabled` : `${plugin.name} disabled`);
    } catch (err) {
      error("Couldn't update the plugin", err instanceof Error ? err.message : undefined);
    }
  }

  async function onReauth(account: IntegrationAccount) {
    const connector = findConnectorForAccount(integrations.plugins, account);
    if (!connector) {
      error("Couldn't start re-authorization", "the connection was not found.");
      return;
    }
    try {
      await integrations.connect(connector, { connectionId: account.id });
    } catch (err) {
      error("Couldn't start re-authorization", err instanceof Error ? err.message : undefined);
    }
  }

  async function onTest(account: IntegrationAccount) {
    try {
      const result = await integrations.testAccount(account);
      if (result) {
        success(
          account.connectorId === "dev-test-calendar" ? "tested dev test calendar" : account.connectorId === "google-calendar" ? "tested google calendar" : "tested connection",
          result.call ? `Called ${result.call.tool}` : `Listed ${result.tools.length} tools`,
        );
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
            onConnect={(connector, opts) => void onConnect(connector, opts)}
            onDisconnect={(account) => void onDisconnect(account)}
            onAdd={(item) => onAdd(item)}
            onRemove={(item) => void onRemove(item)}
            onTest={(account) => void onTest(account)}
            onReauth={(account) => void onReauth(account)}
            onSetEnabled={(item, enabled) => void onSetEnabled(item, enabled)}
            connectingId={integrations.starting}
            testingId={integrations.testingId}
            connectDisabledFor={(connector) => !connector.connectable}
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
      </div>

      <h2 className="st-h">plugins</h2>
      <div>
        <h3 className="ig-sub">installed plugins</h3>
        {list(installed, normalized ? "no installed plugins match that search." : "no plugins installed yet.")}
      </div>
      <div>
        <h3 className="ig-sub">available plugins</h3>
        {list(available, normalized ? "no available plugins match that search." : "no other plugins available.")}
      </div>
      {integrations.customMcpServersEnabled && !normalized && (
        <div className="ig-custom-add">
          <button type="button" className="wb-btn" onClick={() => setCustomOpen(true)}>add a custom mcp server</button>
        </div>
      )}
      {setupPlugin && (
        <DevTestSetupDialog
          plugin={setupPlugin}
          busy={startingSetup || Boolean(integrations.starting)}
          onConnect={() => void onConfirmDevTest()}
          onCancel={() => setSetupPlugin(null)}
        />
      )}
      {customOpen && (
        <CustomMcpDialog
          onClose={() => setCustomOpen(false)}
          onComplete={(plugin) => {
            setCustomOpen(false);
            const connectionId = plugin.connections[0]?.id;
            if (connectionId) {
              navigate(`/integrations/callback?status=connected&connectionId=${encodeURIComponent(connectionId)}`);
              return;
            }
            void integrations.reload();
          }}
        />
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
