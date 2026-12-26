import { useEffect, useState } from 'preact/hooks';

import { callTool, openInIndex, openLink, say, tellModel } from '../bridge';
import { Avatar, InlineHead, SecHead, ago, firstName, useUndo, type Person } from '../ui';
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
        ) : (
          <div class="ix-chat-off">
            {chatUrl
              ? <>your chat with {first} is open on index.<div style={{ marginTop: 12 }}><button type="button" class="ix-link" onClick={() => openLink(chatUrl)}>open chat on index ›</button></div></>
              : awaiting(o) ? `accept and your chat with ${first} starts on index.` : `no chat with ${first} yet. the agents are still talking.`}
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * list_opportunities, get_opportunity, accept/reject: cards in the chat, and
 * they stay there. A tap opens that person in the Index app beside the chat.
 */
export function OpportunitiesView({ data }: { data: Record<string, unknown> }) {
  const single = (data.opportunity as Opportunity | undefined) ?? null;
  const items = (data.opportunities as Opportunity[] | undefined) ?? (single ? [single] : []);
  const d = useDecisions();
  const [showTalking, setShowTalking] = useState(false);
  const open = (o: Opportunity) => openInIndex({ opportunityId: o.id }, `open ${o.peer.name ?? 'this match'} in index`);
  const card = (o: Opportunity) => <PersonCard key={o.id} o={o} d={d} onOpen={open} />;
  // One match asked for by name: just its card.
  if (single && items.length === 1) return <div class="ix-inline"><DecisionNotes d={d} />{card(single)}</div>;
  // Web Home's sections: waiting on you, then the rest, with the agents' talks folded into one strip.
  const yours = items.filter(awaiting);
  const talking = items.filter((o) => o.status === 'negotiating');
  const rest = items.filter((o) => !awaiting(o) && o.status !== 'negotiating');
  const chats = rest.filter((o) => stateOf(o).tone === 'live');
  const closed = rest.filter((o) => stateOf(o).tone !== 'live');
  return (
    <div class="ix-inline">
      <InlineHead>waiting on you · {yours.filter((o) => !d.decided[o.id]).length}</InlineHead>
      <DecisionNotes d={d} />
      {yours.length ? yours.map(card) : (
        <div class="ix-empty">{talking.length ? 'nothing waiting on you yet. your agent is talking with people and brings them to you when they\'re ready.' : 'nothing waiting right now. your agent keeps looking.'}</div>
      )}
      {chats.length > 0 && <><SecHead>chats open · {chats.length}</SecHead>{chats.map(card)}</>}
      {talking.length > 0 && (
        <>
          <SecHead right={<button type="button" class="ix-open" onClick={() => setShowTalking(!showTalking)}>{showTalking ? 'hide ▴' : 'show ▾'}</button>}>in progress · {talking.length}</SecHead>
          <FaceStrip people={talking.map((o) => o.peer)} onClick={() => setShowTalking(!showTalking)}
            text={`your agent is talking with ${talking.length} ${talking.length === 1 ? 'person' : 'people'}`} />
          {showTalking && talking.map(card)}
        </>
      )}
      {closed.length > 0 && <><SecHead>closed · {closed.length}</SecHead>{closed.map(card)}</>}
    </div>
  );
}
