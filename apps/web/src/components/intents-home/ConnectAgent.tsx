import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { docsUrl } from "@/app/site/links";
import { useAgents } from "@/contexts/APIContext";
import { agentPrompt } from "@/lib/agent-prompt";
import { settingsPath } from "@/lib/settings-tabs";
import type { Agent, AgentConnection } from "@/services/agents";

/** The read-only message that proves the agent can see the owner's Index. */
const CHECK_PROMPT = "List my Index intents. Make no changes.";

/** Agents the prompt works in, shown under step two. */
const AGENT_LOGOS: { name: string; src: string }[] = [
  { name: "ChatGPT", src: "/connect/ai/chatgpt.svg" },
  { name: "Claude", src: "/connect/ai/claude.svg" },
  { name: "Grok", src: "/connect/ai/grok.svg" },
  { name: "Cursor", src: "/connect/ai/cursor.svg" },
  { name: "Hermes", src: "/site/hermes-logo.png" },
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

/** Copies text; `copied` stays on once it worked, `flash` for a moment after each copy. */
function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  const [flash, setFlash] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setFailed(true);
      return;
    }
    setFailed(false);
    setCopied(true);
    setFlash(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFlash(false), 1500);
  };
  return { copied, flash, failed, copy };
}

type StepState = "todo" | "active" | "waiting" | "done";

/** The round marker beside each step: its number, a spinner while waiting, a tick once done. */
function StepMark({ n, state }: { n: number; state: StepState }) {
  if (state === "done") {
    return (
      <span className="cs-mark done" aria-label="done">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </span>
    );
  }
  if (state === "waiting") return <span className="cs-mark waiting" aria-label="waiting"><span className="cs-spin" aria-hidden /></span>;
  return <span className={`cs-mark ${state}`} aria-hidden>{n}</span>;
}

/** The dialog: copy the prompt, paste it into your agent, check it can see your Index. */
function ConnectDialog({ onClose, load }: {
  onClose: () => void;
  load: () => Promise<{ agents: Agent[]; connections: AgentConnection[] }>;
}) {
  const navigate = useNavigate();
  const prompt = agentPrompt();
  const promptCopy = useCopy(prompt);
  const checkCopy = useCopy(CHECK_PROMPT);
  const [reading, setReading] = useState(false);
  const [arrived, setArrived] = useState<string | null>(null);
  const before = useRef<Set<string> | null>(null);
  const panel = useRef<HTMLDivElement>(null);

  // Remember who was already here, so only a new arrival counts.
  useEffect(() => {
    void load().then((list) => { before.current = idsOf(list); });
  }, [load]);

  // While the dialog is open, look for the new agent every few seconds.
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
  }, [arrived, load]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    panel.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // An agent can arrive without the copy button (the prompt copied by hand), so arrival ticks step one too.
  const one: StepState = promptCopy.copied || arrived ? "done" : "active";
  const two: StepState = arrived ? "done" : promptCopy.copied ? "waiting" : "todo";
  const three: StepState = arrived ? "active" : "todo";

  return (
    <div className="ca-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ca-panel cs-panel" role="dialog" aria-modal="true" aria-labelledby="ca-title" tabIndex={-1} ref={panel}>
        <header className="ca-head">
          <h2 id="ca-title">{arrived ? "agent connected" : "connect your agent"}</h2>
          <button type="button" className="ca-x" aria-label="close" onClick={onClose}>×</button>
        </header>

        <ol className="cs-steps">
          <li className={`cs-step ${one}`}>
            <StepMark n={1} state={one} />
            <div className="cs-body">
              <h3>Copy our prompt for your agent</h3>
              {promptCopy.copied && <p className="cs-text">You copied the prompt.</p>}
              <div className="cs-row">
                <button type="button" className={`wb-btn small${promptCopy.copied ? "" : " primary"}`} onClick={() => void promptCopy.copy()}>
                  {promptCopy.flash ? "copied" : promptCopy.copied ? "copy again" : "copy prompt"}
                </button>
                <button type="button" className="cs-toggle" aria-expanded={reading} aria-controls="cs-prompt" onClick={() => setReading((r) => !r)}>
                  read prompt <span aria-hidden>{reading ? "▴" : "▾"}</span>
                </button>
              </div>
              {promptCopy.failed && <p className="cs-text" role="status">Couldn't copy. Open the prompt and select it to copy it.</p>}
              {reading && <p id="cs-prompt" className="ca-prompt-text">{prompt}</p>}
            </div>
          </li>

          <li className={`cs-step ${two}`}>
            <StepMark n={2} state={two} />
            <div className="cs-body">
              <h3>Paste it into your agent</h3>
              <p className="cs-text">
                {arrived
                  ? <><b>{arrived}</b> signed in and can now act for you on Index.</>
                  : "Open ChatGPT, Claude, or whichever agent you use, paste the prompt and send it. Then follow what it tells you."}
              </p>
              <ul className="cs-logos" aria-label="works with">
                {AGENT_LOGOS.map((logo) => (
                  <li key={logo.name} title={logo.name}><img src={logo.src} alt={logo.name} width={22} height={22} /></li>
                ))}
              </ul>
            </div>
          </li>

          <li className={`cs-step ${three}`}>
            <StepMark n={3} state={three} />
            <div className="cs-body">
              <h3>Check the connection</h3>
              <p className="cs-text">After you sign in, send this to your agent and check it lists your intents.</p>
              <p className="cs-check">{CHECK_PROMPT}</p>
              <div className="cs-row">
                <button type="button" className={`wb-btn small${arrived ? " primary" : ""}`} onClick={() => void checkCopy.copy()}>
                  {checkCopy.flash ? "copied" : "copy check"}
                </button>
              </div>
              {checkCopy.failed && <p className="cs-text" role="status">Couldn't copy. Select the text above to copy it.</p>}
            </div>
          </li>
        </ol>

        <footer className="cs-foot">
          {arrived ? (
            <button type="button" className="cs-link" onClick={() => { onClose(); navigate(settingsPath("agents")); }}>agent settings ›</button>
          ) : (
            <p>prefer to set it up yourself? <a className="cs-link" href={docsUrl("/use/mcp")} target="_blank" rel="noreferrer">follow the steps ›</a></p>
          )}
          {arrived && <button type="button" className="wb-btn primary" onClick={onClose}>done</button>}
        </footer>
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
