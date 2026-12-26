import { useEffect, useState } from 'preact/hooks';

import { callTool, openInIndex, tellModel } from '../bridge';
import { InlineHead, PageCol, SecHead } from '../ui';
import { DecisionNotes, FaceStrip, PersonCard, awaiting, type Decisions, type Opportunity } from './opportunities';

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
  intent: Intent; onBack: () => void; onPick: (o: Opportunity) => void; picked?: string; d: Decisions;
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

/** list_intents and get_intent: rows in the chat; a tap opens that intent's page in the Index app. */
export function IntentsView({ data }: { data: Record<string, unknown> }) {
  const items = (data.intents as Intent[] | undefined) ?? (data.intent ? [data.intent as Intent] : []);
  return (
    <div class="ix-inline">
      <InlineHead open={{ page: 'intents' }} line="open my intents in index">intents · {items.length}</InlineHead>
      <IntentList items={items} onOpen={(i) => openInIndex({ intentId: i.id }, `open "${intentLabel(i)}" in index`)} />
    </div>
  );
}
