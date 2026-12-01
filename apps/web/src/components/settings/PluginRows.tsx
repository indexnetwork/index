import { useEffect, useId, useRef, useState } from "react";
import { ConfirmButton } from "@/components/settings/SettingsList";
import { accountNeedsReauth, pluginSummaryLine, type IntegrationAccount, type IntegrationConnector, type IntegrationPlugin } from "@/hooks/useIntegrations";

const CAPABILITY_LABELS: Record<string, string> = {
  availability: "availability",
  booking_link: "booking links",
};

function capabilityLabel(id: string): string {
  return CAPABILITY_LABELS[id] ?? id.replace(/_/g, " ");
}

function selectedCapabilitiesLabel(selected: string[]): string {
  if (selected.length === 0) return "none";
  return selected.map(capabilityLabel).join(" · ");
}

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

function CapabilitiesSelector({
  declared,
  selected,
  disabled,
  disabledLabel = "no capabilities mapped yet",
  onChange,
}: {
  declared: string[];
  selected: string[];
  disabled?: boolean;
  disabledLabel?: string;
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const unmapped = disabled || declared.length === 0;

  useEffect(() => {
    if (!open) return;
    function onDoc(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (unmapped) {
    return (
      <div className="ig-cap">
        <button type="button" className="ig-cap-btn" disabled aria-disabled="true">
          {disabledLabel}
        </button>
      </div>
    );
  }

  return (
    <div className="ig-cap" ref={rootRef}>
      <button
        type="button"
        className="ig-cap-btn"
        ref={buttonRef}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((value) => !value)}
      >
        {selectedCapabilitiesLabel(selected)}
      </button>
      {open && (
        <div className="ig-cap-menu" id={menuId} role="group" aria-label="capabilities">
          {declared.map((cap) => {
            const checked = selected.includes(cap);
            const optionId = `${menuId}-${cap}`;
            return (
              <label key={cap} className="ig-cap-option" htmlFor={optionId}>
                <input
                  id={optionId}
                  type="checkbox"
                  checked={checked}
                  onChange={() => {
                    const next = checked ? selected.filter((item) => item !== cap) : [...selected, cap];
                    onChange(next);
                  }}
                />
                <span>{capabilityLabel(cap)}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ConnectionRow({
  account,
  declaredCapabilities,
  highlighted,
  onDisconnect,
  onTest,
  onReauth,
  onSetCapabilities,
  connecting,
  testing,
}: {
  account: IntegrationAccount;
  declaredCapabilities: string[];
  highlighted?: boolean;
  onDisconnect: () => void;
  onTest?: () => void;
  onReauth?: () => void;
  onSetCapabilities: (next: string[]) => void;
  connecting?: boolean;
  testing?: boolean;
}) {
  const showReauth = Boolean(onReauth) && accountNeedsReauth(account);
  const reauthLabel = account.authType === "api_key" ? "update key" : "re-auth";
  const who = account.email || account.name;
  const selected = account.enabledCapabilities ?? (account.availability ? ["availability"] : []);
  return (
    <div className={`ig-connection${highlighted ? " is-highlight" : ""}`}>
      <div className="ig-connection-main">
        <span className="ig-connection-id" title={who}>{who}</span>
        <CapabilitiesSelector
          declared={declaredCapabilities}
          selected={selected}
          onChange={onSetCapabilities}
        />
      </div>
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
  onSetCapabilities,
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
  onSetCapabilities: (account: IntegrationAccount, next: string[]) => void;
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
          highlighted={highlightId === account.id}
          onDisconnect={() => onDisconnect(account)}
          onTest={onTest ? () => onTest(account) : undefined}
          onReauth={connector.connectable && onReauth ? () => onReauth(account) : undefined}
          onSetCapabilities={(next) => onSetCapabilities(account, next)}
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
  onSetCapabilities,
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
  onSetCapabilities: (account: IntegrationAccount, next: string[]) => void;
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
                onSetCapabilities={onSetCapabilities}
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
