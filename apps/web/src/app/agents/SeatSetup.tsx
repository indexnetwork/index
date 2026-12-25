import { useEffect, useRef, useState } from "react";

import { seatPrompt } from "@/lib/agent-prompt";
import { seatHostOf, type Agent, type AgentConnection } from "@/services/agents";

const POLL_MS = 4000;

const HOSTS = {
  grok: {
    label: "grok",
    where: "your grok bot's chat",
    // Grok Bot signs in through Cursor's OAuth client, so its connection is named "Cursor".
    connection: /grok|cursor/i,
    seatStep: "grok sets up its routine and takes your seat",
  },
  dots: {
    label: "dots",
    where: "a chat with your dot",
    connection: /chatgpt|openai/i,
    seatStep: "your dot sets up its task and takes your seat",
  },
} as const;

/**
 * The tray that turns the owner's Grok Bot or ChatGPT Dot into their
 * negotiator: one prompt to paste, then two checks that tick as it signs in
 * and takes the seat.
 */
export function SeatSetup({
  host,
  agents,
  connections,
  refresh,
  onDone,
  onCancel,
}: {
  host: "grok" | "dots";
  agents: Agent[];
  connections: AgentConnection[];
  /** Re-read agents and connections; called on a timer while the tray is open. */
  refresh: () => Promise<void>;
  onDone: (agent: Agent) => void;
  onCancel: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const copy_ = HOSTS[host];
  const prompt = seatPrompt(host);

  // Connection names aren't reliable (Grok signs in as "Cursor"), so also
  // count any connection active since this tray opened.
  const [openedAt] = useState(() => Date.now() - 60_000);
  const signedIn = connections.some((connection) =>
    copy_.connection.test(connection.name ?? "") || new Date(connection.lastActiveAt).getTime() >= openedAt);
  const seated = agents.find((agent) => seatHostOf(agent) === host && agent.handleNegotiations) ?? null;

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
      <p className="ag-tray-note">paste this into {copy_.where}. index keeps speaking for you until {copy_.label} is ready.</p>
      <div style={{ display: "flex", gap: 10, alignItems: "flex-start", background: "#fff", border: "1px solid #000", padding: "10px 12px" }}>
        <span style={{ flex: 1, minWidth: 0, font: "400 11.5px/1.5 'JetBrains Mono', ui-monospace, monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{prompt}</span>
        <button type="button" className="pl-plain-btn ag-link" onClick={copy}>{copied ? "copied" : "copy"}</button>
      </div>
      <div role="status" aria-live="polite" style={{ display: "grid", gap: 6, font: "400 11.5px 'JetBrains Mono', ui-monospace, monospace" }}>
        {step(signedIn, !signedIn, `${copy_.label} signs in to index`)}
        {step(Boolean(seated), signedIn && !seated, copy_.seatStep)}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, font: "400 11px 'JetBrains Mono', ui-monospace, monospace", color: "#8a8578" }}>
        <span>this updates by itself</span>
        <button type="button" className="pl-plain-btn ag-link" onClick={onCancel}>cancel</button>
      </div>
    </div>
  );
}
