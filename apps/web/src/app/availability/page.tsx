import { useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";

import { Stage, Window } from "@/components/workbench/Workbench";
import { useAvailability } from "@/contexts/APIContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { useCompact } from "@/hooks/useCompact";
import { useBack } from "@/hooks/useBack";
import type { AvailabilityConnection, AvailabilityProvider, AvailabilityTestResult } from "@/services/availability";

const CONSENT_LABEL = "I delegate Index to read free/busy only, on demand. Index does not store my free/busy, events, or computed times. Only a time I choose to send in a chat is saved, as an ordinary message. Event titles, guests, and locations are not in scope.";
const MOCK_URL = "http://127.0.0.1:3920/mcp";

const providers: AvailabilityProvider[] = ["google", "mcp", "ics", "caldav", "calendly", "cal.com", "other"];

const ink: CSSProperties = { fontFamily: "var(--mac-sans)", fontSize: 12, lineHeight: 1.5, color: "var(--ink-2)" };
const mono: CSSProperties = { fontFamily: "var(--mac-mono)", fontSize: 12, color: "#000" };
const inputStyle: CSSProperties = {
  ...mono,
  width: "100%",
  boxSizing: "border-box",
  padding: "7px 10px",
  border: "1px solid #000",
  background: "#fff",
};

function LineButton({ children, onClick, disabled, type = "button" }: { children: ReactNode; onClick?: () => void; disabled?: boolean; type?: "button" | "submit" }) {
  return (
    <button type={type} onClick={onClick} disabled={disabled} style={{
      fontFamily: "var(--mac-mono)", fontSize: 12, padding: "5px 12px",
      border: "1px solid #000",
      background: disabled ? "#F2F0EC" : "#fff",
      color: disabled ? "var(--ink-2)" : "#000",
      boxShadow: disabled ? "none" : "1px 1px 0 rgba(0,0,0,0.2)",
      cursor: disabled ? "default" : "pointer",
    }}>{children}</button>
  );
}

function StatusMark({ status }: { status: AvailabilityConnection["status"] }) {
  const label = status === "connected" ? "connected" : status === "error" ? "error" : "pending";
  const bg = status === "connected" ? "#C8F0C8" : status === "error" ? "#F6C8C8" : "#F2F0EC";
  return (
    <span style={{ flex: "0 0 auto", fontFamily: "var(--mac-mono)", fontSize: 10, fontWeight: 700, letterSpacing: 0.4, background: bg, color: "#000", padding: "2px 6px", border: "1px solid #000" }}>{label}</span>
  );
}

export default function AvailabilityPage() {
  const compact = useCompact();
  const back = useBack("/agents");
  const { isAuthenticated, isLoading: authLoading } = useAuthContext();
  const availability = useAvailability();
  const { success, error } = useNotifications();

  const [connections, setConnections] = useState<AvailabilityConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, AvailabilityTestResult>>({});

  const [name, setName] = useState("Local mock calendar");
  const [provider, setProvider] = useState<AvailabilityProvider>("mcp");
  const [endpointUrl, setEndpointUrl] = useState(MOCK_URL);
  const [authHeader, setAuthHeader] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [consent, setConsent] = useState(false);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);
  const [googleConsent, setGoogleConsent] = useState(false);
  const [googleStarting, setGoogleStarting] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();

  async function reload() {
    setConnections(await availability.list());
  }

  useEffect(() => {
    if (authLoading || !isAuthenticated) return;
    let cancelled = false;
    Promise.all([availability.list(), availability.googleStatus()])
      .then(([list, status]) => {
        if (cancelled) return;
        setConnections(list);
        setGoogleConfigured(status.configured);
      })
      .catch((err) => { if (!cancelled) error("Couldn't load availability connections", err instanceof Error ? err.message : undefined); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [availability, isAuthenticated, authLoading, error]);

  useEffect(() => {
    const flag = searchParams.get("google");
    if (!flag) return;
    if (flag === "connected") success("Google Calendar connected", "Times are read on demand and are not stored.");
    if (flag === "error") error("Google Calendar could not be connected", "Try again, or check that the OAuth client is configured.");
    const next = new URLSearchParams(searchParams);
    next.delete("google");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, success, error]);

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
      setConnections((current) => [created, ...current]);
      setAuthToken("");
      setConsent(false);
      success("Availability connected", "Use Test to list tools and read free/busy.");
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
      setConnections((current) => current.map((item) => item.id === connection.id ? result.connection : item));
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
      setConnections((current) => current.filter((item) => item.id !== connection.id));
      setResults((current) => {
        const next = { ...current };
        delete next[connection.id];
        return next;
      });
      success("Connection removed");
    } catch (err) {
      error("Couldn't remove the connection", err instanceof Error ? err.message : undefined);
    }
  }

  if (authLoading || !isAuthenticated) {
    return <p style={{ padding: 24, fontFamily: "var(--mac-mono)", fontSize: 12 }}>loading…</p>;
  }

  return (
    <Stage width={860} height="min(880px, calc(100vh - 96px))">
      <Window title="availability" onClose={compact ? undefined : back} style={{ height: "100%" }}>
        <div className="mac-scroll" style={{ flex: 1, overflowY: "auto", padding: compact ? "14px 16px 22px" : "18px 24px 22px" }}>
          <div style={{ fontFamily: "var(--mac-mono)", fontSize: 11, letterSpacing: 1.2, textTransform: "uppercase", fontWeight: 700, color: "#000" }}>
            connect availability
          </div>
          <p style={{ margin: "8px 0 16px", ...ink }}>
            Optional calendar MCP for suggesting times in a chat. Index reads free/busy on demand and does not store calendar data — only a time you choose to send is added to the thread.{" "}
            <Link to="/agents" style={{ color: "#000" }}>back to agents</Link>
          </p>

          <div style={{ display: "grid", gap: 10, border: "1px solid #000", background: "#fff", padding: 14, marginBottom: 16, boxShadow: "2px 2px 0 rgba(0,0,0,0.22)" }}>
            <div style={{ fontFamily: "var(--mac-mono)", fontSize: 13, fontWeight: 700 }}>Connect Google Calendar</div>
            {googleConfigured === false ? (
              <p style={{ margin: 0, ...ink }}>
                Google Calendar is not configured. Add GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET to .env.development and restart the API.
              </p>
            ) : (
              <p style={{ margin: 0, ...ink }}>
                Authorize Index to read free/busy on your primary calendar. A refresh token is stored encrypted; free/busy and computed times are never stored.
              </p>
            )}
            <label style={{ ...ink, color: "#000", display: "flex", gap: 8, alignItems: "flex-start" }}>
              <input type="checkbox" checked={googleConsent} onChange={(e) => setGoogleConsent(e.target.checked)} style={{ marginTop: 3 }} disabled={googleConfigured !== true} />
              <span>{CONSENT_LABEL}</span>
            </label>
            <div>
              <LineButton disabled={googleStarting || googleConfigured !== true || !googleConsent} onClick={() => void onConnectGoogle()}>
                {googleStarting ? "redirecting…" : googleConfigured === false ? "Google not configured" : "Connect Google Calendar"}
              </LineButton>
            </div>
          </div>

          <form autoComplete="off" onSubmit={onCreate} style={{ display: "grid", gap: 10, border: "1px solid #000", background: "#fff", padding: 14, marginBottom: 22, boxShadow: "2px 2px 0 rgba(0,0,0,0.22)" }}>
            <div style={{ fontFamily: "var(--mac-mono)", fontSize: 13, fontWeight: 700 }}>Custom calendar MCP</div>
            <label style={mono}>
              name
              <input style={{ ...inputStyle, marginTop: 4 }} value={name} onChange={(e) => setName(e.target.value)} placeholder="Local mock calendar" autoComplete="off" />
            </label>
            <label style={mono}>
              provider
              <select style={{ ...inputStyle, marginTop: 4 }} value={provider} onChange={(e) => setProvider(e.target.value as AvailabilityProvider)} autoComplete="off">
                {providers.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label style={mono}>
              MCP server URL
              <input style={{ ...inputStyle, marginTop: 4 }} value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} placeholder={MOCK_URL} required autoComplete="off" />
            </label>
            <div style={{ display: "grid", gap: 10, gridTemplateColumns: compact ? "1fr" : "1fr 1fr" }}>
              <label style={mono}>
                auth header (optional)
                <input style={{ ...inputStyle, marginTop: 4 }} value={authHeader} onChange={(e) => setAuthHeader(e.target.value)} placeholder="Authorization or x-api-key" autoComplete="off" name="mcp-auth-header" data-1p-ignore="true" data-lpignore="true" />
              </label>
              <label style={mono}>
                token (optional, stored, never shown again)
                <input style={{ ...inputStyle, marginTop: 4 }} type="password" value={authToken} onChange={(e) => setAuthToken(e.target.value)} placeholder="Bearer token or key" autoComplete="off" name="mcp-auth-token" data-1p-ignore="true" data-lpignore="true" />
              </label>
            </div>
            <p style={{ margin: 0, ...ink }}>
              For a local demo with no Google credentials, run <span style={mono}>scripts/dev-calendar-mcp.sh</span> and keep the default URL.
            </p>
            <label style={{ ...ink, color: "#000", display: "flex", gap: 8, alignItems: "flex-start" }}>
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} style={{ marginTop: 3 }} />
              <span>{CONSENT_LABEL}</span>
            </label>
            <div>
              <LineButton type="submit" disabled={saving || !consent}>{saving ? "saving…" : "connect"}</LineButton>
            </div>
          </form>

          <div style={{ fontFamily: "var(--mac-mono)", fontSize: 11, letterSpacing: 1.2, textTransform: "uppercase", fontWeight: 700, color: "#000", marginBottom: 10 }}>
            connections
          </div>
          {loading ? (
            <p style={mono}>loading…</p>
          ) : connections.length === 0 ? (
            <p style={ink}>none yet.</p>
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              {connections.map((connection) => {
                const result = results[connection.id];
                return (
                  <div key={connection.id} style={{ border: "1px solid #000", background: "#fff", boxShadow: "2px 2px 0 rgba(0,0,0,0.22)" }}>
                    <div style={{ display: "flex", gap: 12, alignItems: "center", padding: "10px 12px", borderBottom: result ? "1px solid #000" : "none" }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                          <span style={{ fontFamily: "var(--mac-mono)", fontSize: 13, fontWeight: 700 }}>{connection.name}</span>
                          <StatusMark status={connection.status} />
                        </div>
                        <div style={{ marginTop: 4, ...ink, overflowWrap: "anywhere" }}>
                          {connection.provider} · {connection.kind} · scope {connection.consentScope}
                          {connection.hasAuthToken ? " · auth stored" : ""}
                          <br />
                          {connection.kind === "oauth" ? "Google Calendar (OAuth, free/busy only)" : connection.endpointUrl}
                          {connection.lastError ? <><br />last error: {connection.lastError}</> : null}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8, flex: "0 0 auto" }}>
                        <LineButton disabled={testingId === connection.id} onClick={() => void onTest(connection)}>
                          {testingId === connection.id ? "testing…" : "test"}
                        </LineButton>
                        <LineButton onClick={() => void onDelete(connection)}>remove</LineButton>
                      </div>
                    </div>
                    {result && (
                      <div style={{ padding: "10px 12px", background: "#F2F0EC" }}>
                        <p style={{ margin: "0 0 6px", ...mono }}>tools: {result.tools.length ? result.tools.map((tool) => tool.name).join(", ") : "none"}</p>
                        {result.call && (
                          <pre className="mac-scroll" style={{ margin: 0, maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap", ...mono, fontSize: 11 }}>
                            {result.call.tool}: {result.call.text || JSON.stringify(result.call.raw, null, 2)}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Window>
    </Stage>
  );
}

export const Component = AvailabilityPage;
