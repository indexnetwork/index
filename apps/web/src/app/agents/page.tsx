import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, useNavigate } from 'react-router';

import { MyAgentAvatar } from '@/components/workbench/agent-avatar';
import { Stage, Window } from '@/components/workbench/Workbench';
import { useAgents } from '@/contexts/APIContext';
import { useAuthContext } from '@/contexts/AuthContext';
import { useNotifications } from '@/contexts/NotificationContext';
import { isMcpSeatAgent, seatHostOf, type Agent, type AgentConnection } from '@/services/agents';
import { AddYourAgent } from "@/components/AddYourAgent";
import { EmptyState } from "@/components/ui/EmptyState";
import { log } from "@/lib/logger";
import { useCompact } from "@/hooks/useCompact";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import { useBack } from "@/hooks/useBack";
import "@/styles/plain.css";
import { Placeholder } from "@/components/ui/Placeholder";
import { shortDay } from "@/lib/short-day";
import { settingsPath } from "@/lib/settings-tabs";
import { SeatSetup } from "./SeatSetup";

const logger = log.page.from("agents");

function NegotiatorMark() {
  return <span title="speaks for you" style={{ flex: "0 0 auto", fontSize: 13, lineHeight: 1, color: "#ff8a00", fontWeight: 700 }}>*</span>;
}

function LineButton({ children, onClick, disabled, primary, "aria-busy": busy }: { children: ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean; "aria-busy"?: boolean }) {
  // Grey outline .wb-btn; `primary` is the orange one for the screen's single main action.
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-busy={busy} className={primary ? "wb-btn primary" : "wb-btn"} style={{
      cursor: disabled ? "default" : "pointer",
    }}>{children}</button>
  );
}

function BandHead({ label }: { label: string }) {
  return <h2 className="st-h">{label}</h2>;
}
function CopyId({ id, label }: { id: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={copied ? "copied" : id}
      aria-label="copy agent id"
      className="pl-plain-btn st-copy"
      onClick={(e) => {
        e.stopPropagation();
        const write = navigator.clipboard?.writeText(id);
        if (!write) return;
        write.then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }).catch(() => {});
      }}>
      {copied ? "copied" : label ?? `${id.slice(0, 8)}…`}
    </button>
  );
}

function RosterRow({
  name, badge, detail, aside, last, onClick, expanded, onToggle,
}: {
  name: string;
  badge?: ReactNode;
  detail: string;
  aside?: ReactNode;
  last?: boolean;
  onClick?: () => void;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const opens = !!(onClick || onToggle);
  // Like every settings list: the name over its detail line, then what you can do on the right.
  const row: React.CSSProperties = {
    display: "flex", alignItems: "center", gap: 12, width: "100%", boxSizing: "border-box",
    margin: 0, padding: "14px 0", textAlign: "left", borderRadius: 0,
    border: "none", background: "transparent",
    cursor: opens ? "pointer" : "default",
    font: "inherit", color: "inherit",
  };
  const body = (
    <>
      <span className="st-item-text">
        <span className="st-item-head">
          <span className="st-name">{name}</span>
          {badge}
        </span>
        <span className="st-detail">{detail}</span>
      </span>
      {onToggle ? (
        // A text toggle, not a box: it opens the agent's tray under the row.
        <span className="ag-link" aria-hidden="true">settings {expanded ? "▴" : "▾"}</span>
      ) : aside != null && aside !== "" && (
        <span style={{ flex: "none", display: "flex", alignItems: "center", fontSize: 12, color: "var(--ink-3)" }}>{aside}</span>
      )}
    </>
  );
  const line: React.CSSProperties = { borderBottom: last || expanded ? "none" : "1px solid #e6e6e6" };
  if (onToggle) {
    return (
      <div style={line}>
        <div onClick={onToggle} role="button" tabIndex={0} aria-expanded={!!expanded} aria-label={`${name} settings`} onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); }
        }} style={row}>{body}</div>
      </div>
    );
  }
  if (!onClick) return <div style={line}><div style={row}>{body}</div></div>;
  return <div style={line}><button type="button" className="pl-plain-btn" onClick={onClick} style={row}>{body}</button></div>;
}

/** Remove as red text: the first click arms it, the second removes. */
function RemoveLink({ label, onConfirm, disabled }: { label: string; onConfirm: () => void; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);
  return (
    <button
      type="button"
      className="pl-plain-btn ag-link ag-danger"
      disabled={disabled}
      onBlur={() => setArmed(false)}
      onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}
    >{armed ? "click again to remove" : label}</button>
  );
}

/** What opens under an agent's row: its settings, then its id and remove. */
function AgentTray({ last, id, children, onRemove, disabled }: { last: boolean; id?: string; children?: ReactNode; onRemove: () => void; disabled?: boolean }) {
  return (
    <div style={{ padding: "0 0 12px", borderBottom: last ? "none" : "1px solid #e6e6e6" }}>
      <div className="ag-tray">
        {children}
        <div className="ag-tray-foot">
          {id ? <span>id {id.slice(0, 13)}… <CopyId id={id} label="copy" /></span> : <span />}
          <RemoveLink label="remove this agent" onConfirm={onRemove} disabled={disabled} />
        </div>
      </div>
    </div>
  );
}

function OptionToggle({ on, title, blurb, onClick }: { on: boolean; title: string; blurb: string; onClick: () => void }) {
  return (
    <label className="ag-opt">
      <input type="checkbox" checked={on} onChange={onClick} />
      <span className="ag-opt-text">
        <b>{title}</b>
        <small>{blurb}</small>
      </span>
    </label>
  );
}

/** `embedded`: drawn inside Settings' "agents" tab, without its own head or window. */
export default function AgentsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const navigate = useNavigate();
  const compact = useCompact();
  // On a phone, agents open from the "you" menu, so the box goes back.
  const back = useBack("/");
  const plain = useInAppFrame();
  const { isAuthenticated, isLoading: authLoading } = useAuthContext();
  const agentsService = useAgents();
  const { success, error } = useNotifications();

  const [agents, setAgents] = useState<Agent[]>([]);
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [creating, setCreating] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [newAgentName, setNewAgentName] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [seatSetup, setSeatSetup] = useState<'grok' | 'dots' | null>(null);

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      navigate('/');
    }
  }, [authLoading, isAuthenticated, navigate]);

  useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;
    agentsService.list()
      .then((result) => {
        if (!cancelled) {
          setAgents(result);
          setLoadFailed(false);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          logger.error('Failed to load agents', { error: err });
          setLoadFailed(true);
          setLoading(false);
        }
      });
    // A failed read only hides the MCP rows; the roster still loads.
    agentsService.listConnections()
      .then((result) => { if (!cancelled) setConnections(result); })
      .catch((err) => { logger.error('Failed to load agent connections', { error: err }); });
    return () => { cancelled = true; };
  }, [agentsService, isAuthenticated, reloadKey]);

  const personalAgents = useMemo(
    () => agents.filter((agent) => agent.type === 'external'),
    [agents],
  );
  const selectedNegotiator = useMemo(
    () => personalAgents.find((agent) => agent.handleNegotiations) ?? null,
    [personalAgents],
  );

  async function refreshAgents() {
    setAgents(await agentsService.list());
  }

  const refreshForSeat = useCallback(async () => {
    const [nextAgents, nextConnections] = await Promise.all([agentsService.list(), agentsService.listConnections()]);
    setAgents(nextAgents);
    setConnections(nextConnections);
  }, [agentsService]);

  const finishSeatSetup = useCallback((agent: Agent) => {
    setSeatSetup(null);
    setPicking(false);
    success(`${agent.name} speaks for you`);
  }, [success]);

  const agentDetail = (agent: Agent) => !isMcpSeatAgent(agent)
    ? "registered manually"
    : agent.handleNegotiations ? "connected over mcp · took your seat itself" : "connected over mcp";
  // Once Grok or a Dot is linked, its own row switches back to it; a second
  // "set up" row would only send them through setup again.
  const linkedHosts = new Set(personalAgents.map(seatHostOf));
  const seatHosts = ([
    { host: 'grok', name: 'Grok', detail: 'your own grok bot · needs a grok plan' },
    { host: 'dots', name: 'Dots', detail: 'your own chatgpt dot' },
  ] as const).filter(({ host }) => !linkedHosts.has(host));

  async function handleRevokeConnection(connection: AgentConnection) {
    try {
      await agentsService.revokeConnection(connection.clientId);
      setConnections((current) => current.filter((item) => item.clientId !== connection.clientId));
      success(`${connection.name || 'agent'} disconnected`);
    } catch (err) {
      error('Failed to disconnect agent', err instanceof Error ? err.message : undefined);
    }
  }

  async function handleCreateAgent() {
    if (!newAgentName.trim()) return;
    setCreating(true);
    try {
      await agentsService.create(newAgentName.trim());
      setNewAgentName('');
      setRegisterOpen(false);
      await refreshAgents();
      success('agent created');
    } catch (err) {
      error('Failed to create agent', err instanceof Error ? err.message : undefined);
    } finally {
      setCreating(false);
    }
  }

  async function handleSelectNegotiator(agent: Agent | null) {
    if (!agent) {
      if (!selectedNegotiator) { setPicking(false); return; }
    } else if (selectedNegotiator?.id === agent.id) {
      setPicking(false);
      return;
    }
    const target = agent ?? selectedNegotiator;
    if (!target) return;
    setSelecting(true);
    try {
      await agentsService.update(target.id, { handleNegotiations: agent !== null });
      await refreshAgents();
      setPicking(false);
      success(agent ? `${agent.name} handles negotiations` : 'Index Negotiator handles negotiations');
    } catch (err) {
      error('Failed to set the negotiator', err instanceof Error ? err.message : undefined);
    } finally {
      setSelecting(false);
    }
  }

  async function handleDeleteAgent(agent: Agent) {
    try {
      if (agent.handleNegotiations) {
        await agentsService.update(agent.id, { handleNegotiations: false });
      }
      await agentsService.delete(agent.id);
      if (expanded === agent.id) setExpanded(null);
      await refreshAgents();
      success('agent deleted');
    } catch (err) {
      error('Failed to delete agent', err instanceof Error ? err.message : undefined);
    }
  }

  async function toggleSetting(agent: Agent, key: "notifyOnOpportunity") {
    const next = !agent[key];
    setAgents((list) => list.map((item) => item.id === agent.id ? { ...item, [key]: next } : item));
    try {
      await agentsService.update(agent.id, { [key]: next });
    } catch (err) {
      error('Failed to save setting', err instanceof Error ? err.message : undefined);
      await refreshAgents();
    }
  }

  if (authLoading || !isAuthenticated) {
    return (
      <Placeholder.Window rows={3} label="loading your agents" style={{ padding: 24 }} />
    );
  }

  const kind = selectedNegotiator ? agentDetail(selectedNegotiator) : "hosted by index";

  const content = (
    <>
          {loading ? (
            <Placeholder.Window rows={3} label="loading your agents" style={{ padding: 28 }} />
          ) : loadFailed ? (
            <EmptyState
              tone="error"
              style={{ padding: 28 }}
              message="couldn't load your agents."
              action={{ label: "try again", onClick: () => { setLoading(true); setReloadKey((k) => k + 1); } }}
            />
          ) : (
            <>
              <section className="ag-panel">
              <BandHead label="which agent speaks for you" />
              <p className="st-note">
                one agent speaks for you in the network. index takes over if it&apos;s offline.
              </p>
              <div>
                {/* The whole row opens the picker, like an agent's row opens its settings. */}
                <div
                  className="ag-head-row"
                  role="button"
                  tabIndex={0}
                  aria-expanded={picking}
                  aria-label="change which agent speaks for you"
                  onClick={() => { if (!selecting) setPicking((open) => !open); }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || selecting) return;
                    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setPicking((open) => !open); }
                  }}
                >
                  <MyAgentAvatar size={48} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="st-name">{selectedNegotiator?.name || "Index"}</div>
                    <div className="st-detail" style={{ marginTop: 3 }}>{kind}</div>
                  </div>
                  <span className="ag-link" aria-hidden="true">change {picking ? "▴" : "▾"}</span>
                </div>
                {/* The same tray as an agent's settings: one agent per line, like a radio. */}
                {picking && (
                  <div className="ag-tray ag-pick" role="radiogroup" aria-label="which agent speaks for you">
                    {[
                      { key: "index", name: "Index", detail: "hosted by index · always on", agent: null as Agent | null },
                      ...personalAgents.map((agent) => ({ key: agent.id, name: agent.name, detail: agentDetail(agent), agent })),
                    ].map((option) => {
                      const on = option.agent ? selectedNegotiator?.id === option.agent.id : selectedNegotiator === null;
                      return (
                        <button
                          key={option.key}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          className="pl-plain-btn ag-pick-line"
                          disabled={selecting}
                          onClick={() => void handleSelectNegotiator(option.agent)}
                        >
                          <span className="ag-radio" aria-hidden="true" />
                          <span className="ag-pick-text">
                            <span className="st-name">{option.name}</span>
                            <span className="st-detail">{option.detail}</span>
                          </span>
                          <span className="ag-pick-state">{on ? "speaks for you" : "switch ›"}</span>
                        </button>
                      );
                    })}
                    {seatHosts.map(({ host, name, detail }) => (
                      <Fragment key={host}>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={false}
                          aria-expanded={seatSetup === host}
                          className="pl-plain-btn ag-pick-line"
                          disabled={selecting}
                          onClick={() => setSeatSetup((open) => (open === host ? null : host))}
                        >
                          <span className="ag-radio" aria-hidden="true" />
                          <span className="ag-pick-text">
                            <span className="st-name">{name}</span>
                            <span className="st-detail">{detail}</span>
                          </span>
                          <span className="ag-pick-state">{seatSetup === host ? "setting up ▴" : "set up ›"}</span>
                        </button>
                        {seatSetup === host && (
                          <SeatSetup
                            host={host}
                            agents={agents}
                            connections={connections}
                            refresh={refreshForSeat}
                            onDone={finishSeatSetup}
                            onCancel={() => setSeatSetup(null)}
                          />
                        )}
                      </Fragment>
                    ))}
                    {personalAgents.length === 0 && !seatSetup && <p className="ag-tray-note">add your own agent below and it can speak for you here.</p>}
                  </div>
                )}
              </div>
              </section>

              <section className="ag-panel">
              <BandHead label="connected agents" />
              <p className="st-note">
                everything that can act for you, from any device.
              </p>
              <div className="ag-roster">
                <RosterRow name="Index" badge={!selectedNegotiator ? <NegotiatorMark /> : null} detail="hosted by index" aside="always on" last={personalAgents.length === 0 && connections.length === 0} />
                {personalAgents.map((agent, i) => {
                  const open = expanded === agent.id;
                  const last = i === personalAgents.length - 1 && connections.length === 0;
                  return (
                    <div key={agent.id}>
                      <RosterRow
                        last={last}
                        expanded={open}
                        onToggle={() => setExpanded((id) => id === agent.id ? null : agent.id)}
                        name={agent.name}
                        badge={selectedNegotiator?.id === agent.id ? <NegotiatorMark /> : null}
                        detail={agentDetail(agent)}
                      />
                      {open && (
                        <AgentTray last={last} id={agent.id} disabled={selecting} onRemove={() => void handleDeleteAgent(agent)}>
                          <OptionToggle on={agent.notifyOnOpportunity} onClick={() => void toggleSetting(agent, "notifyOnOpportunity")} title="connection updates" blurb="tells this agent when an opportunity is accepted or someone reaches out." />
                        </AgentTray>
                      )}
                    </div>
                  );
                })}
                {connections.map((connection, i) => {
                  const key = `mcp:${connection.clientId}`;
                  const open = expanded === key;
                  const last = i === connections.length - 1;
                  return (
                    <div key={connection.clientId}>
                      <RosterRow
                        last={last}
                        expanded={open}
                        onToggle={() => setExpanded((id) => id === key ? null : key)}
                        name={connection.name || "mcp agent"}
                        detail={`connected over mcp · active ${shortDay(connection.lastActiveAt, "unknown")}`}
                      />
                      {open && <AgentTray last={last} onRemove={() => void handleRevokeConnection(connection)} />}
                    </div>
                  );
                })}
              </div>
              </section>
              <section className="ag-panel">
                <AddYourAgent
                  linkToPage={false}
                  onRegister={() => setRegisterOpen(true)}
                  registerForm={registerOpen ? (
                    <div style={{ display: "grid", gap: 10, padding: "14px 0", borderTop: "1px solid #e6e6e6" }}>
                      <label style={{ display: "block", maxWidth: 420 }}>
                        <span className="st-label">name your agent<span className="st-req">*</span></span>
                        <span className="st-well">
                        <input
                          autoFocus
                          value={newAgentName}
                          disabled={creating}
                          placeholder="agent name"
                          onChange={(e) => setNewAgentName(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") void handleCreateAgent(); }}
                        />
                        </span>
                      </label>
                      <div style={{ display: "flex", gap: 8 }}>
                        <LineButton aria-busy={creating} primary disabled={creating || !newAgentName.trim()} onClick={() => void handleCreateAgent()}>{creating ? "creating" : "create"}</LineButton>
                        <LineButton disabled={creating} onClick={() => { setRegisterOpen(false); setNewAgentName(""); }}>cancel</LineButton>
                      </div>
                    </div>
                  ) : undefined}
                />
              </section>
            </>
          )}
    </>
  );

  if (embedded) return <div className="pl-agents">{content}</div>;

  // Signed in on desktop, agents live in Settings as their own tab.
  if (plain) return <Navigate to={settingsPath("agents")} replace />;

  return (
    <Stage width={860} height="min(880px, calc(100vh - 96px))">
      <Window title="agents" onClose={compact ? back : () => navigate('/')} style={{ height: '100%' }}>
        <div className="mac-scroll" style={{ flex: 1, overflowY: 'auto', padding: compact ? '14px 16px 22px' : '18px 24px 22px' }}>
          <div className="pl-agents">{content}</div>
        </div>
      </Window>
    </Stage>
  );
}

export const Component = AgentsPage;
