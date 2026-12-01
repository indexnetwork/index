import { useState } from "react";
import { ConfirmButton } from "@/components/settings/SettingsList";
import { pluginDetailLine, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";

function AccountRow({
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
  const [open, setOpen] = useState(false);
  return (
    <div className={`ig-connector${highlighted ? " is-highlight" : ""}`}>
      <div className="ig-connector-row">
        <span className="ig-connector-text">
          <span className="st-name">{account.name}</span>
          <span className="st-detail" title={account.detail}>{account.detail}</span>
        </span>
        <button type="button" className="ag-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          settings ▾
        </button>
      </div>
      {open && (
        <div className="ig-connector-actions">
          <button
            type="button"
            className="ag-link"
            role="switch"
            aria-checked={account.availability}
            onClick={onToggleAvailability}
          >
            {account.availability ? "availability on" : "availability off"}
          </button>
          {onReauth && (
            <button type="button" className="wb-btn" disabled={connecting} onClick={onReauth}>
              {connecting ? "redirecting…" : "re-auth"}
            </button>
          )}
          {onTest && (
            <button type="button" className="wb-btn" disabled={testing} onClick={onTest}>
              {testing ? "testing…" : "test"}
            </button>
          )}
          <ConfirmButton label="disconnect" onConfirm={onDisconnect} />
        </div>
      )}
    </div>
  );
}

function ConnectorBlock({
  connector,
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
  if (connector.accounts.length === 0) {
    return (
      <div className="ig-connector">
        <div className="ig-connector-row">
          <span className="ig-connector-text">
            <span className="st-name">{connector.name}</span>
            <span className="st-detail" title={connector.title}>{connector.detail}</span>
          </span>
          {connector.connectable ? (
            <button
              type="button"
              className="wb-btn"
              disabled={connectDisabled || connectingId === `${connector.id}:new`}
              aria-busy={connectingId === `${connector.id}:new`}
              title={connector.title}
              onClick={() => onConnect()}
            >
              {connectingId === `${connector.id}:new` ? "redirecting…" : "connect"}
            </button>
          ) : (
            <span className="st-tag">Not available yet</span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="ig-connector-group">
      {connector.accounts.map((account) => (
        <AccountRow
          key={account.id}
          account={account}
          highlighted={highlightId === account.id}
          onDisconnect={() => onDisconnect(account)}
          onTest={onTest && (account.connectorId === "google-calendar" || account.connectorId === "dev-test-calendar") ? () => onTest(account) : undefined}
          onReauth={connector.connectable && onReauth ? () => onReauth(account) : undefined}
          onToggleAvailability={() => onToggleAvailability(account)}
          connecting={connectingId === account.id}
          testing={testingId === account.id}
        />
      ))}
      {connector.connectable && (
        <div className="ig-connector-row ig-add-account">
          <span className="st-detail">{connector.name}</span>
          <button
            type="button"
            className="ag-link"
            disabled={connectDisabled || connectingId === `${connector.id}:new`}
            onClick={() => onConnect({ additional: true })}
          >
            {connectingId === `${connector.id}:new` ? "redirecting…" : "add account"}
          </button>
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
  const connected = plugin.connectors.some((connector) => connector.accounts.length > 0);
  const [open, setOpen] = useState(defaultOpen || Boolean(highlightId && (plugin.id === highlightId || plugin.connectors.some((connector) => connector.accounts.some((account) => account.id === highlightId)))));
  const accountCount = plugin.connectors.reduce((sum, connector) => sum + connector.accounts.length, 0);
  const connectionWord = accountCount === 1 ? "connection" : "connections";
  const highlighted = highlightId === plugin.id || plugin.connectors.some((connector) => connector.accounts.some((account) => account.id === highlightId));

  return (
    <li className={`st-item ig-plugin${highlighted ? " is-highlight" : ""}${plugin.installed && !plugin.enabled ? " is-disabled" : ""}${!plugin.connectable ? " is-unavailable" : ""}`}>
      <div className="ig-plugin-body">
        <div className="ig-plugin-head">
          {catalog && <span className="ig-mono" aria-hidden>{plugin.monogram}</span>}
          <span className="st-item-text">
            <span className="st-item-head">
              <span className="st-name">{plugin.name}</span>
              {connected && (
                <span className="st-tag">{accountCount} {connectionWord}</span>
              )}
              {plugin.installed && !plugin.enabled && (
                <span className="st-tag">disabled</span>
              )}
              {plugin.dev && (
                <span className="st-tag">Dev only</span>
              )}
              {!plugin.connectable && (
                <span className="st-tag">Not available yet</span>
              )}
              {!plugin.installed && catalog && plugin.connectable && (
                <span className="st-tag">by {plugin.by}</span>
              )}
            </span>
            <span className="st-detail">{catalog && plugin.installed ? pluginDetailLine(plugin) : plugin.connectors.map((c) => c.name).join(" · ")}</span>
          </span>
          {plugin.installed || !catalog ? (
            <button type="button" className="ag-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
              settings ▾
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
              <ConnectorBlock
                key={connector.id}
                connector={connector}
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
              <span>plugin by {plugin.by} · {plugin.connectors.length} {plugin.connectors.length === 1 ? "connector" : "connectors"}</span>
              <span className="ig-tray-actions">
                {onSetEnabled && (
                  <button
                    type="button"
                    className="ag-link"
                    role="switch"
                    aria-checked={plugin.enabled}
                    onClick={() => onSetEnabled(plugin, !plugin.enabled)}
                  >
                    {plugin.enabled ? "enabled" : "disabled"}
                  </button>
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
