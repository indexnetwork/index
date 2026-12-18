import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { ListHead, PageView } from '@/components/intents-home/SplitView';
import UserAvatar from '@/components/UserAvatar';
import { gist, moveWords } from '@/components/intents-home/live-wire';
import { useInAppFrame } from '@/components/intents-home/appFrameContext';
import { useAgentWindow } from '@/components/intents-home/agentWindowContext';
import { useIntentsData } from '@/contexts/IntentsDataContext';
import { EmptyState } from '@/components/ui/EmptyState';
import { Placeholder } from '@/components/ui/Placeholder';
import { useAuthContext } from '@/contexts/AuthContext';
import { useConversation } from '@/contexts/ConversationContext';
import { useNegotiations } from '@/contexts/APIContext';
import { activityLabel, activityTime, groupPeers, relativeActivity } from '@/lib/peers';
import type { NegotiationSummary, NegotiationTurn } from '@/services/negotiations';
import '@/styles/intents-home.css';
import '@/styles/plain.css';
import './peers.css';

export default function PeersPage() {
  const { isAuthenticated, isLoading, user } = useAuthContext();
  const { negotiations, negotiationsStatus, refreshNegotiations } = useConversation();
  const { personId } = useParams();
  const [query, setQuery] = useState('');
  const [now, setNow] = useState(Date.now);
  const peers = useMemo(() => groupPeers(negotiations), [negotiations]);
  const selected = peers.find((peer) => peer.id === personId);
  const visible = peers.filter((peer) => `${peer.person.name ?? ''} ${peer.history.map((n) => n.counterparty.statement).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase()));

  // The shared feed supplies live events. Poll as a fallback, only while visible,
  // scheduling after completion so slow requests cannot stack up.
  useEffect(() => {
    if (!isAuthenticated) return;
    let stopped = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (stopped || pending) return;
      clearTimeout(timer);
      pending = true;
      try {
        if (document.visibilityState !== 'hidden') {
          await refreshNegotiations();
          if (!stopped) setNow(Date.now());
        }
      } finally {
        pending = false;
        if (!stopped) timer = setTimeout(check, 30_000);
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void check(); };
    timer = setTimeout(check, 30_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [isAuthenticated, refreshNegotiations]);

  if (isLoading) return null;
  if (!isAuthenticated) return <Navigate to={`/login?next=${encodeURIComponent(personId ? `/peers/${personId}` : '/peers')}`} replace />;

  return (
      <PageView
        title={<h1 className="peers-title">{personId ? selected?.person.name ?? 'Person' : 'peers'}</h1>}
        sub={personId ? 'Your negotiations together, latest activity first.' : undefined}
        seg={!personId && <input className="peers-search" aria-label="Find a person" type="search" placeholder="Find a person or intent…" value={query} onChange={(e) => setQuery(e.target.value)} />}
      >
          {personId && <Link className="peers-back" to="/peers">← All people</Link>}
          <ListHead>{personId ? `${selected?.history.length ?? 0} negotiations` : `latest activity · ${peers.length} people`}</ListHead>
          <>
            {negotiationsStatus === 'error' && <EmptyState tone="error" align="start" message={peers.length ? 'Couldn’t refresh. Showing the last loaded activity.' : 'Couldn’t load people.'} action={{ label: 'try again', onClick: () => void refreshNegotiations() }} />}
            {!peers.length && negotiationsStatus === 'loading' ? <Placeholder.Thread label="loading people" /> : personId ? (
              selected ? <>
                <div className="peers-person">
                  <UserAvatar id={selected.id} name={selected.person.name ?? undefined} avatar={selected.person.avatar} size={44} />
                  <div><b>{selected.person.name ?? 'Person'}</b><div className="peers-meta">{selected.active} active · {selected.history.filter((n) => n.outcome === 'agreed').length} agreed</div></div>
                </div>
                {selected.history.map((n) => <NegotiationActivity key={n.id} negotiation={n} viewerId={user?.id} now={now} />)}
              </> : negotiationsStatus !== 'error' && <EmptyState align="start" message="No negotiation history with this person." />
            ) : !peers.length && negotiationsStatus !== 'error' ? <EmptyState align="start" message="No people yet. When your agent starts a negotiation, the person it represents will appear here." /> : !visible.length && peers.length > 0 ? (
              <EmptyState align="start" message="No people match your search." action={{ label: 'clear search', onClick: () => setQuery('') }} />
            ) : visible.map((peer) => (
              <PeerLink key={peer.id} peer={peer}>
                <UserAvatar id={peer.id} name={peer.person.name ?? undefined} avatar={peer.person.avatar} size={36} />
                <div className="sv-row-t">
                  <div className="sv-row-n">{peer.person.name ?? 'Person'}<span className="sv-row-tm"> · <ActivityTime negotiation={peer.latest} now={now} /></span></div>
                  <div className="sv-row-pv" title={latestDescription(peer.latest, user?.id)}>
                    {latestDescription(peer.latest, user?.id)}
                  </div>
                </div>
                <span className="sv-open sv-row-log">agent log ›</span>
              </PeerLink>
            ))}
          </>
      </PageView>
  );
}

type Peer = ReturnType<typeof groupPeers>[number];

/** The same attributed, source-backed activity sentence used by Home. */
function latestDescription(n: NegotiationSummary, viewerId?: string): string {
  if (!n.lastTurn) return activityLabel(n, viewerId);
  const words = moveWords(n.lastTurn.action, n.lastTurn.seatUserId === viewerId);
  const name = n.counterparty.name?.trim().split(/\s+/)[0] || 'the other person';
  const actor = `${words.before}${name}${words.after}`;
  const sentence = gist(n.lastTurn.message);
  const line = `${actor}${sentence ? `: ${sentence}` : ''}`;
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function PeerLink({ peer, children }: { peer: Peer; children: ReactNode }) {
  const framed = useInAppFrame();
  return framed ? <DesktopPeerLink peer={peer}>{children}</DesktopPeerLink>
    : <Link className="sv-row" style={{ textDecoration: 'none' }} to={`/peers/${encodeURIComponent(peer.id)}`}>{children}</Link>;
}

/** Use Home's person pane and preserve the list, search, and scroll position. */
function DesktopPeerLink({ peer, children }: { peer: Peer; children: ReactNode }) {
  const { log, setLog } = useAgentWindow();
  const { entriesByIntent } = useIntentsData();
  const active = log?.userId === peer.id;
  return <Link
    className={`sv-row${active ? ' on' : ''}`}
    style={{ textDecoration: 'none' }}
    data-sv-item={peer.id}
    to={`/peers/${encodeURIComponent(peer.id)}`}
    aria-expanded={active}
    onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (active) { setLog(null); return; }
      const ids = new Set(peer.history.map((n) => n.opportunityId));
      const entries = Object.values(entriesByIntent).flat().filter((entry) => ids.has(entry.item.opportunityId));
      setLog({
        opportunityId: peer.latest.opportunityId,
        intentId: peer.latest.intentId ?? `opportunity:${peer.latest.opportunityId}`,
        personKey: peer.id,
        name: peer.person.name ?? 'Person',
        userId: peer.id,
        avatar: peer.person.avatar,
        entries,
      });
    }}
  >{children}</Link>;
}

function ActivityTime({ negotiation, now }: { negotiation: NegotiationSummary; now: number }) {
  const timestamp = activityTime(negotiation);
  return <time className="sv-row-tm" dateTime={timestamp ? new Date(timestamp).toISOString() : undefined} title={timestamp ? new Date(timestamp).toLocaleString() : undefined}>{relativeActivity(timestamp, now)}</time>;
}

function NegotiationActivity({ negotiation: n, viewerId, now }: { negotiation: NegotiationSummary; viewerId?: string; now: number }) {
  const [open, setOpen] = useState(false);
  return <article className="peers-negotiation">
    <div className="peers-row-heading"><strong>{activityLabel(n, viewerId)}</strong><ActivityTime negotiation={n} now={now} /></div>
    <p>{n.counterparty.statement || 'Negotiation'}</p>
    {n.lastTurn?.message && <blockquote>{n.lastTurn.message}</blockquote>}
    <div className="peers-meta">{n.outcome ?? (n.awaitingUserId ? n.awaitingUserId === viewerId ? 'Your agent’s turn' : 'Their agent’s turn' : 'Paused')} · {n.turnCount} turns</div>
    <button className="wb-btn small" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'hide exchange' : 'view exchange'}</button>
    {open && <Exchange opportunityId={n.opportunityId} version={`${n.updatedAt}:${n.turnCount}`} viewerId={viewerId} />}
  </article>;
}

function Exchange({ opportunityId, version, viewerId }: { opportunityId: string; version: string; viewerId?: string }) {
  const service = useNegotiations();
  const [turns, setTurns] = useState<NegotiationTurn[] | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError(false);
    void service.getNegotiation(opportunityId).then((detail) => {
      if (active) setTurns(detail.turns);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [service, opportunityId, version, attempt]);
  return <div className="peers-exchange">
    {error && <EmptyState tone="error" align="start" message="Couldn’t load the exchange." action={{ label: 'try again', onClick: () => setAttempt((n) => n + 1) }} />}
    {!error && turns === null && <Placeholder.Thread label="loading exchange" />}
    {turns?.length === 0 && <p>No messages yet.</p>}
    {turns?.map((turn) => <div className="peers-turn" key={turn.turnIndex}><div className="peers-meta">{turn.seatUserId === viewerId ? 'Your agent' : 'Their agent'} · {turn.action}</div><p>{turn.message}</p></div>)}
  </div>;
}

export const Component = PeersPage;
