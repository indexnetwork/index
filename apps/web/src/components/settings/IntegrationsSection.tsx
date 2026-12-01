import { useEffect, useRef } from "react";
import { Link, useSearchParams } from "react-router";

import { useNotifications } from "@/contexts/NotificationContext";
import { useIntegrations, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";
import { PluginRow } from "@/components/settings/PluginRows";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";

const NOTE = "everything Index can connect to for you. a plugin adds connectors like google calendar; connect one with your account. Index reads only what a feature needs, when it needs it, and never stores it.";

function scrollToIntegrations() {
  document.getElementById("integrations")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export default function IntegrationsSection() {
  const { success, error } = useNotifications();
  const [searchParams, setSearchParams] = useSearchParams();
  const integrations = useIntegrations();
  const highlight = searchParams.get("highlight");
  const clearedHighlight = useRef(false);

  useEffect(() => {
    const flag = searchParams.get("google");
    if (!flag) return;
    if (flag === "connected" || flag === "success") success("google calendar connected", "Times are read on demand and are not stored.");
    if (flag === "error") error("google calendar could not be connected", "Try again, or check that the OAuth client is configured.");
    const next = new URLSearchParams(searchParams);
    next.delete("google");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, success, error]);

  useEffect(() => {
    if (window.location.hash !== "#integrations" && !highlight) return;
    scrollToIntegrations();
    const node = document.querySelector(".ig-plugin.is-highlight, .ig-connector.is-highlight");
    node?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [integrations.loading, integrations.loadError, searchParams, highlight]);

  useEffect(() => {
    if (!highlight || integrations.loading || clearedHighlight.current) return;
    const timer = window.setTimeout(() => {
      clearedHighlight.current = true;
      const next = new URLSearchParams(searchParams);
      next.delete("highlight");
      setSearchParams(next, { replace: true });
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [highlight, integrations.loading, searchParams, setSearchParams]);

  const preview = integrations.plugins.filter((plugin) => plugin.installed);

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

  async function onToggleAvailability(account: IntegrationAccount) {
    try {
      await integrations.updateAccount(account, { availability: !account.availability });
    } catch (err) {
      error("Couldn't update the connection", err instanceof Error ? err.message : undefined);
    }
  }

  async function onReauth(account: IntegrationAccount) {
    const connector = integrations.plugins.flatMap((plugin) => plugin.connectors).find((item) => item.id === account.connectorId && item.pluginId === account.pluginId);
    if (!connector) return;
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
        success(account.connectorId === "dev-test-calendar" ? "tested dev test calendar" : "tested google calendar", result.call ? `Called ${result.call.tool}` : `Listed ${result.tools.length} tools`);
      }
    } catch (err) {
      error("Test failed", err instanceof Error ? err.message : undefined);
      try { await integrations.reload(); } catch { /* keep current list */ }
    }
  }

  return (
    <div id="integrations">
      <h2 className="st-h">integrations</h2>
      <div className="st-lead">
        <p className="st-note">{NOTE}</p>
        <Link to="/settings/integrations" className="wb-btn">add plugins</Link>
      </div>

      {integrations.loadError && integrations.loading ? (
        <EmptyState
          tone="error"
          align="start"
          style={{ padding: 0 }}
          message="couldn't load integrations."
          action={{ label: "try again", onClick: () => void integrations.reload() }}
        />
      ) : integrations.loading ? (
        <Placeholder.Rows count={2} avatar={false} label="loading integrations" />
      ) : preview.length === 0 ? (
        <p className="st-note">no plugins yet. add one to connect your calendar.</p>
      ) : (
        <>
          <h3 className="ig-sub">plugins</h3>
          <ul className="st-list">
            {preview.map((plugin) => (
              <PluginRow
                key={plugin.id}
                plugin={plugin}
                defaultOpen={plugin.id === "google-calendar" || plugin.id === "dev-test-calendar" || plugin.id === highlight || plugin.connectors.some((connector) => connector.accounts.some((account) => account.id === highlight))}
                highlightId={highlight}
                onConnect={(connector, opts) => void onConnect(connector, opts)}
                onDisconnect={(account) => void onDisconnect(account)}
                onRemove={(item) => void onRemove(item)}
                onTest={(account) => void onTest(account)}
                onReauth={(account) => void onReauth(account)}
                onSetEnabled={(item, enabled) => void onSetEnabled(item, enabled)}
                onToggleAvailability={(account) => void onToggleAvailability(account)}
                connectingId={integrations.starting}
                testingId={integrations.testingId}
                connectDisabledFor={(connector) => Boolean(connector.id === "google-calendar" && integrations.googleConnectDisabled)}
              />
            ))}
          </ul>
        </>
      )}

    </div>
  );
}
