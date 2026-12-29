import { useEffect, useRef, useState } from 'preact/hooks';

import { callTool, tellModel } from '../bridge';
import { Avatar, ago, firstName, useUndo, type Person } from '../ui';

export type Opportunity = {
  id: string;
  url?: string;
  status: string;
  viewerCommitted?: boolean;
  peerChat?: { url?: string } | null;
  priorOpportunity?: { status: string } | null;
  headline?: string;
  peer: Person & { url?: string; emailVerified?: boolean };
  createdAt?: string;
};

type Decision = 'accepted' | 'rejected';

/** The agents' newest move in one negotiation (open_index `moves`, by opportunity id). */
export type Move = { own: boolean; action: 'propose' | 'counter' | 'accept' | 'decline'; message: string; at: string };
export type Moves = Record<string, Move>;

/** Pleasantries say nothing about the deal, so the line skips them (web's live wire). */
const PLEASANTRY = /^(thank you|thanks|hi|hello|hey|great|glad|appreciate|happy to hear)\b/i;
function gist(message: string): string {
  const text = message.trim().replace(/\s+/g, ' ');
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'“])/).filter(Boolean);
  return sentences.find((sentence) => !PLEASANTRY.test(sentence)) ?? sentences[0] ?? text;
}
const THEIR_VERB = { propose: 'wrote', counter: 'replied', accept: 'agreed', decline: 'passed' } as const;
const OWN_VERB = { propose: 'wrote to', counter: 'replied to', accept: 'agreed with', decline: 'passed on' } as const;

/** "Liz's agent replied: …" or "your agent replied to Liz's agent: …", as web home says it. */
export function moveLine(o: Opportunity, move: Move): string {
  const first = firstName(o.peer.name || 'them');
  const who = move.own ? `your agent ${OWN_VERB[move.action]} ${first}'s agent` : `${first}'s agent ${THEIR_VERB[move.action]}`;
  return `${who}: ${gist(move.message)}`;
}

/**
 * Who your agent is talking with: one row per person, under their newest
 * move across every match with them, newest first; people with no move yet
 * keep their order, last.
 */
export function talkingPeople(list: Opportunity[], moves: Moves): Opportunity[] {
  const at = (o: Opportunity) => { const m = moves[o.id]; return m ? Date.parse(m.at) : 0; };
  const best = new Map<string, Opportunity>();
  for (const o of list) {
    const key = o.peer.userId || o.id;
    const held = best.get(key);
    if (!held || at(o) > at(held)) best.set(key, o);
  }
  return [...best.values()].sort((a, b) => at(b) - at(a));
}

/** Waiting on the owner: the only state where accept and pass show. */
// Agents agreed and you haven't answered. A chat you already have with them answers nothing.
export const awaiting = (o: Opportunity) => o.status === 'pending' && !o.viewerCommitted;

export function stateOf(o: Opportunity, decided?: Decision): { label: string; tone: string } {
  if (decided === 'accepted' || (o.peerChat && !awaiting(o)) || (o.status === 'pending' && o.viewerCommitted)) return { label: 'chat open', tone: 'live' };
  if (decided === 'rejected' || o.status === 'rejected') return { label: 'passed', tone: '' };
  if (o.status === 'negotiating') return { label: 'agents talking', tone: 'talks' };
  if (o.status === 'accepted') return { label: 'connected', tone: 'live' };
  if (o.status === 'expired') return { label: 'expired', tone: '' };
  return { label: 'agents agreed', tone: 'wait' };
}

/**
 * Accept and pass, the owner's own taps. Accepting is one yes that opens the
 * chat at once; a pass waits a few seconds behind "undo" before it is sent.
 * One instance per screen, shared by the list and the pane.
 */
export function useDecisions() {
  const [decided, setDecided] = useState<Record<string, Decision>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const { later, toast } = useUndo();
  const forget = (id: string) => setDecided(({ [id]: _, ...rest }) => rest);

  const decide = (o: Opportunity, action: Decision) => {
    setError('');
    const name = o.peer.name || 'them';
    if (action === 'accepted') {
      setBusy(o.id);
      callTool('accept_opportunity', { opportunityId: o.id })
        .then((done) => {
          setDecided((d) => ({ ...d, [o.id]: 'accepted' }));
          if (typeof done.chatUrl === 'string') o.peerChat = { url: done.chatUrl };
          void tellModel(`The owner accepted the match with ${name} (opportunity ${o.id}). Their chat is open.`);
        })
        .catch((failure: Error) => setError(failure.message))
        .finally(() => setBusy(null));
      return;
    }
    setDecided((d) => ({ ...d, [o.id]: 'rejected' }));
    later(`passed on ${firstName(name)}`, () => {
      callTool('reject_opportunity', { opportunityId: o.id })
        .then(() => tellModel(`The owner passed on the match with ${name} (opportunity ${o.id}).`))
        .catch((failure: Error) => { setError(failure.message); forget(o.id); });
    }, () => forget(o.id));
  };
  return { decided, busy, error, toast, decide };
}
export type Decisions = ReturnType<typeof useDecisions>;

/** Accept and pass, while it's waiting on the owner. */
export function DecideButtons({ o, d, onPass }: { o: Opportunity; d: Decisions; onPass?: () => void }) {
  const busy = d.busy === o.id;
  return (
    <span class="ix-btns" onClick={(event) => event.stopPropagation()}>
      <button type="button" class="ix-btn go" disabled={busy} aria-busy={busy} onClick={() => d.decide(o, 'accepted')}>{busy ? 'accepting' : 'accept'}</button>
      <button type="button" class="ix-btn" disabled={busy} onClick={() => (onPass ? onPass() : d.decide(o, 'rejected'))}>pass</button>
    </span>
  );
}

function Actions({ o, d }: { o: Opportunity; d: Decisions }) {
  const decided = d.decided[o.id];
  if (awaiting(o) && !decided) return <DecideButtons o={o} d={d} />;
  const state = stateOf(o, decided);
  return <span class={`ix-pill ${state.tone}`}>{state.label}</span>;
}

/** One person in a list (web ProposalCard): face, name, the headline, accept and pass. */
export function PersonCard({ o, d, on, onOpen, move }: { o: Opportunity; d: Decisions; on?: boolean; onOpen?: (o: Opportunity) => void; move?: Move }) {
  if (d.decided[o.id] === 'rejected') return null;
  // In talks the card has no write-up yet (the server's "Agents are talking"): say what the agents said last, or nothing.
  const talks = o.status === 'negotiating';
  const blurb = talks ? (move ? moveLine(o, move) : '') : o.headline;
  return (
    <div class={`ix-card${onOpen ? ' go' : ''}${on ? ' on' : ''}`} onClick={() => onOpen?.(o)}>
      <Avatar person={o.peer} />
      <div class="ix-card-body">
        <div class="ix-card-top">
          <span class="ix-name">{o.peer.name || 'Someone'}{talks && move && <span class="ix-when"> · {ago(move.at)}</span>}</span>
          <Actions o={o} d={d} />
        </div>
        {blurb && <p class="ix-blurb">{blurb}</p>}
        {d.decided[o.id] === 'accepted' && <p class="ix-note">your chat with {firstName(o.peer.name)} is open. they don&apos;t need to accept first.</p>}
        {o.priorOpportunity && <p class="ix-note">{o.priorOpportunity.status === 'accepted' ? 'already connected' : 'you said yes earlier'}</p>}
      </div>
    </div>
  );
}

export function DecisionNotes({ d }: { d: Decisions }) {
  return <>{d.toast}{d.error && <div class="ix-err" role="alert">{d.error}</div>}</>;
}

/** Their faces in a row, then a line: the web's "in progress" strip. */
export function FaceStrip({ people, text, onClick }: { people: Person[]; text: string; onClick?: () => void }) {
  return (
    <div class="ix-strip" onClick={onClick} role={onClick ? 'button' : undefined}>
      <span class="ix-stack">{people.slice(0, 5).map((p, i) => <Avatar key={i} person={p} />)}</span>
      <span class="ix-strip-t">{text}</span>
      {onClick && <span class="ix-irow-chev">›</span>}
    </div>
  );
}

type ChatMessage = { id: string; mine: boolean; text: string; at: string };

/** The chat with a person, as web's chat page has it: the thread and a box to write in. */
export function PersonChat({ peerUserId, first, onCount }: { peerUserId: string; first: string; onCount?: (count: number) => void }) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    const load = () => callTool('get_chat', { peerUserId })
      .then((payload) => { if (live) { setMessages(payload.messages as ChatMessage[]); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    void load();
    // New messages from them: look again while the chat is open.
    const timer = window.setInterval(load, 10000);
    return () => { live = false; window.clearInterval(timer); };
  }, [peerUserId]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
    if (messages) onCount?.(messages.length);
  }, [messages?.length]);
  const send = () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    void callTool('send_chat_message', { peerUserId, text: body })
      .then((payload) => { setText(''); setMessages((list) => [...(list ?? []), payload.message as ChatMessage]); })
      .catch(() => setFailed(true))
      .finally(() => setSending(false));
  };
  return (
    <div class="ix-chat">
      <div class="ix-chat-log">
        {messages === null && !failed && <p class="ix-note">loading…</p>}
        {messages?.length === 0 && <p class="ix-note">say hi to {first}.</p>}
        {messages?.map((m) => (
          <div key={m.id} class={`ix-msg${m.mine ? ' mine' : ''}`}>
            <div class="ix-msg-text">{m.text}</div>
            <div class="ix-msg-at">{ago(m.at)} ago</div>
          </div>
        ))}
        {failed && <p class="ix-note">couldn't reach the chat. try again in a moment.</p>}
        <div ref={end} />
      </div>
      <form class="ix-chat-box" onSubmit={(event) => { event.preventDefault(); send(); }}>
        <textarea
          rows={1}
          value={text}
          placeholder={`write to ${first}`}
          onInput={(event) => {
            // Grows with what you write, like ChatGPT's composer, up to a few lines.
            const box = event.target as HTMLTextAreaElement;
            setText(box.value);
            box.style.height = 'auto';
            box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
          }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); } }}
        />
        <button type="submit" class="ix-send" aria-label="send" disabled={sending || !text.trim()}>
          <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 16V4M10 4l-5 5M10 4l5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
      </form>
    </div>
  );
}
