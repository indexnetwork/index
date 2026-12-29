import { useMemo, useState } from "react";

import { useConversations } from "@/contexts/APIContext";
import { AGENT_DM_ID } from "@/services/conversation";
import type { NegotiationSummary } from "@/services/negotiations";

export type TheirAgentMode = "context" | "offer";
type Mode = TheirAgentMode;

/** What you can put on the table, in the words the message to your agent uses. */
const OFFERS = [
  { label: "a 20-min call", says: "a 20-minute call" },
  { label: "an intro", says: "an intro to someone I know" },
  { label: "feedback on their work", says: "feedback on their work" },
] as const;

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

/**
 * At the top of a person's pane, the ways to reach the other person's agent: hand it
 * new context or make it an offer. Both go to your own agent for this pair, which
 * carries them into the talk and reopens it when they change things; their agent
 * still decides what reaches its owner.
 */
export default function TheirAgent({ negotiation, name, mode, onMode }: {
  negotiation: NegotiationSummary;
  /** Their full name. */
  name: string;
  /** Which way in is open, picked with the buttons in the pane's header. */
  mode: Mode | null;
  onMode: (mode: Mode | null) => void;
}) {
  const conversations = useConversations();
  const [text, setText] = useState("");
  const [offer, setOffer] = useState<(typeof OFFERS)[number] | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const them = first(name);
  // Your agent's conversation for this pair: the intent's, or the pair's own when no intent of yours is in it.
  const scope = negotiation.intentId ?? `opportunity:${negotiation.opportunityId}`;

  // A new way in starts from an empty form.
  const [shown, setShown] = useState(mode);
  if (mode !== shown) {
    setShown(mode);
    setText("");
    setOffer(null);
    setError(null);
    if (mode) setDone(null);
  }
  const setMode = onMode;

  const send = async () => {
    const note = text.trim();
    const message = mode === "offer" && offer
      ? `For my talk with ${name}: offer them ${offer.says}${note ? `, about ${note}` : ""}.`
      : `New context for my talk with ${name}: ${note}`;
    setSending(true);
    setError(null);
    try {
      await conversations.sendMessage(AGENT_DM_ID, [{ kind: "text", text: message }], { metadata: { intentId: scope } });
      setDone(mode === "offer"
        ? `your agent has the offer. it puts it to ${them}'s agent, which decides whether it reaches ${them}.`
        : `your agent has it. it takes it to ${them}'s agent and reopens the talk if it changes things.`);
      setMode(null);
      setText("");
      setOffer(null);
    } catch {
      setError("couldn't send that. try again.");
    } finally {
      setSending(false);
    }
  };

  const ready = mode === "offer" ? !!offer : !!text.trim();
  if (!mode && !done && !error) return null;

  return (
    <div className="sv-ta">
      {mode && <h4 className="sv-h4">{mode === "context" ? "add context" : "make an offer"} · to {them}&apos;s agent</h4>}

      {(mode === "context" || mode === "offer") && (
        <form className="sv-hp-write" onSubmit={(event) => { event.preventDefault(); if (ready && !sending) void send(); }}>
          {mode === "offer" && (
            <div className="sv-chips one sv-ta-offers">
              {OFFERS.map((item) => (
                <button key={item.label} type="button" className={`sv-chip${offer === item ? " picked" : ""}`} onClick={() => setOffer(offer === item ? null : item)}>
                  {item.label}
                </button>
              ))}
            </div>
          )}
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={2}
            maxLength={1000}
            autoFocus
            placeholder={mode === "offer" ? "about what? (optional)" : `what's new that would change things with ${them}?`}
            aria-label={mode === "offer" ? `what your offer to ${them} is about` : `new context for your talk with ${them}`}
          />
          <div className="sv-hp-hint">
            {mode === "offer"
              ? `${them}'s agent decides whether your offer reaches ${them}.`
              : `your agent takes this to ${them}'s agent. new context can reopen a talk that paused.`}
          </div>
          <div className="sv-actions">
            <button type="submit" className="sv-btn go sm" disabled={!ready || sending}>
              {sending ? "sending…" : mode === "offer" ? "offer" : "send"}
            </button>
            <button type="button" className="sv-link sv-hp-skip" disabled={sending} onClick={() => setMode(null)}>cancel</button>
          </div>
        </form>
      )}

      {done && !mode && <div className="sv-via sv-ta-done">{done}</div>}
      {error && <div className="sv-hp-err">{error}</div>}
    </div>
  );
}

/**
 * The pane header's buttons for someone you're in talks with, where accept
 * and pass sit when it's waiting on you: each opens its form at the top of
 * the summary; pressed again, it closes.
 */
export function TheirAgentActions({ mode, onMode }: {
  mode: Mode | null;
  onMode: (mode: Mode | null) => void;
}) {
  const button = (key: Mode, label: string) => (
    <button type="button" className="sv-btn" aria-pressed={mode === key} onClick={() => onMode(mode === key ? null : key)}>{label}</button>
  );
  return (
    <>
      {button("context", "add context")}
      {button("offer", "offer")}
    </>
  );
}

/** Your newest talk with this person that hasn't ended: what their agent is reached through. */
export function useOpenTalk(userId: string | undefined, negotiations: NegotiationSummary[] | undefined): NegotiationSummary | null {
  return useMemo(() => (negotiations ?? [])
    .filter((n) => n.counterparty.userId === userId && n.outcome === null)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null, [negotiations, userId]);
}
