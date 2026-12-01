import { useEffect } from "react";
import { Link, useSearchParams } from "react-router";

import { useNotifications } from "@/contexts/NotificationContext";
import { useIntegrations } from "@/hooks/useIntegrations";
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

  useEffect(() => {
    const flag = searchParams.get("google");
    if (!flag) return;
    if (flag === "connected") success("google calendar connected", "Times are read on demand and are not stored.");
    if (flag === "error") error("google calendar could not be connected", "Try again, or check that the OAuth client is configured.");
    const next = new URLSearchParams(searchParams);
    next.delete("google");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, success, error]);

  useEffect(() => {
    if (window.location.hash !== "#integrations") return;
    scrollToIntegrations();
  }, [integrations.loading, integrations.loadError, searchParams]);

  const preview = integrations.plugins.filter((plugin) => plugin.installed);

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
                defaultOpen={plugin.id === "google"}
                onConnect={(connector) => void onConnect(connector)}
                onDisconnect={(connector) => void onDisconnect(connector)}
                onRemove={(item) => void onRemove(item)}
                onTest={plugin.id === "google" ? () => void onTest() : undefined}
                connectingId={integrations.starting ? "google-calendar" : null}
                testing={Boolean(integrations.testingId)}
                connectDisabledFor={(connector) => Boolean(connector.id === "google-calendar" && integrations.googleConnectDisabled)}
              />
            ))}
          </ul>
        </>
      )}

      <p className="ig-more">
        <Link to="/settings/integrations" className="st-link">view all integrations ›</Link>
      </p>
    </div>
  );
}
