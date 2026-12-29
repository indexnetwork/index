import { useMemo, useState } from "react";
import { Link } from "react-router";

import SuggestContact from "@/components/intents-home/SuggestContact";
import { useConversations } from "@/contexts/APIContext";
import { AGENT_DM_ID } from "@/services/conversation";
import type { NegotiationSummary } from "@/services/negotiations";
import { createIntroducerService } from "@/services/introducer";
import { useAuthenticatedAPI } from "@/lib/api";

type Mode = "context" | "offer" | "suggest";

/** What you can put on the table, in the words the message to your agent uses. */
const OFFERS = [
  { label: "a 20-min call", says: "a 20-minute call" },
  { label: "an intro", says: "an intro to someone I know" },
  { label: "feedback on their work", says: "feedback on their work" },
] as const;

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

/**
 * In the side pane, under a paused talk's agent log, the ways to reach the other person's agent: hand it
 * new context, make it an offer, or point it to someone else. Context and
 * offers go to your own agent for this pair, which carries them into the talk
 * and reopens it when they change things; their agent still decides what
 * reaches its owner. "Not me, but…" pairs one of your people with their intent.
 */
export default function TheirAgent({ negotiation, name }: {
  negotiation: NegotiationSummary;
  /** Their full name. */
  name: string;
}) {
  const conversations = useConversations();
  const api = useAuthenticatedAPI();
  const introducer = useMemo(() => createIntroducerService(api), [api]);
  const [mode, setMode] = useState<Mode | null>(null);
  const [text, setText] = useState("");
  const [offer, setOffer] = useState<(typeof OFFERS)[number] | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [added, setAdded] = useState(false);
  const them = first(name);
  // Your agent's conversation for this pair: the intent's, or the pair's own when no intent of yours is in it.
  const scope = negotiation.intentId ?? `opportunity:${negotiation.opportunityId}`;
  const theirIntentId = negotiation.counterparty.intentId;

  const pick = (next: Mode) => {
    setMode(mode === next ? null : next);
    setText("");
    setOffer(null);
    setError(null);
  };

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

  return (
    <div className="sv-ta">
      <h4 className="sv-h4">talk to {them}&apos;s agent</h4>
      <div className="sv-chips one">
        <button type="button" className={`sv-chip ghost${mode === "context" ? " picked" : ""}`} onClick={() => pick("context")}>add context</button>
        <button type="button" className={`sv-chip ghost${mode === "offer" ? " picked" : ""}`} onClick={() => pick("offer")}>make an offer</button>
        {theirIntentId && (
          <button type="button" className={`sv-chip ghost${mode === "suggest" ? " picked" : ""}`} onClick={() => pick("suggest")}>not me, but…</button>
        )}
      </div>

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

      {mode === "suggest" && theirIntentId && (
        <SuggestContact
          forName={them}
          search={(q) => introducer.helpContacts(q, theirIntentId)}
          onPick={async (contact) => {
            await introducer.suggest(theirIntentId, contact.id);
            setAdded(true);
          }}
          onIntroduce={async (member, context) => {
            const sent = await introducer.introduceMember(theirIntentId, member.id, context);
            return sent.dryRun ? "test" as const : sent.outcome;
          }}
        />
      )}

      {added && mode === "suggest" && (
        <div className="sv-via sv-ta-done">added to <Link to="/introduce">introduce ›</Link>, with an intro to write there.</div>
      )}
      {done && !mode && <div className="sv-via sv-ta-done">{done}</div>}
      {error && <div className="sv-hp-err">{error}</div>}
    </div>
  );
}
