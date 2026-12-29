import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

import { callTool, openLink, say, tellModel } from '../bridge';
import { SOCIAL_ICONS } from '../social-icons';
import { resolveSocials } from '../socials';
import { Avatar, firstName, useUndo } from '../ui';
import { AgentLog, type Negotiation } from './negotiation';
import { DecideButtons, DecisionNotes, PersonChat, awaiting, stateOf, type Decisions, type Opportunity } from './opportunities';

/*
 * The person pane, as Index web has it (apps/web/src/components/intents-home/
 * PersonPane.tsx and MatchWindow.tsx): who they are on top, then
 * "summary · chat". Summary is their bio, where they're based, elsewhere,
 * the networks you share, how you can help them, and every opportunity
 * between you two. Links open on index.network. The one addition is
 * "ask chatgpt about …" at the foot.
 */

type Introducer = { userId: string; name: string; avatar?: string | null; context?: string | null };

/** One opportunity between you two, as get_person returns it. */
type PairOpportunity = {
  id: string;
  status: string;
  viewerCommitted?: boolean;
  createdAt?: string;
  expiresAt?: string | null;
  headline?: string;
  mainText?: string;
  personalizedSummary?: string;
  introducer?: Introducer | null;
  presentationPending?: boolean;
  peerChat?: { url?: string } | null;
};

type Contact = { id: string; name: string; line: string; detail: string | null; avatar: string | null; ghostUserId: string | null };
type HelpRow = {
  intentId: string;
  intentText: string;
  intentFull: string;
  member: { userId: string; name: string; avatar: string | null };
  candidates: { proposalId: string; status: 'proposed' | 'opening'; contact: Contact; draft: string }[];
};

type PersonData = {
  person: {
    userId: string; name: string; username?: string | null; avatar?: string | null; intro?: string | null;
    location?: string | null; emailVerified?: boolean; url: string; socials: { label: string; value: string }[];
  };
  networks: { id: string; title: string; members: number; url: string }[];
  help: HelpRow[];
  opportunities: PairOpportunity[];
};

const LIVE_STATUSES = ['negotiating', 'pending', 'accepted'];
const CLOSED_STATUSES = ['rejected', 'expired'];

/** The row's status chip, as web's opportunityStatus.statusOf has it. */
function statusOf(o: PairOpportunity, hasChat: boolean): { label: string; cls: string } {
  if (o.status === 'rejected' || o.status === 'expired') return { label: o.status === 'rejected' ? 'not a fit' : 'missed', cls: 'paused' };
  if (o.status === 'pending' && (o.viewerCommitted || hasChat)) return { label: 'accepted', cls: 'live' };
  if (o.status === 'pending') return { label: 'waiting on you', cls: 'waiting' };
  if (o.status === 'accepted') return { label: 'accepted', cls: 'live' };
  return { label: 'in progress', cls: 'talks' };
}
/** Accepted, then waiting on you, then in progress, then closed. */
const STATUS_RANK: Record<string, number> = { live: 0, waiting: 1, talks: 2, paused: 3 };

/** "9 missed · 3 not a fit": what the folded closed rows hold. */
function closedLabel(labels: string[]): string {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, n]) => `${n} ${label}`).join(' · ');
}

const compact = (n: number) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n).toLowerCase();
const shortDate = (iso?: string) => iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }).toLowerCase() : '';

/** A link that opens on index.network in the host's browser. */
function Out({ href, class: cls, title, children }: { href: string; class?: string; title?: string; children: ComponentChildren }) {
  return (
    <a class={cls} href={href} title={title} target="_blank" rel="noopener noreferrer"
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); void openLink(href); }}>
      {children}
    </a>
  );
}

const CLOCK = <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16.5 12" /></svg>;
const GHOST = <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 10h.01" /><path d="M15 10h.01" /><path d="M12 2a8 8 0 0 0-8 8v12l3-3 2.5 2.5L12 19l2.5 2.5L17 19l3 3V10a8 8 0 0 0-8-8z" /></svg>;

/** Remaining time when opened, beside the fixed local deadline (web OpportunityExpiration). */
function Expiration({ o }: { o: PairOpportunity }) {
  const deadline = o.expiresAt ? Date.parse(o.expiresAt) : NaN;
  if (!['pending', 'negotiating'].includes(o.status) || !Number.isFinite(deadline)) return null;
  const remaining = deadline - Date.now();
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.ceil(remaining / 3_600_000);
  const days = Math.ceil(remaining / 86_400_000);
  const passed = remaining <= 0;
  const soon = !passed && remaining <= 86_400_000;
  const label = passed ? 'deadline passed' : minutes < 60 ? `expires in ${minutes}m` : hours <= 24 ? `expires in ${hours}h` : `expires in ${days}d`;
  const exact = new Date(deadline).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  return (
    <span class="ix-expiration">
      <span class={`ix-expiry-chip${soon ? ' soon' : ''}${passed ? ' elapsed' : ''}`} title={`Deadline: ${exact}`}>{CLOCK}<span>{label}</span></span>
      <span class="ix-expiry-detail">{exact}</span>
    </span>
  );
}

/** Who introduced you two, with their face; their note sits under it once the row is open. */
function IntroducedBy({ introducer, note, origin }: { introducer: Introducer; note: boolean; origin: string }) {
  return (
    <div class="ix-intro">
      <div class="ix-alh">
        <Avatar person={introducer} size="xs" />
        <span><Out href={`${origin}/u/${introducer.userId}`}>{firstName(introducer.name)}</Out> introduced you</span>
      </div>
      {note && introducer.context && <p class="ix-inote">{introducer.context}</p>}
    </div>
  );
}

/** The agents' turns for one opportunity, read when its row opens. */
function RowLog({ opportunityId }: { opportunityId: string }) {
  const [negotiation, setNegotiation] = useState<Negotiation | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    callTool('get_negotiation', { opportunityId })
      .then((done) => { if (live) setNegotiation(done.negotiation as Negotiation); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [opportunityId]);
  if (failed) return <p class="ix-dimp">no agent log for this one yet.</p>;
  if (!negotiation) return <p class="ix-dimp">loading the agent log…</p>;
  return <AgentLog negotiation={negotiation} />;
}

/**
 * "you can help": their intent that someone you know fits, opening into
 * those contacts with "introduce" and "skip" (web PeopleYouCanHelp, one
 * person's view).
 */
function PersonHelp({ rows, setRows, origin, personUrl }: {
  rows: HelpRow[]; setRows: (change: (rows: HelpRow[]) => HelpRow[]) => void; origin: string; personUrl: string;
}) {
  const { later, toast } = useUndo();
  const [openId, setOpenId] = useState<string | null>(null);
  const [writing, setWriting] = useState<{ proposalId: string; text: string } | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [note, setNote] = useState('');
  if (!rows.length) return toast ?? null;

  const patch = (intentId: string, change: (row: HelpRow) => HelpRow | null) => setRows((current) => current.flatMap((row) => {
    if (row.intentId !== intentId) return [row];
    const next = change(row);
    return next ? [next] : [];
  }));

  const introduce = (row: HelpRow, candidate: HelpRow['candidates'][number], text: string) => {
    const context = text.trim();
    if (!context) return;
    setSending(candidate.proposalId);
    setNote('');
    callTool('introduce_contact', { proposalId: candidate.proposalId, context })
      .then((sent) => {
        if (sent.dryRun) setNote('test mode: nothing was sent. this API is set not to make real introductions.');
        setWriting(null);
        patch(row.intentId, (r) => ({ ...r, candidates: r.candidates.map((c) => c.proposalId === candidate.proposalId ? { ...c, status: 'opening' } : c) }));
        void tellModel(`The owner introduced their contact ${candidate.contact.name} to ${row.member.name}.`);
      })
      .catch(() => setNote(`couldn't introduce ${firstName(candidate.contact.name)}. try again.`))
      .finally(() => setSending(null));
  };

  // "skip" beside their name: every pair waiting for them leaves; new pairs can bring them back.
  const skipPerson = (row: HelpRow) => {
    const before = rows;
    setRows((current) => current.filter((r) => r.intentId !== row.intentId));
    setOpenId(null);
    later(`skipped ${row.member.name}`, () => {
      callTool('skip_person_help', { intentId: row.intentId }).catch(() => { setNote("couldn't save that."); setRows(() => before); });
    }, () => setRows(() => before));
  };

  // "skip" beside a contact: not them, for this person.
  const notThem = (row: HelpRow, candidate: HelpRow['candidates'][number]) => {
    const before = rows;
    patch(row.intentId, (r) => {
      const candidates = r.candidates.filter((c) => c.proposalId !== candidate.proposalId);
      return candidates.length ? { ...r, candidates } : null;
    });
    later(`won't suggest ${firstName(candidate.contact.name)} for ${firstName(row.member.name)}`, () => {
      callTool('skip_contact_suggestion', { proposalId: candidate.proposalId }).catch(() => { setNote("couldn't save that."); setRows(() => before); });
    }, () => setRows(() => before));
  };

  return (
    <>
      <h4 class="ix-h4">you can help</h4>
      {toast}
      {note && <p class="ix-dimp ix-hp-note" role="status">{note}</p>}
      <div class="ix-hp-person">
        {rows.map((row) => {
          const open = row.intentId === openId;
          return (
            <div key={row.intentId} class={`ix-hp${open ? ' on' : ''}`}>
              <button type="button" class="ix-hp-line" aria-expanded={open} onClick={() => { setOpenId(open ? null : row.intentId); setWriting(null); }}>
                <Avatar person={row.member} size="sm" />
                <span class="ix-hp-t">
                  <span class="ix-hp-nm">
                    {open ? <Out href={personUrl} class="ix-hp-who"><b>{row.member.name}</b></Out> : <b>{row.member.name}</b>}
                    {open && (
                      <span class="ix-hp-ps"> · <span role="button" tabIndex={0} class="ix-ulink"
                        onClick={(event) => { event.stopPropagation(); skipPerson(row); }}
                        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); skipPerson(row); } }}>skip</span></span>
                    )}
                  </span>
                  {open ? row.intentFull || row.intentText : row.intentText}
                </span>
                <span class="ix-hp-chev" aria-hidden="true">›</span>
              </button>
              {open && (
                <div class="ix-hp-open">
                  {row.candidates.map((candidate) => {
                    const draft = writing?.proposalId === candidate.proposalId ? writing : null;
                    const name = candidate.contact.name;
                    const ghost = candidate.contact.ghostUserId ? `${origin}/u/${candidate.contact.ghostUserId}` : null;
                    const face = <Avatar person={{ name, avatar: candidate.contact.avatar }} size="sm" />;
                    return (
                      <div key={candidate.proposalId} class="ix-hp-cand">
                        {ghost ? <Out href={ghost} class="ix-hp-face" title={`open ${name}`}>{face}</Out> : face}
                        <div class="ix-hp-cb">
                          <div class="ix-hp-cn">
                            {ghost ? <Out href={ghost} class="ix-hp-who" title={`open ${name}`}>{name}</Out> : name}
                            <span class="ix-notonindex" title="not on Index" aria-label="not on Index" role="img"> {GHOST}</span>
                          </div>
                          <div class="ix-hp-cl">{candidate.contact.line || candidate.contact.detail}</div>
                          {draft && (
                            <form class="ix-hp-write" onSubmit={(event) => { event.preventDefault(); introduce(row, candidate, draft.text); }}>
                              <textarea
                                value={draft.text}
                                rows={3}
                                maxLength={2000}
                                autoFocus
                                placeholder={`why ${firstName(row.member.name)} and ${firstName(name)} should talk`}
                                aria-label={`your intro for ${firstName(row.member.name)} and ${firstName(name)}`}
                                onInput={(event) => setWriting({ proposalId: candidate.proposalId, text: (event.target as HTMLTextAreaElement).value })}
                              />
                              <div class="ix-actions">
                                <button type="submit" class="ix-btn go sm" disabled={!draft.text.trim() || sending === candidate.proposalId}>
                                  {sending === candidate.proposalId ? 'sending…' : 'send intro'}
                                </button>
                                <button type="button" class="ix-ulink" onClick={() => setWriting(null)}>cancel</button>
                              </div>
                            </form>
                          )}
                        </div>
                        {candidate.status === 'opening' ? (
                          <span class="ix-via ix-hp-done">introduced. both agents are talking it over.</span>
                        ) : !draft && (
                          <span class="ix-actions ix-hp-act">
                            <button type="button" class="ix-btn sm" onClick={() => setWriting({ proposalId: candidate.proposalId, text: candidate.draft })}>introduce</button>
                            <button type="button" class="ix-ulink" onClick={() => notThem(row, candidate)}>skip</button>
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

/**
 * The summary: bio, based in, elsewhere, networks, you can help, then every
 * opportunity between you two as a row (web PersonSummary). Live rows first;
 * missed and not-a-fit ones fold under one line unless this pane's match is
 * among them. Every row starts closed; opening one adds the introducer's note,
 * why your agent found them, and the agents' turns.
 */
function PersonSummary({ data, setData, focusId, hasChat }: {
  data: PersonData | null;
  setData: (change: (data: PersonData) => PersonData) => void;
  focusId: string;
  hasChat: boolean;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [fold, setFold] = useState<boolean | null>(null);
  const asked = useRef(new Set<string>());

  const person = data?.person;
  const onIndex = person?.emailVerified !== false;
  const origin = person ? new URL(person.url).origin : '';
  const rows = (data?.opportunities ?? []).map((item) => ({ item, status: statusOf(item, hasChat) }))
    .sort((a, b) => STATUS_RANK[a.status.cls]! - STATUS_RANK[b.status.cls]!);
  const live = rows.filter((row) => row.status.cls !== 'paused');
  const closed = rows.filter((row) => row.status.cls === 'paused');
  const showClosed = fold ?? closed.some((row) => row.item.id === focusId);

  // Write up the blank rows on screen: live ones at once, closed ones only once unfolded.
  const blankLive = live.some((row) => row.item.presentationPending);
  const blankClosed = showClosed && closed.some((row) => row.item.presentationPending);
  useEffect(() => {
    if (!person) return;
    const groups = ([blankLive && 'live', blankClosed && 'closed'] as const).filter((g): g is 'live' | 'closed' => !!g && !asked.current.has(g));
    for (const group of groups) {
      asked.current.add(group);
      callTool('get_person', { userId: person.userId, statuses: group === 'live' ? LIVE_STATUSES : CLOSED_STATUSES, presentation: 'full', opportunitiesOnly: true })
        .then((done) => {
          const byId = new Map((done.opportunities as PairOpportunity[]).map((item) => [item.id, item]));
          setData((current) => ({ ...current, opportunities: current.opportunities.map((item) => byId.get(item.id) ?? item) }));
        })
        .catch(() => asked.current.delete(group));
    }
  }, [person?.userId, blankLive, blankClosed]);

  if (!data || !person) return <><h4 class="ix-h4">bio</h4><p class="ix-dimp">loading…</p></>;

  const socials = resolveSocials(person.socials);
  const renderRow = ({ item, status }: (typeof rows)[number]) => {
    const isOpen = open === item.id;
    const headline = item.headline || item.mainText;
    const reason = item.personalizedSummary || (item.mainText !== headline ? item.mainText : '');
    return (
      <div key={item.id} class={`ix-or${isOpen ? ' open' : ''}${status.cls === 'paused' ? ' closed' : ''}`}>
        <div class="ix-orh" onClick={() => setOpen(isOpen ? null : item.id)}>
          <button type="button" class="ix-otog" aria-expanded={isOpen}>
            <span class="ix-ost">
              <span class={`ix-status ${status.cls}`}>{status.label}</span>
              <time dateTime={item.createdAt}>{shortDate(item.createdAt)}</time>
              <span class="ix-oc" aria-hidden="true">{isOpen ? '▾' : '›'}</span>
            </span>
            <span class="ix-oh">{headline || (item.presentationPending ? <span class="ix-dimp">writing this up…</span> : 'an opportunity')}</span>
            <Expiration o={item} />
          </button>
          {item.introducer && <IntroducedBy introducer={item.introducer} note={isOpen} origin={origin} />}
        </div>
        {isOpen && (
          <div class="ix-olog">
            {reason && <p class="ix-owhy">{reason}</p>}
            <RowLog opportunityId={item.id} />
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {onIndex && (
        <>
          <h4 class="ix-h4">bio</h4>
          {person.intro ? <p>{person.intro}</p> : <p class="ix-dimp">no bio yet.</p>}
        </>
      )}
      {person.location && (
        <>
          <h4 class="ix-h4">based in</h4>
          <p>{person.location}</p>
        </>
      )}
      {socials.length > 0 && (
        <>
          <h4 class="ix-h4">elsewhere</h4>
          <div class="ix-socials">
            {socials.map((s) => <Out key={s.href} href={s.href} class="ix-soc" title={s.platform}>{SOCIAL_ICONS[s.platform]}<span>{s.handle}</span></Out>)}
          </div>
        </>
      )}
      {data.networks.length > 0 && (
        <>
          <h4 class="ix-h4">networks</h4>
          <div class="ix-socials">
            {data.networks.map((n) => <Out key={n.id} href={n.url} class="ix-soc">{n.title} · {compact(n.members)}</Out>)}
          </div>
        </>
      )}
      <PersonHelp
        rows={data.help}
        setRows={(change) => setData((current) => ({ ...current, help: change(current.help) }))}
        origin={origin}
        personUrl={person.url}
      />
      <h4 class="ix-h4">opportunities</h4>
      {rows.length === 0 ? <p class="ix-dimp">nothing between you two yet.</p> : (
        <div class="ix-olist">
          {live.map(renderRow)}
          {closed.length > 0 && (
            <button type="button" class="ix-ofold" aria-expanded={showClosed} onClick={() => setFold(!showClosed)}>
              {closedLabel(closed.map((row) => row.status.label))} {showClosed ? '▾' : '›'}
            </button>
          )}
          {showClosed && closed.map(renderRow)}
        </div>
      )}
    </>
  );
}

/**
 * One match on the right (web MatchWindow + PersonPane): × close, the
 * person (photo, name, @handle), accept and pass top right while it's
 * waiting on you, then "summary · chat".
 */
export function PersonPane({ o, d, onClose }: { o: Opportunity; d: Decisions; onClose: () => void }) {
  const [tab, setTab] = useState<'summary' | 'chat'>('summary');
  const [chatOpened, setChatOpened] = useState(false);
  const [chatCount, setChatCount] = useState(0);
  const [data, setData] = useState<{ id: string; data: PersonData } | null>(null);
  const [failed, setFailed] = useState(false);
  const peerId = o.peer.userId;

  useEffect(() => {
    setTab('summary');
    setChatOpened(false);
    setChatCount(0);
    setFailed(false);
    void tellModel(`The owner is looking at their match with ${o.peer.name ?? 'someone'} (opportunity ${o.id}).`);
  }, [o.id]);
  useEffect(() => {
    if (!peerId) return;
    let live = true;
    callTool('get_person', { userId: peerId })
      .then((done) => { if (live) setData({ id: peerId, data: done as unknown as PersonData }); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [peerId]);

  const decided = d.decided[o.id];
  // Accepting opens the chat at once, as on web.
  useEffect(() => { if (decided === 'accepted') { setTab('chat'); setChatOpened(true); } }, [decided]);

  const person = data && data.id === peerId ? data.data : null;
  const name = o.peer.name || 'Someone';
  const first = firstName(o.peer.name);
  const notOnIndex = (person?.person.emailVerified ?? o.peer.emailVerified) === false;
  const url = person?.person.url ?? o.peer.url;
  const accepted = stateOf(o, decided).tone === 'live';
  const closed = !accepted && (decided === 'rejected' || o.status === 'rejected' || o.status === 'expired');
  const waiting = awaiting(o) && !decided;
  const hasChat = !!o.peerChat || decided === 'accepted' || !!person?.opportunities.some((item) => item.peerChat);
  const chatOff = (accepted || hasChat) && !notOnIndex && peerId ? undefined
    : waiting ? `accept and your chat with ${first} starts right here.`
    : notOnIndex || !peerId ? `${first} isn't on index yet. the chat opens here once they join.`
    : closed ? 'this one is closed.'
    : 'opens here once you both accept.';
  const showChat = tab === 'chat';
  const face = <Avatar person={o.peer} size="lg" />;
  const pass = () => { d.decide(o, 'rejected'); onClose(); };
  const foot = (
    <>
      {closed && <span class="note">this one is closed.</span>}
      <button type="button" class="ix-link" onClick={() => say(`What do I have in common with ${name}?`)}>ask chatgpt about {first} ›</button>
    </>
  );

  return (
    <aside class="ix-pane" aria-label={`you and ${first}`}>
      <div class="ix-pane-head">
        <button type="button" class="ix-pane-close" aria-label="close" onClick={onClose}>×</button>
        <div class="ix-pane-id">
          {url ? <Out href={url} title={`${name}'s profile`}>{face}</Out> : face}
          <div class="ix-pane-who">
            <div class="ix-pane-name">{url ? <Out href={url} class="ix-plain">{name}</Out> : name}</div>
            <div class="ix-pane-sub">
              {notOnIndex ? <span class="loc">not on index yet</span> : person?.person.username ? `@${person.person.username}` : null}
            </div>
          </div>
          {waiting && <DecideButtons o={o} d={d} onPass={pass} />}
        </div>
        <nav class="ix-pane-tabs" role="tablist" aria-label={`${first}: summary or chat`}>
          <button type="button" role="tab" aria-current={!showChat} class={`ix-pane-tab${!showChat ? ' on' : ''}`} onClick={() => setTab('summary')}>summary</button>
          <button type="button" role="tab" aria-current={showChat} class={`ix-pane-tab${showChat ? ' on' : ''}`} onClick={() => { setTab('chat'); setChatOpened(true); }}>
            chat{!chatOff && chatCount > 0 && <span class="n">{chatCount}</span>}
          </button>
        </nav>
      </div>
      <div class="ix-pane-body">
        <DecisionNotes d={d} />
        {/* Once opened, the chat stays mounted behind summary, so a half-typed message survives the switch. */}
        {chatOpened && !chatOff && peerId && (
          <div class="ix-chat-tab" hidden={!showChat}><PersonChat peerUserId={peerId} first={first} onCount={setChatCount} /></div>
        )}
        {showChat && chatOff && <div class="ix-chat-off">{chatOff}</div>}
        {!showChat && (
          <>
            <div class="ix-sum">
              {failed && !person ? <p class="ix-dimp">couldn&apos;t load {first}&apos;s profile.</p> : (
                <PersonSummary
                  key={peerId}
                  data={person}
                  setData={(change) => setData((current) => current && current.id === peerId ? { id: peerId, data: change(current.data) } : current)}
                  focusId={o.id}
                  hasChat={hasChat}
                />
              )}
            </div>
            <div class="ix-bar">{foot}</div>
          </>
        )}
      </div>
    </aside>
  );
}
