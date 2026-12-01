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
  onAdd,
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
  onAdd?: (plugin: IntegrationPlugin) => void;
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
              {!plugin.installed && catalog && (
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
            <button type="button" className="wb-btn" onClick={() => onAdd?.(plugin)}>
              add
            </button>
          )}
        </div>
        {open && plugin.installed && (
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
              {plugin.installed && <ConfirmButton label="remove plugin" onConfirm={() => onRemove(plugin)} />}
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

/** Option B catalog card. Same actions as PluginRow, laid out as a hairline card. */
export function PluginCard({
  plugin,
  onConnect,
  onDisconnect,
  onAdd,
  onRemove,
  onTest,
  connectingId,
  testing,
  connectDisabledFor,
}: {
  plugin: IntegrationPlugin;
  onConnect: (connector: IntegrationConnector) => void;
  onDisconnect: (connector: IntegrationConnector) => void;
  onAdd?: (plugin: IntegrationPlugin) => void;
  onRemove: (plugin: IntegrationPlugin) => void;
  onTest?: (connector: IntegrationConnector) => void;
  connectingId?: string | null;
  testing?: boolean;
  connectDisabledFor?: (connector: IntegrationConnector) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const connected = plugin.connectors.filter((connector) => connector.connected);
  const pending = plugin.connectors.filter((connector) => !connector.connected);
  const connectionWord = connected.length === 1 ? "connection" : "connections";
  const blurb = plugin.connectors.map((connector) => connector.detail).filter(Boolean).join(" ");

  return (
    <li className="ig-card">
      <div className="ig-card-body">
        <div className="ig-card-head">
          <span className="ig-mono" aria-hidden>{plugin.monogram}</span>
          <span className="ig-card-copy">
            <span className="st-name">{plugin.name}</span>
            <span className="st-tag">by {plugin.by}</span>
            {plugin.installed && connected.length > 0 && (
              <span className="st-tag">{connected.length} {connectionWord}</span>
            )}
          </span>
        </div>
        {blurb && <p className="ig-card-blurb">{blurb}</p>}
      </div>
      <div className="ig-card-foot">
        <span className="ig-card-connectors">
          {plugin.connectors.map((connector) => connector.name).join(" · ")}
        </span>
        <span className="ig-card-foot-actions">
          {!plugin.installed ? (
            <button type="button" className="wb-btn" onClick={() => onAdd?.(plugin)}>
              add
            </button>
          ) : (
            <>
              {pending.map((connector) => (
                <button
                  key={connector.id}
                  type="button"
                  className="wb-btn"
                  disabled={connectDisabledFor?.(connector) || connectingId === connector.id}
                  aria-busy={connectingId === connector.id}
                  title={connector.title}
                  onClick={() => onConnect(connector)}
                >
                  {connectingId === connector.id ? "redirecting…" : "connect"}
                </button>
              ))}
              <button type="button" className="ag-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
                settings ▾
              </button>
            </>
          )}
        </span>
      </div>
      {open && plugin.installed && (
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
            <ConfirmButton label="remove plugin" onConfirm={() => onRemove(plugin)} />
          </div>
        </div>
      )}
    </li>
  );
}
