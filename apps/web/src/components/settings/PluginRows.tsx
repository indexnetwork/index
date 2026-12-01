import { useState } from "react";
import { ConfirmButton } from "@/components/settings/SettingsList";
import { accountNeedsReauth, capabilitiesText, pluginSummaryLine, toolsOnLabel, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";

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
  declaredCapabilities,
  custom,
  toolCount,
  highlighted,
  onDisconnect,
  onTest,
  onReauth,
  connecting,
  testing,
}: {
  account: IntegrationAccount;
  declaredCapabilities: string[];
  custom?: boolean;
  toolCount?: number;
  highlighted?: boolean;
  onDisconnect: () => void;
  onTest?: () => void;
  onReauth?: () => void;
  connecting?: boolean;
  testing?: boolean;
}) {
  const showReauth = Boolean(onReauth) && accountNeedsReauth(account);
  const reauthLabel = account.authType === "api_key" ? "update key" : "re-auth";
  const who = account.email || account.name;
  const capText = custom ? undefined : capabilitiesText(declaredCapabilities);
  const toolsNote = custom && toolCount != null ? toolsOnLabel(toolCount, account.disabledTools) : undefined;
  return (
    <div className={`ig-connection${highlighted ? " is-highlight" : ""}`}>
      <div className="ig-connection-main">
        <span className="ig-connection-id" title={who}>{who}</span>
        {capText ? <span className="ig-cap-text">{capText}</span> : null}
        {toolsNote ? <span className="ig-cap-text">{toolsNote}</span> : null}
      </div>
      <span className="ig-connection-actions">
        {showReauth && (
          <button type="button" className="wb-btn" disabled={connecting} onClick={onReauth}>
            {connecting ? "redirecting…" : reauthLabel}
          </button>
        )}
        {onTest && (
          <button type="button" className="wb-btn" disabled={testing} onClick={onTest}>
            {testing ? "testing…" : "test"}
          </button>
        )}
        <ConfirmButton label="disconnect" onConfirm={onDisconnect} />
      </span>
    </div>
  );
}

function ConnectorSection({
  connector,
  showLabel,
  highlightId,
  custom,
  toolCount,
  onConnect,
  onDisconnect,
  onTest,
  onReauth,
  connectingId,
  testingId,
  connectDisabled,
}: {
  connector: IntegrationConnector;
  showLabel: boolean;
  highlightId?: string | null;
  custom?: boolean;
  toolCount?: number;
  onConnect: (opts?: { additional?: boolean }) => void;
  onDisconnect: (account: IntegrationAccount) => void;
  onTest?: (account: IntegrationAccount) => void;
  onReauth?: (account: IntegrationAccount) => void;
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
          declaredCapabilities={connector.capabilities ?? []}
          custom={custom}
          toolCount={toolCount}
          highlighted={highlightId === account.id}
          onDisconnect={() => onDisconnect(account)}
          onTest={onTest ? () => onTest(account) : undefined}
          onReauth={connector.connectable && onReauth ? () => onReauth(account) : undefined}
          connecting={connectingId === account.id}
          testing={testingId === account.id}
        />
      ))}
      {connector.accounts.length === 0 && (
        <div className="ig-connection">
          <div className="ig-connection-main">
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
  connectingId?: string | null;
  testingId?: string | null;
  connectDisabledFor?: (connector: IntegrationConnector) => boolean;
}) {
  const highlighted = highlightId === plugin.id || plugin.connectors.some((connector) => connector.accounts.some((account) => account.id === highlightId));
  const [open, setOpen] = useState(defaultOpen || highlighted);
  const installed = plugin.installed || !catalog;
  const multiConnector = plugin.connectors.length > 1;
  const connectorWord = plugin.connectors.length === 1 ? "connector" : "connectors";
  const custom = plugin.source === "custom";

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
                custom={custom}
                toolCount={plugin.toolCount}
                onConnect={(opts) => onConnect(connector, opts)}
                onDisconnect={onDisconnect}
                onTest={onTest}
                onReauth={onReauth}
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
