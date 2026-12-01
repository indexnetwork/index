import { useState } from "react";
import { ConfirmButton } from "@/components/settings/SettingsList";
import { pluginDetailLine, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";

function ConnectorRow({
  connector,
  onConnect,
  onDisconnect,
  onTest,
  connecting,
  testing,
  connectDisabled,
}: {
  connector: IntegrationConnector;
  onConnect: () => void;
  onDisconnect: () => void;
  onTest?: () => void;
  connecting?: boolean;
  testing?: boolean;
  connectDisabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ig-connector">
      <div className="ig-connector-row">
        <span className="ig-connector-text">
          <span className="st-name">{connector.name}</span>
          <span className="st-detail" title={connector.title}>{connector.detail}</span>
        </span>
        {connector.connected ? (
          <button type="button" className="ag-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            settings ▾
          </button>
        ) : (
          <button
            type="button"
            className="wb-btn"
            disabled={connectDisabled || connecting}
            aria-busy={connecting}
            title={connector.title}
            onClick={onConnect}
          >
            {connecting ? "redirecting…" : "connect"}
          </button>
        )}
      </div>
      {connector.connected && open && (
        <div className="ig-connector-actions">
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

export function PluginRow({
  plugin,
  catalog = false,
  defaultOpen = false,
  onConnect,
  onDisconnect,
  onRemove,
  onTest,
  connectingId,
  testing,
  connectDisabledFor,
}: {
  plugin: IntegrationPlugin;
  catalog?: boolean;
  defaultOpen?: boolean;
  onConnect: (connector: IntegrationConnector) => void;
  onDisconnect: (connector: IntegrationConnector) => void;
  onRemove: (plugin: IntegrationPlugin) => void;
  onTest?: (connector: IntegrationConnector) => void;
  connectingId?: string | null;
  testing?: boolean;
  connectDisabledFor?: (connector: IntegrationConnector) => boolean;
}) {
  const connected = plugin.connectors.some((connector) => connector.connected);
  const [open, setOpen] = useState(defaultOpen);
  const connectionWord = plugin.connectors.filter((c) => c.connected).length === 1 ? "connection" : "connections";
  const connectedCount = plugin.connectors.filter((c) => c.connected).length;

  return (
    <li className="st-item ig-plugin">
      <div className="ig-plugin-body">
        <div className="ig-plugin-head">
          {catalog && <span className="ig-mono" aria-hidden>{plugin.monogram}</span>}
          <span className="st-item-text">
            <span className="st-item-head">
              <span className="st-name">{plugin.name}</span>
              {connected && (
                <span className="st-tag">{connectedCount} {connectionWord}</span>
              )}
              {!connected && catalog && (
                <span className="st-tag">by {plugin.by}</span>
              )}
            </span>
            <span className="st-detail">{catalog && connected ? pluginDetailLine(plugin) : plugin.connectors.map((c) => c.name).join(" · ")}</span>
          </span>
          {connected || !catalog ? (
            <button type="button" className="ag-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
              settings ▾
            </button>
          ) : (
            <button
              type="button"
              className="wb-btn"
              disabled={connectDisabledFor?.(plugin.connectors[0]) || connectingId === plugin.connectors[0]?.id}
              aria-busy={connectingId === plugin.connectors[0]?.id}
              onClick={() => plugin.connectors[0] && onConnect(plugin.connectors[0])}
            >
              {connectingId === plugin.connectors[0]?.id ? "redirecting…" : "connect"}
            </button>
          )}
        </div>
        {open && (
          <div className="ig-tray">
            {plugin.connectors.map((connector) => (
              <ConnectorRow
                key={connector.id}
                connector={connector}
                onConnect={() => onConnect(connector)}
                onDisconnect={() => onDisconnect(connector)}
                onTest={onTest && !connector.demo && connector.id === "google-calendar" ? () => onTest(connector) : undefined}
                connecting={connectingId === connector.id}
                testing={testing}
                connectDisabled={connectDisabledFor?.(connector)}
              />
            ))}
            <div className="ag-tray-foot">
              <span>plugin by {plugin.by} · {plugin.connectors.length} {plugin.connectors.length === 1 ? "connector" : "connectors"}</span>
              {connected && <ConfirmButton label="remove plugin" onConfirm={() => onRemove(plugin)} />}
            </div>
          </div>
        )}
      </div>
    </li>
  );
}
