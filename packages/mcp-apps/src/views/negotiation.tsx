import { useState } from 'preact/hooks';

import { callTool, requestMode, tellModel, useHost } from '../bridge';
import { Avatar, InlineHead, ago, firstName } from '../ui';

export type Turn = { turnIndex: number; seatUserId: string; action: string; message: string; createdAt?: string };
export type Negotiation = {
  opportunityId: string;
  outcome?: string | null;
  yourTurn?: boolean;
  awaitingUserId?: string | null;
  turnCount: number;
  updatedAt?: string;
  introducer?: { name?: string | null } | null;
  counterparty: { userId: string; name?: string | null; avatar?: string | null; bio?: string | null; location?: string | null; statement?: string };
  turns?: Turn[];
};

const status = (n: Negotiation) => n.outcome
  ? { label: n.outcome === 'agreed' ? 'agents agreed' : n.outcome.replace(/_/g, ' '), tone: n.outcome === 'agreed' ? 'wait' : '' }
  : { label: 'agents talking', tone: 'talks' };

/** The web's agent log: turns on a dashed rail, yours a filled square, theirs hollow. */
export function AgentLog({ negotiation }: { negotiation: Negotiation }) {
  const turns = negotiation.turns ?? [];
  const theirs = negotiation.counterparty.userId;
  if (!turns.length) return <div class="ix-empty">no turns yet.</div>;
  return (
    <div class="ix-alog" aria-label="agent log">
      <div class="ix-rail">
        {turns.map((turn) => {
          const own = turn.seatUserId !== theirs;
          return (
            <div key={turn.turnIndex} class={`ix-le${own ? ' own' : ''}`}>
              <div class="ix-lh">
                {own ? 'your agent' : `${firstName(negotiation.counterparty.name)}'s agent`} · {turn.action}
                {turn.createdAt && <> · {ago(turn.createdAt)}</>}
              </div>
              <div class="ix-lm">{turn.message}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function NegotiationCard({ n, onOpen, on }: { n: Negotiation; onOpen?: () => void; on?: boolean }) {
  const s = status(n);
  return (
    <div class={`ix-card${onOpen ? ' go' : ''}${on ? ' on' : ''}`} onClick={onOpen}>
      <Avatar person={n.counterparty} />
      <div class="ix-card-body">
        <div class="ix-card-top">
          <span class="ix-name">{n.counterparty.name || 'Someone'}</span>
          <span class={`ix-pill ${s.tone}`}>{s.label}</span>
        </div>
        <p class="ix-note">{n.turnCount} turns{n.updatedAt ? ` · last ${ago(n.updatedAt)} ago` : ''}</p>
      </div>
    </div>
  );
}

/** get_negotiation (one, with turns) and list_negotiations (cards; a tap reads the turns under it). */
export function NegotiationView({ data }: { data: Record<string, unknown> }) {
  const { displayMode, canDisplay } = useHost();
  const single = data.negotiation as Negotiation | undefined;
  const list = single ? [single] : (data.negotiations as Negotiation[] | undefined) ?? [];
  const [open, setOpen] = useState<Negotiation | null>(single ?? null);
  const [error, setError] = useState('');

  const read = (n: Negotiation) => {
    if (open?.opportunityId === n.opportunityId) return setOpen(null);
    setError('');
    callTool('get_negotiation', { opportunityId: n.opportunityId })
      .then((done) => {
        setOpen(done.negotiation as Negotiation);
        void tellModel(`The owner is reading the negotiation with ${n.counterparty.name ?? 'someone'} (opportunity ${n.opportunityId}).`);
      })
      .catch((failure: Error) => setError(failure.message));
  };
  const talking = list.filter((n) => !n.outcome).length;
  return (
    <div class="ix-inline">
      <InlineHead>{single ? 'what the agents said' : talking ? `in progress · ${talking}` : `negotiations · ${list.length}`}</InlineHead>
      {error && <div class="ix-err" role="alert">{error}</div>}
      {!list.length && <div class="ix-empty">no negotiations yet.</div>}
      {list.map((n) => (
        <div key={n.opportunityId}>
          <NegotiationCard n={n} on={!single && open?.opportunityId === n.opportunityId} onOpen={single ? undefined : () => read(n)} />
          {open?.opportunityId === n.opportunityId && <AgentLog negotiation={open} />}
          {open?.opportunityId === n.opportunityId && !open.outcome && displayMode !== 'pip' && canDisplay('pip') && (
            <div class="ix-foot"><button type="button" class="ix-link" onClick={() => requestMode('pip')}>keep it on screen while they talk ›</button></div>
          )}
        </div>
      ))}
    </div>
  );
}
