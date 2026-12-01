import { useState } from "react";

import { useAvailability } from "@/contexts/APIContext";
export default function CustomMcpDialog({
  onClose,
  onStarted,
  onComplete: _onComplete,
}: {
  onClose: () => void;
  onStarted?: () => void;
  onComplete?: () => void;
}) {
  const availability = useAvailability();
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authType, setAuthType] = useState<"mcp_oauth" | "api_key" | "none" | null>(null);

  async function probe() {
    setBusy(true);
    setError(null);
    try {
      const result = await availability.probeCustomMcp(url);
      setAuthType(result.authType);
    } catch (err) {
      setError(err instanceof Error ? err.message : "couldn't reach that server.");
    } finally {
      setBusy(false);
    }
  }

  async function startOAuth() {
    setBusy(true);
    setError(null);
    try {
      const { authorizeUrl } = await availability.startCustomMcp(url);
      onStarted?.();
      window.location.assign(authorizeUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "couldn't start authorization.");
      setBusy(false);
    }
  }

  async function startSecret() {
    setBusy(true);
    setError(null);
    try {
      const pending = await availability.startCustomMcpSecret({ url, apiKey: apiKey.trim() || undefined });
      onStarted?.();
      window.location.assign(`/integrations/callback?status=configure&pending=${encodeURIComponent(pending.pendingId)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "couldn't connect that server.");
      setBusy(false);
    }
  }

  return (
    <div className="ig-setup-scrim" role="presentation" onClick={onClose}>
      <div className="amiga-window ig-setup" role="dialog" aria-modal="true" aria-labelledby="custom-mcp-title" onClick={(event) => event.stopPropagation()}>
        <div className="mac-titlebar">
          <span className="mac-title"><span className="t">add a custom mcp server</span></span>
        </div>
        <div className="wb-body" style={{ padding: "16px 18px 18px" }}>
          <h2 id="custom-mcp-title" className="st-h" style={{ marginTop: 0 }}>add a custom mcp server</h2>
          <p className="st-note">enter the server url. index will detect whether it requires mcp oauth, an api key, or no auth. nothing is saved until a test call succeeds.</p>
          <label className="st-note" style={{ display: "block", margin: "12px 0 6px" }} htmlFor="custom-mcp-url">server url</label>
          <input
            id="custom-mcp-url"
            className="st-input"
            value={url}
            onChange={(event) => { setUrl(event.target.value); setAuthType(null); }}
            placeholder="https://example.com/mcp"
            autoComplete="off"
            spellCheck={false}
          />
          {authType === "mcp_oauth" && <p className="st-note" style={{ marginTop: 12 }}>this server requires mcp authorization. you'll sign in and approve access on the server, then confirm the tool mapping.</p>}
          {authType === "api_key" && (
            <>
              <p className="st-note" style={{ marginTop: 12 }}>this server looks like it needs an api key.</p>
              <label className="st-note" style={{ display: "block", margin: "12px 0 6px" }} htmlFor="custom-mcp-key">api key</label>
              <input id="custom-mcp-key" className="st-input" type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} autoComplete="off" />
            </>
          )}
          {authType === "none" && <p className="st-note" style={{ marginTop: 12 }}>this server did not request oauth. you can connect without a key, or add one if you have it.</p>}
          {error && <p className="st-note" role="alert" style={{ marginTop: 12 }}>{error}</p>}
          <div className="ig-setup-actions">
            <button type="button" className="wb-btn" onClick={onClose} disabled={busy}>cancel</button>
            {!authType && <button type="button" className="wb-btn primary" onClick={() => void probe()} disabled={busy || !url.trim()}>{busy ? "checking…" : "continue"}</button>}
            {authType === "mcp_oauth" && <button type="button" className="wb-btn primary" onClick={() => void startOAuth()} disabled={busy}>{busy ? "starting…" : "connect"}</button>}
            {(authType === "api_key" || authType === "none") && <button type="button" className="wb-btn primary" onClick={() => void startSecret()} disabled={busy || (authType === "api_key" && !apiKey.trim())}>{busy ? "connecting…" : "connect"}</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
