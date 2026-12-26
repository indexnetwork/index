import { useEffect, useState } from 'preact/hooks';

import { callTool, requestMode, tellModel, useHost } from '../bridge';
import { InlineHead, PageCol, SecHead, Workspace } from '../ui';
import { DecisionNotes, FaceStrip, PersonCard, PersonPane, awaiting, useDecisions, type Opportunity } from './opportunities';

export type Intent = {
  id: string;
  url?: string;
  description?: string | null;
  summary?: string | null;
  status: string;
  archived?: boolean;
  waitingOpportunityCount?: number;
  networks?: { id?: string; title?: string; name?: string }[] | string[];
};

export const intentLabel = (i: Intent) => (i.summary || i.description || 'Untitled intent').replace(/\s+/g, ' ').trim();
const paused = (i: Intent) => i.archived ? 'archived' : i.status !== 'active' ? i.status.toLowerCase() : null;

/** The intents list (web /intents): one row each, waiting count, a chevron into the intent. */
export function IntentList({ items, onOpen }: { items: Intent[]; onOpen: (i: Intent) => void }) {
  if (!items.length) return <div class="ix-empty">no intents yet. tell chatgpt what you&apos;re working on and who could help.</div>;
  return (
    <>
      {items.map((intent) => {
        const waiting = intent.waitingOpportunityCount ?? 0;
        const off = paused(intent);
        return (
          <div key={intent.id} class="ix-irow" onClick={() => onOpen(intent)} role="button">
            <span class="ix-irow-t">{intentLabel(intent)}</span>
            {off && <span class="ix-pill">{off}</span>}
            {waiting > 0 && <span class="ix-count">{waiting}</span>}
            <span class="ix-irow-chev">›</span>
          </div>
        );
      })}
    </>
  );
}

/**
 * One intent's page (web /i/:id): "◂ intents", its words, then the same
 * sections home has, for this intent only. Picking a person opens the pane.
 */
export function IntentPage({ intent, onBack, onPick, picked, d }: {
  intent: Intent; onBack: () => void; onPick: (o: Opportunity) => void; picked?: string; d: ReturnType<typeof useDecisions>;
}) {
  const [matches, setMatches] = useState<Opportunity[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void tellModel(`The owner opened their intent "${intentLabel(intent)}" (intent ${intent.id}).`);
    callTool('list_opportunities', { intentId: intent.id })
      .then((done) => setMatches((done.opportunities as Opportunity[]) ?? []))
      .catch((failure: Error) => setError(failure.message));
  }, [intent.id]);

  const yours = (matches ?? []).filter(awaiting);
  const talking = (matches ?? []).filter((o) => o.status === 'negotiating');
  const off = paused(intent);
  return (
    <PageCol back={{ label: 'intents', onClick: onBack }} title={intentLabel(intent)}
      sub={<>{off ? `${off} · your agent isn't looking` : 'your agent is looking'}</>}>
      <DecisionNotes d={d} />
      {error && <div class="ix-err" role="alert">{error}</div>}
      {!matches && !error && <div class="ix-empty">loading…</div>}
      {matches && !yours.length && !talking.length && <div class="ix-empty">nothing for this intent yet. your agent keeps looking.</div>}
      {yours.length > 0 && (
        <>
          <SecHead>agents agreed. your call · {yours.length}</SecHead>
          {yours.map((o) => <PersonCard key={o.id} o={o} d={d} on={picked === o.id} onOpen={onPick} />)}
        </>
      )}
      {talking.length > 0 && (
        <>
          <SecHead>in progress</SecHead>
          <FaceStrip people={talking.map((o) => o.peer)} text={`your agent is talking with ${talking.length} ${talking.length === 1 ? 'person' : 'people'}`} />
          {talking.map((o) => <PersonCard key={o.id} o={o} d={d} on={picked === o.id} onOpen={onPick} />)}
        </>
      )}
    </PageCol>
  );
}

/** list_intents and get_intent: rows inline; an intent opens fullscreen as its own page. */
export function IntentsView({ data }: { data: Record<string, unknown> }) {
  const { displayMode } = useHost();
  const items = (data.intents as Intent[] | undefined) ?? (data.intent ? [data.intent as Intent] : []);
  const [open, setOpen] = useState<Intent | null>(null);
  const [person, setPerson] = useState<Opportunity | null>(null);
  const d = useDecisions();

  if (displayMode === 'inline' || !open) {
    return (
      <div class={displayMode === 'inline' ? 'ix-inline' : 'ix-full'}>
        <InlineHead>intents · {items.length}</InlineHead>
        <IntentList items={items} onOpen={(i) => { setOpen(i); void requestMode('fullscreen'); }} />
      </div>
    );
  }
  return (
    <div class="ix-full">
      <Workspace
        main={<IntentPage intent={open} d={d} picked={person?.id} onPick={setPerson} onBack={() => { setOpen(null); setPerson(null); }} />}
        pane={person && <PersonPane o={person} d={d} onClose={() => setPerson(null)} />}
        onDismiss={() => setPerson(null)}
      />
    </div>
  );
}
