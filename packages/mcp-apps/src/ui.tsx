import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

import { openInIndex, type IndexTarget } from './bridge';

export type Person = { userId?: string; id?: string; name?: string | null; avatar?: string | null };

export const firstName = (name?: string | null) => (name || 'them').split(' ')[0]!;

export function Avatar({ person, size }: { person: Person; size?: 'lg' | 'xl' }) {
  const [broken, setBroken] = useState(false);
  const initials = (person.name || '?').split(/\s+/).map((part) => part[0]).slice(0, 2).join('');
  return (
    <span class={`ix-av${size ? ` ${size}` : ''}`} aria-hidden="true">
      {person.avatar && !broken ? <img src={person.avatar} alt="" onError={() => setBroken(true)} /> : initials}
    </span>
  );
}

/** A section head, like the web's ListHead: "agents agreed. your call · 2", with a fold or "open ⤢" on the right. */
export function SecHead({ children, right }: { children: ComponentChildren; right?: ComponentChildren }) {
  return <div class="ix-sec"><span>{children}</span>{right}</div>;
}

/** The inline card's head: the section, and "open in index ›" to see it in the Index app beside the chat. */
export function InlineHead({ children, open, line }: { children: ComponentChildren; open?: IndexTarget; line?: string }) {
  return (
    <SecHead right={<button type="button" class="ix-open" onClick={() => openInIndex(open ?? {}, line ?? 'open index')}>open in index ›</button>}>
      {children}
    </SecHead>
  );
}

/** A page on its own (web PageView): a centred column, its title, an optional back link and line under it. */
export function PageCol({ title, actions, sub, back, children }: {
  title?: ComponentChildren; actions?: ComponentChildren; sub?: ComponentChildren;
  back?: { label: string; onClick: () => void }; children: ComponentChildren;
}) {
  return (
    <div class="ix-col">
      {(title !== undefined || back) && (
        <header class="ix-page-head">
          {back && <button type="button" class="ix-back" onClick={back.onClick}>◂ {back.label}</button>}
          {title !== undefined && <div class="ix-page-row"><h1 class="ix-page-title">{title}</h1>{actions}</div>}
          {sub && <div class="ix-page-sub">{sub}</div>}
        </header>
      )}
      {children}
    </div>
  );
}

/** Narrow (the side panel, a phone): the pane slides over the page instead of sitting beside it. */
export function useNarrow(limit = 680) {
  const [narrow, setNarrow] = useState(() => window.innerWidth < limit);
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < limit);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [limit]);
  return narrow;
}

/**
 * The workspace (Hermes idx-workspace): the page, and the person you picked
 * in a sidebar on the right. The sidebar is always a sidebar: beside the
 * page when there's room, over its right side when there isn't.
 */
export function Workspace({ main, pane, onDismiss }: { main: ComponentChildren; pane?: ComponentChildren | null; onDismiss?: () => void }) {
  const narrow = useNarrow();
  return (
    <div class={`ix-workspace${narrow ? ' narrow' : ''}`}>
      <main class="ix-main">{main}</main>
      {pane && narrow && <div class="ix-scrim" onClick={onDismiss} aria-hidden="true" />}
      {pane}
    </div>
  );
}

/** What a pass or an answer waits behind: a few seconds of "undo", like the web app. */
export function useUndo() {
  const [pending, setPending] = useState<{ label: string; run: () => void; cancel: () => void } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const later = (label: string, run: () => void, cancel: () => void) => {
    window.clearTimeout(timer.current);
    pending?.run();
    setPending({ label, run, cancel });
    timer.current = window.setTimeout(() => { setPending(null); run(); }, 4000);
  };
  const toast = pending && (
    <div class="ix-toast" role="status">
      <span>{pending.label}</span>
      <button type="button" class="ix-link" onClick={() => { window.clearTimeout(timer.current); pending.cancel(); setPending(null); }}>undo</button>
    </div>
  );
  return { later, toast };
}

export function ago(iso?: string | null): string {
  if (!iso) return '';
  const minutes = Math.max(1, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
