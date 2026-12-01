import { useEffect, useRef } from "react";
import { Link, useSearchParams } from "react-router";

import { useNotifications } from "@/contexts/NotificationContext";
import { useIntegrations } from "@/hooks/useIntegrations";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";

const NOTE = "everything Index can connect to for you. a plugin adds connectors like google calendar; connect one with your account. Index reads only what a feature needs, when it needs it, and never stores it.";

function scrollToIntegrations() {
  document.getElementById("integrations")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function enabledCountLabel(count: number): string {
  return count === 1 ? "1 plugin enabled" : `${count} plugins enabled`;
}

export default function IntegrationsSection() {
  const { success, error } = useNotifications();
  const [searchParams, setSearchParams] = useSearchParams();
  const integrations = useIntegrations();
  const highlight = searchParams.get("highlight");
  const clearedHighlight = useRef(false);
  const enabledCount = integrations.plugins.filter((plugin) => plugin.installed && plugin.enabled).length;
  const loaded = !integrations.loading && !(integrations.loadError && integrations.loading);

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

  return (
    <div id="integrations">
      <h2 className="st-h">integrations</h2>
      <div className="st-lead">
        <p className="st-note">{NOTE}</p>
        <div className="st-lead-aside">
          {loaded && enabledCount > 0 ? <span className="st-note">{enabledCountLabel(enabledCount)}</span> : null}
          <Link to="/settings/integrations" className="wb-btn">add plugins</Link>
        </div>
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
      ) : enabledCount === 0 ? (
        <p className="st-note">no plugins yet. add one to connect your calendar.</p>
      ) : null}

    </div>
  );
}
