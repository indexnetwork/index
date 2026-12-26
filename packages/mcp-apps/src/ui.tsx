import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

import { openWeb } from './bridge';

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
export function InlineHead({ children, href = '/' }: { children: ComponentChildren; href?: string }) {
  return (
    <SecHead right={<button type="button" class="ix-open" onClick={() => openWeb(href)}>open in index ›</button>}>
      {children}
    </SecHead>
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
