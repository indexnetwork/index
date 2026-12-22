import { useEffect, useRef, useState } from "react";

import { grokSeatPrompt } from "@/lib/agent-prompt";
import { isMcpSeatAgent, type Agent, type AgentConnection } from "@/services/agents";

const POLL_MS = 4000;

/**
 * The tray that turns the owner's Grok Bot into their negotiator: one prompt
 * to paste, then two checks that tick as Grok signs in and takes the seat.
 */
export function GrokSetup({
  agents,
  connections,
  refresh,
  onDone,
  onCancel,
}: {
  agents: Agent[];
  connections: AgentConnection[];
  /** Re-read agents and connections; called on a timer while the tray is open. */
  refresh: () => Promise<void>;
  onDone: (agent: Agent) => void;
  onCancel: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const prompt = grokSeatPrompt();

  // Grok Bot signs in through Cursor's OAuth client, so its connection is named
  // "Cursor", not "Grok". Count any connection active since this tray opened.
  const [openedAt] = useState(() => Date.now() - 60_000);
  const signedIn = connections.some((connection) =>
    /grok/i.test(connection.name ?? "") || new Date(connection.lastActiveAt).getTime() >= openedAt);
  const seated = agents.find((agent) => isMcpSeatAgent(agent) && agent.handleNegotiations) ?? null;

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (seated) {
      onDone(seated);
      return;
    }
    const poll = setInterval(() => { void refresh().catch(() => {}); }, POLL_MS);
    return () => clearInterval(poll);
  }, [seated, refresh, onDone]);

  const copy = () => {
    navigator.clipboard?.writeText(prompt).catch(() => {});
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  const step = (done: boolean, waiting: boolean, label: string) => (
    <span style={{ color: done ? "#000" : "#8a8578" }}>
      <span aria-hidden="true" style={{ display: "inline-block", width: 16, color: done ? "#1f7a3a" : "#8a8578" }}>{done ? "✓" : waiting ? "◌" : "·"}</span>
      {label}
    </span>
  );

  return (
    <div style={{ borderTop: "1px solid #e6e6e6", padding: "12px 14px 14px", display: "grid", gap: 10 }}>
      <p className="ag-tray-note">paste this into your grok bot&apos;s chat. index keeps speaking for you until grok is ready.</p>
      <div style={{ display: "flex", gap: 10, alignItems: "flex-start", background: "#fff", border: "1px solid #000", padding: "10px 12px" }}>
        <span style={{ flex: 1, minWidth: 0, font: "400 11.5px/1.5 'JetBrains Mono', ui-monospace, monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{prompt}</span>
        <button type="button" className="pl-plain-btn ag-link" onClick={copy}>{copied ? "copied" : "copy"}</button>
      </div>
      <div role="status" aria-live="polite" style={{ display: "grid", gap: 6, font: "400 11.5px 'JetBrains Mono', ui-monospace, monospace" }}>
        {step(signedIn, !signedIn, "grok signs in to index")}
        {step(Boolean(seated), signedIn && !seated, "grok sets up its routine and takes your seat")}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, font: "400 11px 'JetBrains Mono', ui-monospace, monospace", color: "#8a8578" }}>
        <span>this updates by itself</span>
        <button type="button" className="pl-plain-btn ag-link" onClick={onCancel}>cancel</button>
      </div>
    </div>
  );
}
