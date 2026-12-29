import { useEffect, useState } from 'preact/hooks';

import { callTool, openLink, say, targetOf, useHost, type IndexTarget } from '../bridge';
import { PageCol, SecHead, Workspace, firstName } from '../ui';
import { IntentList, IntentPage, type Intent } from './intents';
import { DecisionNotes, FaceStrip, PersonCard, awaiting, stateOf, talkingPeople, useDecisions, type Moves, type Opportunity } from './opportunities';
import { PersonPane } from './person';
import { ProfileCard, type Profile } from './profile';
import { QuestionList, waitingQuestions } from './questions';

/** The line after the greeting (web HomeDashboard); one per open. */
const STATUS_LINES = [
  'good things are taking shape.',
  'the world is rearranging around your intentions.',
  'an opportunity is taking shape.',
  'your next coincidence is in the making.',
  'possibilities are finding their way to you.',
  'your intentions are finding their counterparts.',
];
const STATUS_LINE = STATUS_LINES[Math.floor(Math.random() * STATUS_LINES.length)];

type Page = { name: 'home' } | { name: 'intents' } | { name: 'intent'; intent: Intent } | { name: 'profile' };

/**
 * Index home, opened from ChatGPT's sidebar (global entrypoint), from a deep
 * link a card tapped, or on desktop from an index.network link (deepLink). Hermes' shape: a top nav (home with what
 * waits on you, intents, profile on the right), a centred page column, and
 * the person you pick in a pane on the right; on a narrow panel the pane
 * takes the whole width and "◂ back" returns.
 */
export function HomeView({ data, tick = 0 }: { data: Record<string, unknown>; tick?: number }) {
  const { displayMode, link } = useHost();
  const opportunities = (data.opportunities as Opportunity[] | undefined) ?? [];
  const intents = (data.intents as Intent[] | undefined) ?? [];
  const questions = waitingQuestions(data);
  const profile = data.profile as Profile | undefined;
  const missing = (data.missing as string[] | undefined) ?? [];
  const moves = (data.moves as Moves | undefined) ?? {};
  // Where to open: a deep link (an Index web path) or what open_index was asked for.
  const open = targetOf(link) ?? (data.open as IndexTarget | undefined) ?? null;
  const [focus, setFocus] = useState<Opportunity | null>((data.focus as Opportunity | null | undefined) ?? null);
  const target = (): { page: Page; person: Opportunity | null } => {
    const intent = open?.intentId ? intents.find((i) => i.id === open.intentId) : undefined;
    const page: Page = intent ? { name: 'intent', intent }
      : open?.page === 'intents' ? { name: 'intents' }
      : open?.page === 'profile' ? { name: 'profile' }
      : { name: 'home' };
    const wanted = wantedOpportunity();
    const listed = open?.personId ? opportunities.find((o) => o.peer.userId === open.personId) : undefined;
    const person = listed ?? (wanted ? opportunities.find((o) => o.id === wanted || o.id.startsWith(wanted)) ?? (focus?.id === wanted ? focus : null)
      // A payload that came after the first paint brings its resolved match along.
      ?? ((data.focus as Opportunity | null | undefined)?.id === wanted ? data.focus as Opportunity : null) : null);
    return { page, person };
  };
  // A person link whose match isn't in the list: the match open_index resolved for it.
  const wantedOpportunity = () => open?.opportunityId
    ?? (open?.personId ? (data.open as IndexTarget | undefined)?.opportunityId : undefined);
  const [page, setPage] = useState<Page>(() => target().page);
  const [person, setPerson] = useState<Opportunity | null>(() => target().person);
  // Every new link lands in this same app: follow it.
  const openKey = JSON.stringify(open);
  useEffect(() => {
    const next = target();
    setPage(next.page);
    setPerson(next.person);
    // A match that isn't in the list (closed, or past the first page): fetch it.
    const fetchMatch = (opportunityId: string) => callTool('get_opportunity', { opportunityId })
      .then((payload) => { const one = payload.opportunity as Opportunity; setFocus(one); setPerson(one); });
    const wanted = wantedOpportunity();
    if (wanted && !next.person) {
      void fetchMatch(wanted).catch(() => undefined);
    } else if (open?.personId && !next.person) {
      // A person link this payload didn't resolve: find your match with them.
      void callTool('get_person', { userId: open.personId, opportunitiesOnly: true })
        .then((payload) => {
          const order = ['pending', 'negotiating', 'accepted', 'rejected', 'expired'];
          const ids = ((payload.opportunities as { id: string; status: string }[] | undefined) ?? [])
            .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
          return ids[0] ? fetchMatch(ids[0].id) : undefined;
        })
        .catch(() => undefined);
    }
  }, [openKey]);
  // The panel's label (ChatGPT reads document.title): the person you're looking at, else Index.
  useEffect(() => { document.title = person?.peer.name || 'Index'; }, [person?.peer.name]);
  const [showTalking, setShowTalking] = useState(false);
  const d = useDecisions();

  const yours = opportunities.filter((o) => awaiting(o) && d.decided[o.id] !== 'rejected');
  const talking = talkingPeople(opportunities.filter((o) => o.status === 'negotiating'), moves);
  const chats = opportunities.filter((o) => !awaiting(o) && o.status !== 'negotiating' && stateOf(o).tone === 'live');
  const needsYou = questions.length + yours.filter((o) => !d.decided[o.id]).length;
  const go = (next: Page) => { setPage(next); setPerson(null); };

  const tab = (name: 'home' | 'intents', label: string, badge?: preact.ComponentChildren) => {
    // On an intent's page "◂ intents" leads back, so the tab stays plain.
    const on = page.name === name;
    return (
      <button type="button" class={`ix-topnav-tab${on ? ' on' : ''}`} aria-current={on ? 'page' : undefined} onClick={() => go({ name })}>
        {label}{badge}
      </button>
    );
  };

  const home = (
    <PageCol
      title={<>{profile?.name ? `hi ${firstName(profile.name).toLowerCase()}.` : 'hi.'} {STATUS_LINE}</>}
      actions={<button type="button" class="ix-btn go" onClick={() => say('I want to start a new intent on Index. Help me put it into words.')}>+ new intent</button>}
    >
      <DecisionNotes d={d} />
      {questions.length > 0 && (
        <>
          <SecHead>agents are asking you · {questions.length}</SecHead>
          <QuestionList items={questions} empty={false} />
        </>
      )}
      {yours.length > 0 && (
        <>
          <SecHead>agents agreed. your call · {yours.length}</SecHead>
          {yours.map((o) => <PersonCard key={o.id} o={o} d={d} on={person?.id === o.id} onOpen={setPerson} />)}
        </>
      )}
      {chats.length > 0 && (
        <>
          <SecHead>chats open · {chats.length}</SecHead>
          {chats.map((o) => <PersonCard key={o.id} o={o} d={d} on={person?.id === o.id} onOpen={setPerson} />)}
        </>
      )}
      {talking.length > 0 && (
        <>
          <SecHead right={<button type="button" class="ix-open" onClick={() => setShowTalking(!showTalking)}>{showTalking ? 'hide ▴' : 'show ▾'}</button>}>in progress</SecHead>
          <FaceStrip people={talking.map((o) => o.peer)} onClick={() => setShowTalking(!showTalking)}
            text={`your agent is talking with ${talking.length} ${talking.length === 1 ? 'person' : 'people'}`} />
          {showTalking && talking.map((o) => <PersonCard key={o.id} o={o} d={d} move={moves[o.id]} on={person?.id === o.id} onOpen={setPerson} />)}
        </>
      )}
      {!questions.length && !yours.length && !chats.length && !talking.length && (
        <div class="ix-empty">nothing waiting on you. your agent keeps looking.</div>
      )}
    </PageCol>
  );

  const main = page.name === 'home' ? home
    : page.name === 'intents' ? (
      <PageCol title="intents" sub="what you're looking for. your agent works on each one.">
        <IntentList items={intents} onOpen={(intent) => go({ name: 'intent', intent })} />
      </PageCol>
    )
    : page.name === 'intent' ? (
      <IntentPage intent={intents.find((i) => i.id === page.intent.id) ?? page.intent} tick={tick} moves={moves} d={d} picked={person?.id} onPick={setPerson} onBack={() => go({ name: 'intents' })} />
    )
    : (
      <PageCol title="profile" sub="what other people's agents read before suggesting a meeting.">
        {profile ? <ProfileCard profile={profile} missing={missing} /> : <div class="ix-empty">no profile yet.</div>}
      </PageCol>
    );

  const waitingIntents = intents.filter((i) => i.status === 'active' && !i.archived).length;
  return (
    <div class={`ix-app${displayMode === 'inline' ? ' ix-inline' : ''}`}>
      {/* One intent is a page of its own: no nav, "◂ intents" leads back. */}
      {page.name !== 'intent' && <header class="ix-topnav">
        <nav class="ix-topnav-tabs">
          {tab('home', 'home', needsYou > 0 && <span class="ix-badge">{needsYou}</span>)}
          {tab('intents', 'intents', waitingIntents > 0 && <span class="ix-badge soft">{waitingIntents}</span>)}
        </nav>
        <PersonMenu name={profile?.name ? firstName(profile.name).toLowerCase() : 'you'} on={page.name === 'profile'}
          gaps={missing.length > 0} web={webOrigin(profile?.url)} onProfile={() => go({ name: 'profile' })} />
      </header>}
      <Workspace main={main} pane={person && <PersonPane o={person} d={d} onClose={() => setPerson(null)} />} />
    </div>
  );
}

/** Index web's origin, read from the profile link (dev or prod); index.network otherwise. */
function webOrigin(url?: string): string {
  try { return url ? new URL(url).origin : 'https://index.network'; } catch { return 'https://index.network'; }
}

/** The rest of Index web's menu, opened in the browser. */
const WEB_PLACES: [label: string, path: string][] = [
  ['conversations', '/chat'], ['introduce', '/introduce'], ['networks', '/networks'], ['settings', '/settings'],
];

/** Your name on the right: your profile here, then the places that live on Index web. */
function PersonMenu({ name, on, gaps, web, onProfile }: { name: string; on: boolean; gaps: boolean; web: string; onProfile: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('click', close); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const pick = (fn: () => void) => (event: Event) => { event.stopPropagation(); setOpen(false); fn(); };
  return (
    <div class="ix-menu-wrap">
      <button type="button" class={`ix-topnav-tab${on || open ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open}
        onClick={(event) => { event.stopPropagation(); setOpen(!open); }}>
        {name}
        {gaps && <span class="ix-dot" aria-label="profile has gaps" />}
        <span class="ix-caret">▾</span>
      </button>
      {open && (
        <div class="ix-menu" role="menu">
          <button type="button" role="menuitem" class="ix-menu-item" onClick={pick(onProfile)}>
            profile{gaps && <span class="ix-dot" />}
          </button>
          <div class="ix-menu-sep">on index.network</div>
          {WEB_PLACES.map(([label, path]) => (
            <button key={path} type="button" role="menuitem" class="ix-menu-item" onClick={pick(() => void openLink(`${web}${path}`))}>
              {label}<span class="ix-menu-out">↗</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
