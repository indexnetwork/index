import { useEffect, useState } from 'preact/hooks';

import { callTool, tellModel } from '../bridge';
import { PageCol, SecHead } from '../ui';
import { DecisionNotes, FaceStrip, PersonCard, awaiting, talkingPeople, type Decisions, type Moves, type Opportunity } from './opportunities';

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
export function IntentPage({ intent, tick = 0, moves = {}, onBack, onPick, picked, d }: {
  intent: Intent; tick?: number; moves?: Moves; onBack: () => void; onPick: (o: Opportunity) => void; picked?: string; d: Decisions;
}) {
  const [matches, setMatches] = useState<Opportunity[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setMatches(null);
    setError('');
    void tellModel(`The owner opened their intent "${intentLabel(intent)}" (intent ${intent.id}).`);
  }, [intent.id]);
  // Loads on open, then again each time the app reloads (tick), so new matches appear on their own.
  useEffect(() => {
    let live = true;
    callTool('list_opportunities', { intentId: intent.id })
      .then((done) => { if (live) { setMatches((done.opportunities as Opportunity[]) ?? []); setError(''); } })
      .catch((failure: Error) => { if (live && tick === 0) setError(failure.message); });
    return () => { live = false; };
  }, [intent.id, tick]);

  const yours = (matches ?? []).filter(awaiting);
  const talking = talkingPeople((matches ?? []).filter((o) => o.status === 'negotiating'), moves);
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
          {talking.map((o) => <PersonCard key={o.id} o={o} d={d} move={moves[o.id]} on={picked === o.id} onOpen={onPick} />)}
        </>
      )}
    </PageCol>
  );
}

