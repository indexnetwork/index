import { useEffect, useRef, useState } from 'preact/hooks';

import { callTool, say, tellModel } from '../bridge';
import { Avatar, ago, firstName, useUndo, type Person } from '../ui';
import { AgentLog, type Negotiation } from './negotiation';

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

/** Waiting on the owner: the only state where accept and pass show. */
export const awaiting = (o: Opportunity) => o.status === 'pending' && !o.viewerCommitted && !o.peerChat;

export function stateOf(o: Opportunity, decided?: Decision): { label: string; tone: string } {
  if (decided === 'accepted' || o.peerChat || (o.status === 'pending' && o.viewerCommitted)) return { label: 'chat open', tone: 'live' };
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

function Actions({ o, d }: { o: Opportunity; d: Decisions }) {
  const decided = d.decided[o.id];
  const busy = d.busy === o.id;
  if (awaiting(o) && !decided) {
    return (
      <span class="ix-btns" onClick={(event) => event.stopPropagation()}>
        <button type="button" class="ix-btn go" disabled={busy} aria-busy={busy} onClick={() => d.decide(o, 'accepted')}>{busy ? 'accepting' : 'accept'}</button>
        <button type="button" class="ix-btn" disabled={busy} onClick={() => d.decide(o, 'rejected')}>pass</button>
      </span>
    );
  }
  const state = stateOf(o, decided);
  return <span class={`ix-pill ${state.tone}`}>{state.label}</span>;
}

/** One person in a list (web ProposalCard): face, name, the headline, accept and pass. */
export function PersonCard({ o, d, on, onOpen }: { o: Opportunity; d: Decisions; on?: boolean; onOpen?: (o: Opportunity) => void }) {
  if (d.decided[o.id] === 'rejected') return null;
  return (
    <div class={`ix-card${onOpen ? ' go' : ''}${on ? ' on' : ''}`} onClick={() => onOpen?.(o)}>
      <Avatar person={o.peer} />
      <div class="ix-card-body">
        <div class="ix-card-top">
          <span class="ix-name">{o.peer.name || 'Someone'}</span>
          <Actions o={o} d={d} />
        </div>
        {o.headline && <p class="ix-blurb">{o.headline}</p>}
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

/**
 * The person pane (web PersonPane, Hermes idx-pane): × close, the person,
 * accept and pass on top, then "summary · chat". Only real things: their own
 * profile, their intent, the agents' turns. Never a model-written case.
 */
export function PersonPane({ o, d, onClose }: { o: Opportunity; d: Decisions; onClose: () => void }) {
  const [tab, setTab] = useState<'summary' | 'chat'>('summary');
  const [negotiation, setNegotiation] = useState<Negotiation | null>(null);
  const [logOpen, setLogOpen] = useState(o.status === 'negotiating');
  const [error, setError] = useState('');

  useEffect(() => {
    setNegotiation(null);
    setError('');
    setTab('summary');
    setLogOpen(o.status === 'negotiating');
    void tellModel(`The owner is looking at their match with ${o.peer.name ?? 'someone'} (opportunity ${o.id}).`);
    callTool('get_negotiation', { opportunityId: o.id })
      .then((done) => setNegotiation(done.negotiation as Negotiation))
      .catch(() => setError('no agent log for this one yet.'));
  }, [o.id]);

  const party = negotiation?.counterparty;
  const state = stateOf(o, d.decided[o.id]);
  const chatUrl = o.peerChat?.url;
  const first = firstName(o.peer.name);
  return (
    <aside class="ix-pane" aria-label={o.peer.name ?? 'match'}>
      <div class="ix-pane-head">
        <button type="button" class="ix-pane-close" aria-label="close" onClick={onClose}>×</button>
        <div class="ix-pane-id">
          <Avatar person={o.peer} size="lg" />
          <div class="ix-pane-who">
            <div class="ix-pane-name">{o.peer.name || 'Someone'}</div>
            <div class="ix-pane-sub">{party?.location ?? (negotiation ? '' : '·')}</div>
          </div>
          <Actions o={o} d={d} />
        </div>
        <nav class="ix-pane-tabs">
          {(['summary', 'chat'] as const).map((name) => (
            <button key={name} type="button" class={`ix-pane-tab${tab === name ? ' on' : ''}`} onClick={() => setTab(name)}>{name}</button>
          ))}
        </nav>
      </div>
      <div class="ix-pane-body">
        <DecisionNotes d={d} />
        {tab === 'summary' ? (
          <>
            {!negotiation && !error && <div class="ix-pane-sec"><p class="ix-note">loading…</p></div>}
            {party?.bio && <div class="ix-pane-sec"><span class="ix-label">about</span><p>{party.bio}</p></div>}
            {party?.statement && <div class="ix-pane-sec"><span class="ix-label">looking for</span><p>{party.statement}</p></div>}
            {negotiation?.introducer?.name && <div class="ix-pane-sec"><span class="ix-label">introduced by</span><p>{negotiation.introducer.name}</p></div>}
            <div class="ix-orow">
              <button type="button" class="ix-orow-head" aria-expanded={logOpen} onClick={() => setLogOpen(!logOpen)}>
                <span class="ix-orow-meta">
                  <span class={`ix-pill ${state.tone}`}>{state.label}</span>
                  {o.createdAt && <span class="ix-via">{ago(o.createdAt)} ago</span>}
                  <span class="ix-via" style={{ marginLeft: 'auto' }}>{logOpen ? 'hide agent log ▴' : `agent log${negotiation ? ` · ${negotiation.turnCount}` : ''} ▾`}</span>
                </span>
                {o.headline && <span class="ix-orow-t">{o.headline}</span>}
              </button>
              {logOpen && (negotiation ? <AgentLog negotiation={negotiation} /> : <div class="ix-empty">{error || 'loading the agent log…'}</div>)}
            </div>
            <div class="ix-foot">
              <button type="button" class="ix-link" onClick={() => say(`What do I have in common with ${o.peer.name ?? 'this match'}?`)}>ask chatgpt about {first} ›</button>
            </div>
          </>
        ) : chatUrl && o.peer.userId ? (
          <PersonChat peerUserId={o.peer.userId} first={first} />
        ) : (
          <div class="ix-chat-off">
            {awaiting(o) ? `accept and your chat with ${first} starts here.` : `no chat with ${first} yet. the agents are still talking.`}
          </div>
        )}
      </div>
    </aside>
  );
}


type ChatMessage = { id: string; mine: boolean; text: string; at: string };

/** The chat with a person, as web's chat page has it: the thread and a box to write in. */
function PersonChat({ peerUserId, first }: { peerUserId: string; first: string }) {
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
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages?.length]);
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
          rows={2}
          value={text}
          placeholder={`write to ${first}`}
          onInput={(event) => setText((event.target as HTMLTextAreaElement).value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); } }}
        />
        <button type="submit" class="ix-btn" disabled={sending || !text.trim()}>send</button>
      </form>
    </div>
  );
}
