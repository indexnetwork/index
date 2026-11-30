import { useEffect, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";

import { useAvailability } from "@/contexts/APIContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { ConfirmButton, SettingsItem } from "@/components/settings/SettingsList";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import type { AvailabilityConnection, AvailabilityTestResult } from "@/services/availability";

const PRIVACY_NOTE = "Index reads free/busy only when suggesting times and never stores it.";
const CONSENT_LABEL = "I allow Index to read free/busy when suggesting times.";
const NOT_CONFIGURED_HINT = "Add GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET, then restart the API.";

function scrollToAvailability() {
  document.getElementById("availability")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export default function AvailabilitySection() {
  const availability = useAvailability();
  const { success, error } = useNotifications();
  const [searchParams, setSearchParams] = useSearchParams();

  const [connections, setConnections] = useState<AvailabilityConnection[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);
  const [googleConsent, setGoogleConsent] = useState(false);
  const [googleStarting, setGoogleStarting] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, AvailabilityTestResult>>({});

  const googleConnection = connections?.find((connection) => connection.kind === "oauth" && connection.provider === "google") ?? null;

  async function reload() {
    const [list, status] = await Promise.all([availability.list(), availability.googleStatus()]);
    setConnections(list);
    setGoogleConfigured(status.configured);
    setLoadError(null);
  }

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
        if (!cancelled) setLoadError(err instanceof Error ? err.message : "couldn't load connections");
      });
    return () => { cancelled = true; };
  }, [availability]);

  useEffect(() => {
    const flag = searchParams.get("google");
    if (!flag) return;
    if (flag === "connected") success("Google Calendar connected", "Times are read on demand and are not stored.");
    if (flag === "error") error("Google Calendar could not be connected", "Try again, or check that the OAuth client is configured.");
    const next = new URLSearchParams(searchParams);
    next.delete("google");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, success, error]);

  useEffect(() => {
    if (window.location.hash !== "#availability") return;
    scrollToAvailability();
  }, [connections, googleConfigured, loadError, searchParams]);

  async function onConnectGoogle() {
    if (!googleConsent) {
      error("Consent is required", "Check the box to delegate read free/busy access.");
      return;
    }
    setGoogleStarting(true);
    try {
      const { authorizeUrl } = await availability.startGoogle();
      window.location.assign(authorizeUrl);
    } catch (err) {
      error("Couldn't start Google Calendar authorization", err instanceof Error ? err.message : undefined);
      setGoogleStarting(false);
    }
  }

  async function onTest(connection: AvailabilityConnection) {
    setTestingId(connection.id);
    try {
      const result = await availability.test(connection.id);
      setResults((current) => ({ ...current, [connection.id]: result }));
      setConnections((current) => current?.map((item) => item.id === connection.id ? result.connection : item) ?? null);
      success(`Tested ${connection.name}`, result.call ? `Called ${result.call.tool}` : `Listed ${result.tools.length} tools`);
    } catch (err) {
      error("Test failed", err instanceof Error ? err.message : undefined);
      try { await reload(); } catch { /* keep current list */ }
    } finally {
      setTestingId(null);
    }
  }

  async function onDelete(connection: AvailabilityConnection) {
    try {
      await availability.remove(connection.id);
      setConnections((current) => current?.filter((item) => item.id !== connection.id) ?? null);
      setResults((current) => {
        const next = { ...current };
        delete next[connection.id];
        return next;
      });
      success("Google Calendar disconnected");
    } catch (err) {
      error("Couldn't remove the connection", err instanceof Error ? err.message : undefined);
    }
  }

  let googleRow: { detail: string; tag?: string; action?: ReactNode; title?: string } | null = null;
  if (connections && googleConfigured === false) {
    googleRow = {
      detail: "not configured on this server",
      title: NOT_CONFIGURED_HINT,
      action: (
        <button type="button" className="wb-btn" disabled>
          connect
        </button>
      ),
    };
  } else if (connections && googleConfigured && googleConnection) {
    googleRow = {
      tag: googleConnection.status,
      detail: googleConnection.lastError
        ? `free/busy on demand · last error: ${googleConnection.lastError}`
        : "connected · free/busy on demand, not stored",
      action: (
        <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="wb-btn" disabled={testingId === googleConnection.id} onClick={() => void onTest(googleConnection)}>
            {testingId === googleConnection.id ? "testing…" : "test"}
          </button>
          <ConfirmButton label="disconnect" onConfirm={() => void onDelete(googleConnection)} />
        </span>
      ),
    };
  } else if (connections && googleConfigured) {
    googleRow = {
      detail: "read free/busy on demand, never stored",
      action: (
        <button
          type="button"
          className="wb-btn"
          disabled={googleStarting || !googleConsent}
          aria-busy={googleStarting}
          onClick={() => void onConnectGoogle()}
        >
          {googleStarting ? "redirecting…" : "connect"}
        </button>
      ),
    };
  }

  return (
    <div id="availability">
      <h2 className="st-h">availability</h2>
      <p className="st-note">{PRIVACY_NOTE}</p>

      {loadError && connections === null ? (
        <EmptyState
          tone="error"
          align="start"
          style={{ padding: 0 }}
          message="couldn't load availability."
          action={{ label: "try again", onClick: () => void reload() }}
        />
      ) : connections === null || googleConfigured === null ? (
        <Placeholder.Rows count={2} avatar={false} label="loading availability" />
      ) : (
        <>
          <ul className="st-list">
            {googleRow && (
              <SettingsItem
                name="google calendar"
                tag={googleRow.tag}
                detail={googleRow.detail}
                action={googleRow.action}
                title={googleRow.title}
              />
            )}
          </ul>
          {googleConfigured && !googleConnection && (
            <label className="st-row" style={{ alignItems: "flex-start", padding: "8px 0" }}>
              <input type="checkbox" checked={googleConsent} onChange={(e) => setGoogleConsent(e.target.checked)} style={{ marginTop: 3 }} />
              <span className="st-row-text"><span>{CONSENT_LABEL}</span></span>
            </label>
          )}
          {googleConnection && results[googleConnection.id]?.call && (
            <p className="st-note">{results[googleConnection.id].call?.text}</p>
          )}
        </>
      )}
    </div>
  );
}
