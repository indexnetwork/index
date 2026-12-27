import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { HERMES_INSTALL_COMMAND, HERMES_INSTALL_URL } from "@/app/site/links";
import { useAgents } from "@/contexts/APIContext";
import { agentPrompt } from "@/lib/agent-prompt";
import { settingsPath } from "@/lib/settings-tabs";
import type { Agent, AgentConnection } from "@/services/agents";

type Choice = "hermes" | "other";

const CHOICES: { key: Choice; name: string; blurb: string }[] = [
  { key: "other", name: "MCP", blurb: "Connect with a prompt" },
  { key: "hermes", name: "Hermes plugin", blurb: "Install directly into Hermes" },
];

/** Reads everything that can act for you: registered agents plus live mcp connections. */
function useLoadAgents() {
  const agents = useAgents();
  return useCallback(async () => {
    const [mine, connections] = await Promise.all([
      agents.list().then((all) => all.filter((agent) => agent.type === "external")).catch(() => [] as Agent[]),
      agents.listConnections().catch(() => [] as AgentConnection[]),
    ]);
    return { agents: mine, connections };
  }, [agents]);
}

function idsOf(list: { agents: Agent[]; connections: AgentConnection[] }) {
  return new Set([...list.agents.map((a) => `a:${a.id}`), ...list.connections.map((c) => `c:${c.clientId}`)]);
}

/** One copyable prompt or install command, with its action underneath. */
function CopyLine({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const button = (
    <button
      type="button"
      className="wb-btn primary small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          setFailed(true);
          return;
        }
        setFailed(false);
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1500);
      }}
    >{copied ? "copied" : label}</button>
  );
  return (
    <div className="ca-copy-block">
      <p className="ca-prompt-text">{text}</p>
      {button}
      <span className="ca-note" role="status">{failed ? "Couldn't copy. Select the text above to copy it." : copied ? "Copied to clipboard." : ""}</span>
    </div>
  );
}

/** How to plug in each kind of agent. */
function Instructions({ choice }: { choice: Choice }) {
  const prompt = agentPrompt();
  switch (choice) {
    case "hermes":
      return (
        <div className="ca-instructions">
          <p className="ca-note">Connect Hermes with the Index plugin.</p>
          <a className="wb-btn small" href={HERMES_INSTALL_URL}>open in hermes</a>
          <p className="ca-note">or install from your terminal</p>
          <CopyLine text={HERMES_INSTALL_COMMAND} label="copy install command" />
          <p className="ca-note">Sign in when Hermes asks.</p>
        </div>
      );
    case "other":
      return (
        <div className="ca-instructions">
          <p className="ca-note">For Claude, ChatGPT, Grok Bot, Cursor, and any MCP-compatible agent.</p>
          <CopyLine text={prompt} label="copy prompt" />
          <p className="ca-note">Paste into your agent. Sign in when asked.</p>
        </div>
      );
  }
}

/** The dialog: pick your agent, follow its steps, and it notices when the agent arrives. */
function ConnectDialog({ onClose, load }: {
  onClose: () => void;
  load: () => Promise<{ agents: Agent[]; connections: AgentConnection[] }>;
}) {
  const navigate = useNavigate();
  const [choice, setChoice] = useState<Choice>("other");
  const [arrived, setArrived] = useState<string | null>(null);
  const before = useRef<Set<string> | null>(null);
  const panel = useRef<HTMLDivElement>(null);

  // Remember who was already here, so only a new arrival counts.
  useEffect(() => {
    void load().then((list) => { before.current = idsOf(list); });
  }, [load]);

  // While the steps are open, look for the new agent every few seconds.
  useEffect(() => {
    if (arrived) return;
    const timer = setInterval(() => {
      void load().then((list) => {
        const seen = before.current;
        if (!seen) return;
        const agent = list.agents.find((a) => !seen.has(`a:${a.id}`));
        const connection = list.connections.find((c) => !seen.has(`c:${c.clientId}`));
        if (agent || connection) setArrived(agent?.name || connection?.name || "your agent");
      });
    }, 3000);
    return () => clearInterval(timer);
  }, [choice, arrived, load]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    panel.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="ca-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ca-panel" role="dialog" aria-modal="true" aria-labelledby="ca-title" tabIndex={-1} ref={panel}>
        <header className="ca-head">
          <h2 id="ca-title">{arrived ? "connected" : "connect your agent"}</h2>
          <button type="button" className="ca-x" aria-label="close" onClick={onClose}>×</button>
        </header>

        {arrived ? (
          <div className="ca-done">
            <div className="ca-done-mark" aria-hidden>✓</div>
            <p><b>{arrived}</b> can now act for you on index.</p>
            <p className="ca-note">choose whether it negotiates for you, and what it hears about, in settings.</p>
            <div className="ca-actions">
              <button type="button" className="wb-btn primary" onClick={() => { onClose(); navigate(settingsPath("agents")); }}>agent settings</button>
              <button type="button" className="wb-btn" onClick={onClose}>done</button>
            </div>
          </div>
        ) : (
          <>
            <p className="ca-lede">Bring the agent you already use to Index.</p>
            <ul className="ca-choices">
              {CHOICES.map((c) => (
                <li key={c.key}>
                  <button
                    type="button"
                    className="ca-choice"
                    id={`ca-choice-${c.key}`}
                    aria-expanded={choice === c.key}
                    aria-controls={`ca-content-${c.key}`}
                    onClick={() => setChoice(c.key)}
                  >
                    <span className="ca-choice-text">
                      <span className="ca-choice-name">{c.name}</span>
                      {choice !== c.key && <span className="ca-choice-blurb">{c.blurb}</span>}
                    </span>
                    <span className="ca-choice-go" aria-hidden>{choice === c.key ? "−" : "+"}</span>
                  </button>
                  <div id={`ca-content-${c.key}`} role="region" aria-labelledby={`ca-choice-${c.key}`} hidden={choice !== c.key}>
                    {choice === c.key && <Instructions choice={c.key} />}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

/** "not now" on Home's agent note keeps it away this long. */
const NOTE_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const NOTE_SNOOZE_KEY = "index:home-agent-note-snoozed";

function snoozedUntil(): number {
  try {
    return Number(localStorage.getItem(NOTE_SNOOZE_KEY)) || 0;
  } catch {
    return 0;
  }
}

/**
 * The low discovery balance note. Built, not shown yet: flip this on to show it.
 * Until there is a balance, "low" means most of this month's cap is spent.
 */
const SHOW_BALANCE_NOTE = false;
/** Share of the budget spent at which the balance reads as low. */
const LOW_BALANCE_AT = 0.8;

/** Whether the discovery budget is running low; null while unknown or when the note is off. */
function useLowBalance(): boolean | null {
  const agents = useAgents();
  const [low, setLow] = useState<boolean | null>(null);
  useEffect(() => {
    if (!SHOW_BALANCE_NOTE) return;
    let live = true;
    void agents.budget()
      .then((budget) => {
        if (live) setLow(budget.enabled && budget.monthlyCents > 0 && budget.spentCents >= budget.monthlyCents * LOW_BALANCE_AT);
      })
      .catch(() => { if (live) setLow(false); });
    return () => { live = false; };
  }, [agents]);
  return low;
}

/**
 * Home's note, one at a time: first "you're working without your own agent",
 * until one connects or "not now" puts it away for a week; then, in the same
 * spot, the low discovery balance note.
 */
export function HomeAgentNote() {
  const load = useLoadAgents();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [snoozed, setSnoozed] = useState(() => snoozedUntil() > Date.now());
  const low = useLowBalance();

  const check = useCallback(() => {
    void load().then((list) => setConnected(list.agents.length + list.connections.length > 0));
  }, [load]);

  useEffect(() => { check(); }, [check]);

  const notNow = () => {
    try { localStorage.setItem(NOTE_SNOOZE_KEY, String(Date.now() + NOTE_SNOOZE_MS)); } catch { /* still hides for this visit */ }
    setSnoozed(true);
  };

  // Still checking, connected, or put away: nothing to say (the dialog stays until it closes).
  const show = connected === false && !snoozed;
  // Only once the agent note is out of the way, and never while it's still being checked.
  const showBalance = !show && connected !== null && low === true;
  if (!show && !open && !showBalance) return null;

  return (
    <>
      {show && (
        <div className="sv-note" role="note">
          <p className="sv-note-t">you're working without your own agent.</p>
          <p>
            connect claude, chatgpt, grok or cursor and it can write your intents, hear about new people as they show up, and tidy things each morning.{" "}
            <button type="button" className="sv-note-go" onClick={() => setOpen(true)}>connect ›</button>
            <span className="sv-note-sep" aria-hidden> · </span>
            <button type="button" className="sv-note-later" onClick={notNow}>not now</button>
          </p>
        </div>
      )}
      {showBalance && (
        <div className="sv-note" role="note">
          <p className="sv-note-t">the discovery balance is getting low.</p>
          <p>
            i'm going after the strongest matches first so it lasts.{" "}
            {/* No top-up exists yet; agent settings is where it will live. */}
            <button type="button" className="sv-note-go" onClick={() => navigate(settingsPath("agents"))}>top up ›</button>
          </p>
        </div>
      )}
      {open && <ConnectDialog load={load} onClose={() => { setOpen(false); check(); }} />}
    </>
  );
}

/** Above the sidebar's menu: "connect your agent". */
export default function ConnectAgent() {
  const load = useLoadAgents();
  const [open, setOpen] = useState(false);

  return (
    <>
      <button type="button" className="ca-strip" onClick={() => setOpen(true)}>
        <span className="ca-strip-label">connect your agent</span>
        <span className="ca-strip-go" aria-hidden>›</span>
      </button>
      {open && <ConnectDialog load={load} onClose={() => setOpen(false)} />}
    </>
  );
}
