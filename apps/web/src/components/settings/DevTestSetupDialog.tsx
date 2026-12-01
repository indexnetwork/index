import type { IntegrationPlugin } from "@/hooks/useIntegrations";

export default function DevTestSetupDialog({
  plugin,
  busy,
  onConnect,
  onCancel,
}: {
  plugin: IntegrationPlugin;
  busy?: boolean;
  onConnect: () => void;
  onCancel: () => void;
}) {
  const connector = plugin.connectors[0];
  return (
    <div className="ig-setup-scrim" role="presentation" onClick={onCancel}>
      <div
        className="amiga-window ig-setup"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dev-test-setup-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mac-titlebar">
          <span className="mac-title"><span className="t">connect plugin</span></span>
        </div>
        <div className="wb-body" style={{ padding: "16px 18px 18px" }}>
          <h2 id="dev-test-setup-title" className="st-h" style={{ marginTop: 0 }}>connect {plugin.name.toLowerCase()}</h2>
          <p className="st-note">nothing is saved until you allow access and the server passes a test call.</p>
          <dl className="ig-setup-dl">
            <dt>plugin</dt>
            <dd>{plugin.name} · {plugin.by}</dd>
            <dt>connector</dt>
            <dd>{connector?.name ?? "readable calendar"}</dd>
            <dt>required capability</dt>
            <dd>availability</dd>
            <dt>requested access</dt>
            <dd>read your availability (free/busy only). times are not stored.</dd>
          </dl>
          <div className="ig-setup-actions">
            <button type="button" className="wb-btn" onClick={onCancel} disabled={busy}>cancel</button>
            <button type="button" className="wb-btn primary" onClick={onConnect} disabled={busy}>{busy ? "starting…" : "connect"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
