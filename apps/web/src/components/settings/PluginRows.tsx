import { useState } from "react";
import { ConfirmButton } from "@/components/settings/SettingsList";
import { accountNeedsReauth, pluginSummaryLine, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";

function QuietConfirm({ label, onConfirm, danger }: { label: string; onConfirm: () => void; danger?: boolean }) {
  const [armed, setArmed] = useState(false);
  return (
    <button
      type="button"
      className={`ag-link${danger ? " ag-danger" : ""}`}
      onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}
      onBlur={() => setArmed(false)}
    >
      {armed ? "confirm" : label}
    </button>
  );
}

function IgSwitch({ on, onChange, label }: { on: boolean; onChange: () => void; label: string }) {
  return (
    <button type="button" className="ig-switch" role="switch" aria-checked={on} onClick={onChange}>
      <span className="ig-switch-track" aria-hidden>
        <span className="ig-switch-knob" />
      </span>
      <span className="ig-switch-label">{label}</span>
    </button>
  );
}

function ConnectionRow({
  account,
  highlighted,
  onDisconnect,
  onTest,
  onReauth,
  onToggleAvailability,
  connecting,
  testing,
}: {
  account: IntegrationAccount;
  highlighted?: boolean;
  onDisconnect: () => void;
  onTest?: () => void;
  onReauth?: () => void;
  onToggleAvailability: () => void;
  connecting?: boolean;
  testing?: boolean;
}) {
  const showReauth = Boolean(onReauth) && accountNeedsReauth(account);
  const reauthLabel = account.authType === "api_key" ? "update key" : "re-auth";
  const who = account.email || account.name;
  return (
    <div className={`ig-connection${highlighted ? " is-highlight" : ""}`}>
      <span className="ig-connection-id" title={who}>{who}</span>
      <IgSwitch on={account.availability} onChange={onToggleAvailability} label="availability" />
      <span className="ig-connection-actions">
        {showReauth && (
          <button type="button" className="ag-link" disabled={connecting} onClick={onReauth}>
            {connecting ? "redirecting…" : reauthLabel}
          </button>
        )}
        {onTest && (
          <button type="button" className="ag-link" disabled={testing} onClick={onTest}>
            {testing ? "testing…" : "test"}
          </button>
        )}
        <QuietConfirm label="disconnect" danger onConfirm={onDisconnect} />
      </span>
    </div>
  );
}

function ConnectorSection({
  connector,
  showLabel,
  highlightId,
  onConnect,
  onDisconnect,
  onTest,
  onReauth,
  onToggleAvailability,
  connectingId,
  testingId,
  connectDisabled,
}: {
  connector: IntegrationConnector;
  showLabel: boolean;
  highlightId?: string | null;
  onConnect: (opts?: { additional?: boolean }) => void;
  onDisconnect: (account: IntegrationAccount) => void;
  onTest?: (account: IntegrationAccount) => void;
  onReauth?: (account: IntegrationAccount) => void;
  onToggleAvailability: (account: IntegrationAccount) => void;
  connectingId?: string | null;
  testingId?: string | null;
  connectDisabled?: boolean;
}) {
  const connectingNew = connectingId === `${connector.id}:new`;
  return (
    <div className="ig-section">
      {showLabel && <p className="ig-connector-label">{connector.name}</p>}
      {connector.accounts.map((account) => (
        <ConnectionRow
          key={account.id}
          account={account}
          highlighted={highlightId === account.id}
          onDisconnect={() => onDisconnect(account)}
          onTest={onTest ? () => onTest(account) : undefined}
          onReauth={connector.connectable && onReauth ? () => onReauth(account) : undefined}
          onToggleAvailability={() => onToggleAvailability(account)}
          connecting={connectingId === account.id}
          testing={testingId === account.id}
        />
      ))}
      {connector.accounts.length === 0 && (
        <div className="ig-connection">
          <span className="ig-connection-id st-detail">{connector.connectable ? "no account connected" : "not available yet"}</span>
          {connector.connectable ? (
            <button
              type="button"
              className="wb-btn"
              disabled={connectDisabled || connectingNew}
              aria-busy={connectingNew}
              title={connector.title}
              onClick={() => onConnect()}
            >
              {connectingNew ? "redirecting…" : "connect"}
            </button>
          ) : (
            <span className="st-tag">Not available yet</span>
          )}
        </div>
      )}
      {connector.accounts.length > 0 && (
        <div className="ig-add-account">
          <button type="button" className="ag-link" disabled>
            + add account
          </button>
          <span className="ig-add-note">one account per plugin for now</span>
        </div>
      )}
    </div>
  );
}

export function PluginRow({
  plugin,
  catalog = false,
  defaultOpen = false,
  highlightId,
  onConnect,
  onDisconnect,
  onAdd,
  onRemove,
  onTest,
  onReauth,
  onSetEnabled,
  onToggleAvailability,
  connectingId,
  testingId,
  connectDisabledFor,
}: {
  plugin: IntegrationPlugin;
  catalog?: boolean;
  defaultOpen?: boolean;
  highlightId?: string | null;
  onConnect: (connector: IntegrationConnector, opts?: { additional?: boolean; connectionId?: string }) => void;
  onDisconnect: (account: IntegrationAccount) => void;
  onAdd?: (plugin: IntegrationPlugin) => void;
  onRemove: (plugin: IntegrationPlugin) => void;
  onTest?: (account: IntegrationAccount) => void;
  onReauth?: (account: IntegrationAccount) => void;
  onSetEnabled?: (plugin: IntegrationPlugin, enabled: boolean) => void;
  onToggleAvailability: (account: IntegrationAccount) => void;
  connectingId?: string | null;
  testingId?: string | null;
  connectDisabledFor?: (connector: IntegrationConnector) => boolean;
}) {
  const highlighted = highlightId === plugin.id || plugin.connectors.some((connector) => connector.accounts.some((account) => account.id === highlightId));
  const [open, setOpen] = useState(defaultOpen || highlighted);
  const installed = plugin.installed || !catalog;
  const multiConnector = plugin.connectors.length > 1;
  const connectorWord = plugin.connectors.length === 1 ? "connector" : "connectors";

  return (
    <li className={`st-item ig-plugin${highlighted ? " is-highlight" : ""}${plugin.installed && !plugin.enabled ? " is-disabled" : ""}${!plugin.connectable ? " is-unavailable" : ""}`}>
      <div className="ig-plugin-body">
        <div className="ig-plugin-head">
          <span className="ig-mono" aria-hidden>{plugin.monogram}</span>
          <span className="st-item-text">
            <span className="st-item-head">
              <span className="st-name">{plugin.name}</span>
              {plugin.dev && (
                <span className="st-tag">Dev only</span>
              )}
              {plugin.installed && !plugin.enabled && (
                <span className="st-tag">disabled</span>
              )}
              {!plugin.connectable && (
                <span className="st-tag">Not available yet</span>
              )}
            </span>
            <span className="st-detail">{installed && plugin.installed ? pluginSummaryLine(plugin) : plugin.description}</span>
          </span>
          {installed && plugin.installed ? (
            <button type="button" className="ag-link ig-manage" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
              manage {open ? "▴" : "▾"}
            </button>
          ) : (
            <button type="button" className="wb-btn" disabled={!plugin.connectable} title={plugin.connectable ? undefined : "Not available yet"} onClick={() => onAdd?.(plugin)}>
              add
            </button>
          )}
        </div>
        {open && plugin.installed && (
          <div className="ig-tray">
            {plugin.connectors.map((connector) => (
              <ConnectorSection
                key={connector.id}
                connector={connector}
                showLabel={multiConnector}
                highlightId={highlightId}
                onConnect={(opts) => onConnect(connector, opts)}
                onDisconnect={onDisconnect}
                onTest={onTest}
                onReauth={onReauth}
                onToggleAvailability={onToggleAvailability}
                connectingId={connectingId}
                testingId={testingId}
                connectDisabled={connectDisabledFor?.(connector)}
              />
            ))}
            <div className="ag-tray-foot">
              <span>by {plugin.by} · {plugin.connectors.length} {connectorWord}</span>
              <span className="ig-tray-actions">
                {onSetEnabled && (
                  <IgSwitch on={plugin.enabled} onChange={() => onSetEnabled(plugin, !plugin.enabled)} label="enabled" />
                )}
                <ConfirmButton label="remove plugin" onConfirm={() => onRemove(plugin)} />
              </span>
            </div>
          </div>
        )}
      </div>
    </li>
  );
}
