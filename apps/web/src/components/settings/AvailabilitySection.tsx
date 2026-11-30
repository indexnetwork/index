import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";

import { useAvailability } from "@/contexts/APIContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { ConfirmButton, SettingsItem } from "@/components/settings/SettingsList";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import type { AvailabilityConnection, AvailabilityProvider, AvailabilityTestResult } from "@/services/availability";

const PRIVACY_NOTE = "Index reads free/busy only when suggesting times and never stores it.";
const CONSENT_LABEL = "I allow Index to read free/busy when suggesting times.";
const MOCK_URL = "http://127.0.0.1:3920/mcp";
const providers: AvailabilityProvider[] = ["google", "mcp", "ics", "caldav", "calendly", "cal.com", "other"];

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

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [name, setName] = useState("Local mock calendar");
  const [provider, setProvider] = useState<AvailabilityProvider>("mcp");
  const [endpointUrl, setEndpointUrl] = useState(MOCK_URL);
  const [authHeader, setAuthHeader] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [consent, setConsent] = useState(false);
  const [saving, setSaving] = useState(false);

  const googleConnection = connections?.find((connection) => connection.kind === "oauth" && connection.provider === "google") ?? null;
  const mcpConnections = (connections ?? []).filter((connection) => !(connection.kind === "oauth" && connection.provider === "google"));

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

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    if (!consent) {
      error("Consent is required", "Check the box to delegate read free/busy access.");
      return;
    }
    setSaving(true);
    try {
      const created = await availability.create({
        name: name.trim() || undefined,
        kind: "readable_calendar",
        provider,
        endpointUrl: endpointUrl.trim(),
        authHeader: authHeader.trim() || undefined,
        authToken: authToken.trim() || undefined,
        consentScope: "read_freebusy",
        consent: true,
      });
      setConnections((current) => current ? [created, ...current] : [created]);
      setAuthToken("");
      setConsent(false);
      success("Calendar MCP connected", "Use Test to list tools and read free/busy.");
    } catch (err) {
      error("Couldn't add the connection", err instanceof Error ? err.message : undefined);
    } finally {
      setSaving(false);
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
      success(connection.kind === "oauth" ? "Google Calendar disconnected" : "Connection removed");
    } catch (err) {
      error("Couldn't remove the connection", err instanceof Error ? err.message : undefined);
    }
  }

  let googleRow: { detail: string; tag?: string; action?: ReactNode; title?: string } | null = null;
  if (connections && googleConfigured === false) {
    googleRow = {
      detail: "not configured on this server",
      title: "Add GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET, then restart the API.",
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

      <button
        type="button"
        className="st-advanced-toggle"
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen((open) => !open)}
      >
        <span aria-hidden>{advancedOpen ? "▲" : "▼"}</span>
        advanced
      </button>
      {advancedOpen && (
        <div style={{ marginTop: 12 }}>
          {googleConfigured === false && (
            <p className="st-note">
              to enable google calendar, add <code>GOOGLE_CALENDAR_CLIENT_ID</code> and <code>GOOGLE_CALENDAR_CLIENT_SECRET</code>, then restart the api.
            </p>
          )}
          <p className="st-note">
            custom calendar MCP. for a local demo with no Google credentials, run <code>scripts/dev-calendar-mcp.sh</code> and keep the default URL.
          </p>
          <form autoComplete="off" onSubmit={onCreate} className="st-stack" style={{ marginTop: 12 }}>
            <label className="st-label">
              name
              <span className="st-well">
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Local mock calendar" autoComplete="off" />
              </span>
            </label>
            <label className="st-label">
              provider
              <span className="st-well">
                <select value={provider} onChange={(e) => setProvider(e.target.value as AvailabilityProvider)} autoComplete="off">
                  {providers.map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </span>
            </label>
            <label className="st-label">
              MCP server URL
              <span className="st-well">
                <input value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} placeholder={MOCK_URL} required autoComplete="off" />
              </span>
            </label>
            <div className="st-grid">
              <label className="st-label">
                auth header (optional)
                <span className="st-well">
                  <input value={authHeader} onChange={(e) => setAuthHeader(e.target.value)} placeholder="Authorization or x-api-key" autoComplete="off" name="mcp-auth-header" data-1p-ignore="true" data-lpignore="true" />
                </span>
              </label>
              <label className="st-label">
                token (optional, stored, never shown again)
                <span className="st-well">
                  <input type="password" value={authToken} onChange={(e) => setAuthToken(e.target.value)} placeholder="Bearer token or key" autoComplete="off" name="mcp-auth-token" data-1p-ignore="true" data-lpignore="true" />
                </span>
              </label>
            </div>
            <label className="st-row" style={{ alignItems: "flex-start" }}>
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} style={{ marginTop: 3 }} />
              <span className="st-row-text"><span>{CONSENT_LABEL}</span></span>
            </label>
            <button type="submit" className="wb-btn" disabled={saving || !consent} aria-busy={saving} style={{ justifySelf: "start" }}>
              {saving ? "saving…" : "connect MCP"}
            </button>
          </form>

          {mcpConnections.length > 0 && (
            <ul className="st-list" style={{ marginTop: 16 }}>
              {mcpConnections.map((connection) => (
                <SettingsItem
                  key={connection.id}
                  name={connection.name}
                  tag={connection.status}
                  detail={`${connection.provider} · ${connection.endpointUrl}${connection.lastError ? ` · last error: ${connection.lastError}` : ""}`}
                  action={(
                    <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button type="button" className="wb-btn small" disabled={testingId === connection.id} onClick={() => void onTest(connection)}>
                        {testingId === connection.id ? "testing…" : "test"}
                      </button>
                      <ConfirmButton label="remove" onConfirm={() => void onDelete(connection)} />
                    </span>
                  )}
                />
              ))}
            </ul>
          )}
          {mcpConnections.map((connection) => results[connection.id]?.call ? (
            <p key={`result-${connection.id}`} className="st-note">{results[connection.id].call?.tool}: {results[connection.id].call?.text}</p>
          ) : null)}
        </div>
      )}
    </div>
  );
}
