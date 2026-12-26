import { openWeb } from '../bridge';
import { InlineHead } from '../ui';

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

/** list_intents and get_intent: rows in the chat; a tap opens that intent's page in the Index app. */
export function IntentsView({ data }: { data: Record<string, unknown> }) {
  const items = (data.intents as Intent[] | undefined) ?? (data.intent ? [data.intent as Intent] : []);
  return (
    <div class="ix-inline">
      <InlineHead href="/intents">intents · {items.length}</InlineHead>
      <IntentList items={items} onOpen={(i) => openWeb(i.url ?? `/i/${i.id}`)} />
    </div>
  );
}
