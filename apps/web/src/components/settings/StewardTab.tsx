import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { useAuthContext } from '@/contexts/AuthContext';
import type { StewardChatMessage } from '@/services/networks';
import { log } from '@/lib/logger';

const logger = log.ui.from('StewardTab');
/** How often the open chat asks for new messages. */
const POLL_MS = 5000;

interface StewardTabProps {
  networkId: string;
  networkService: ReturnType<typeof import('@/contexts/APIContext').useNetworks>;
  error: (msg: string) => void;
}

/** The text of a message, or an empty string. */
function textOf(message: StewardChatMessage): string {
  return message.parts?.find((p) => p.text)?.text ?? '';
}

const DECIDED: Record<string, string> = { admit: 'let in', waitlist: 'waitlisted', block: 'kept out' };

/** Long intents read as their first line or so. */
function clip(text: string, max = 180): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * A steward decision, said in full: who, what was decided, and either who
 * here they match and on what, or why not.
 */
function DecisionLine({ about, viewerId, color = 'var(--ink-2)' }: { about: NonNullable<StewardChatMessage['about']>; viewerId?: string; color?: string }) {
  const decided = about.decision === 'admit' && about.reason === 'A match arrived'
    ? 'let in from the waitlist'
    : DECIDED[about.decision ?? ''] ?? about.decision;
  const muted = { color: 'var(--ink-2)' } as const;
  // One intent can match several members: say it once, with each match under it.
  const groups = [...about.matches.reduce((byWants, match) => {
    byWants.set(match.wants, [...(byWants.get(match.wants) ?? []), match]);
    return byWants;
  }, new Map<string, typeof about.matches>())];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span><strong style={{ fontWeight: 600 }}><ProfileLink userId={about.userId}>{about.name}</ProfileLink></strong>{decided && <span style={{ color }}> · {decided}</span>}</span>
      {groups.length > 0 ? groups.map(([wants, matches]) => (
        <div key={wants} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span><span style={muted}>wants </span>{clip(wants)}</span>
          {matches.map((match, index) => (
            <span key={index}><span style={muted}>matches {match.with.userId === viewerId ? 'you' : <ProfileLink userId={match.with.userId}>{match.with.name}</ProfileLink>}: </span>{clip(match.theirs)}</span>
          ))}
        </div>
      )) : about.reason && <span style={muted}>{about.reason.charAt(0).toLowerCase() + about.reason.slice(1)}</span>}
    </div>
  );
}

/**
 * The steward's chat with the network's owners. Undo and yes/no happen by
 * replying here in words, so there are no buttons besides send.
 */
export default function StewardTab({ networkId, networkService, error }: StewardTabProps) {
  const { user } = useAuthContext();
  const [messages, setMessages] = useState<StewardChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const endRef = useRef<HTMLDivElement>(null);
  const lastIdRef = useRef<string | undefined>(undefined);

  /** Fetch what is new since the last message we hold and add it. */
  const refresh = useCallback(async () => {
    const fresh = await networkService.getStewardChat(networkId, lastIdRef.current);
    if (fresh.length === 0) return;
    setMessages((prev) => {
      const seen = new Set(prev.map((m) => m.id));
      const added = fresh.filter((m) => !seen.has(m.id));
      return added.length ? [...prev, ...added] : prev;
    });
    lastIdRef.current = fresh[fresh.length - 1].id;
  }, [networkId, networkService]);

  useEffect(() => {
    let cancelled = false;
    lastIdRef.current = undefined;
    setMessages([]);
    setLoading(true);
    const poll = async () => {
      try {
        await refresh();
      } catch (err) {
        logger.error('Error reading the steward chat', { error: err });
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [refresh]);

  // Who else writes here: other owners and admins, named so their words are never taken for the steward's.
  const unnamed = [...new Set(messages.filter((m) => m.role === 'user' && m.senderId !== user?.id && !names.has(m.senderId)).map((m) => m.senderId))].sort().join(',');
  useEffect(() => {
    if (!unnamed) return;
    let cancelled = false;
    networkService.getStewardMembers(networkId)
      .then((members) => { if (!cancelled) setNames(new Map(members.map((m) => [m.userId, m.name]))); })
      .catch((err) => logger.error('Error reading member names', { error: err }));
    return () => { cancelled = true; };
  }, [networkId, networkService, unnamed]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length]);

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await networkService.postStewardChat(networkId, body);
      setText('');
      await refresh();
    } catch (err) {
      logger.error('Error posting to the steward chat', { error: err });
      error(err instanceof Error && err.message ? err.message : 'Failed to send');
    } finally {
      setSending(false);
    }
  };

  const shown = messages.filter((m) => textOf(m).trim());
  const tally = shown.reduce<Record<string, number>>((acc, m) => {
    const d = m.about?.decision;
    if (d && DECIDED[d]) acc[d] = (acc[d] ?? 0) + 1;
    return acc;
  }, {});
  const tallyLine = (['admit', 'waitlist', 'block'] as const).filter((d) => tally[d]).map((d) => `${DECIDED[d]} ${tally[d]}`).join(' · ');
  const lastAbout = [...shown].reverse().find((m) => m.about)?.about;
  const example = lastAbout ? `undo ${lastAbout.name.split(' ')[0]}` : 'undo a decision';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e6e6e6', borderRadius: 2, background: '#fff', height: 'min(560px, calc(100vh - 240px))', minHeight: 300 }}>
      <div style={{ padding: '9px 16px', borderBottom: '1px solid #e6e6e6', fontFamily: 'var(--mac-sans)', fontSize: 12, color: 'var(--ink-2)', display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <span>{tallyLine ? <>recent: <span style={{ color: 'var(--ink)' }}>{tallyLine}</span></> : 'no decisions yet'}</span>
        <span>reply in words to undo anything</span>
      </div>
      <div className="mac-scroll" style={{ flex: 1, overflowY: 'auto', padding: '4px 16px 14px' }}>
        {!loading && shown.length === 0 && (
          <p style={{ margin: '14px 0 0', fontFamily: 'var(--mac-sans)', fontSize: 13, lineHeight: 1.45, color: 'var(--ink-2)' }}>
            Nothing yet. The steward posts here when it lets someone in or waitlists them.
          </p>
        )}
        {shown.map((message, index) => {
          const day = dayLabel(message.createdAt);
          const newDay = index === 0 || dayLabel(shown[index - 1].createdAt) !== day;
          return (
            <div key={message.id}>
              {newDay && <DayDivider label={day} />}
              {message.about
                ? <DecisionRow about={message.about} at={message.createdAt} viewerId={user?.id} />
                : <ChatLine message={message} isOwn={message.role === 'user' && message.senderId === user?.id} label={message.role === 'agent' ? 'steward' : <ProfileLink userId={message.senderId}>{names.get(message.senderId) ?? 'another owner'}</ProfileLink>} />}
            </div>
          );
        })}
        <div ref={endRef} />
      </div>

      <form onSubmit={(e) => { e.preventDefault(); void send(); }} style={{ borderTop: '1px solid #e6e6e6', background: '#fff', padding: '8px 12px', display: 'flex', gap: 10, alignItems: 'flex-end' }}>
        <textarea
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
          placeholder={`write to the steward… e.g. ${example}`}
          disabled={sending}
          style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', resize: 'none', fontFamily: 'var(--mac-sans)', fontSize: 13, lineHeight: 1.4, background: 'transparent', padding: '4px 0' }}
        />
        <button type="submit" disabled={!text.trim() || sending} aria-label="send" title="send" style={{ background: 'none', border: 'none', padding: 0, cursor: text.trim() ? 'pointer' : 'default', color: text.trim() ? '#111' : '#b9b3a4' }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="square">
            <line x1="12" y1="20" x2="12" y2="5" />
            <polyline points="5,12 12,5 19,12" />
          </svg>
        </button>
      </form>
    </div>
  );
}

/** A person's name that opens their profile. */
function ProfileLink({ userId, children }: { userId: string; children: ReactNode }) {
  return (
    <Link to={`/u/${userId}`} title="view profile" style={{ color: 'inherit', textDecoration: 'underline', textDecorationColor: 'var(--ink-3)', textUnderlineOffset: 2 }}>
      {children}
    </Link>
  );
}

const sans = { fontFamily: 'var(--mac-sans)', fontSize: 13, lineHeight: 1.45 } as const;
const time = { fontFamily: 'var(--mac-mono)', fontSize: 11, color: 'var(--ink-3)', whiteSpace: 'nowrap' } as const;

/** today, yesterday, or the date. */
function dayLabel(iso: string): string {
  const d = new Date(iso);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }).toLowerCase();
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function DayDivider({ label }: { label: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '14px 0 4px', fontFamily: 'var(--mac-sans)', fontSize: 11, color: 'var(--ink-3)' }}>
      <span>{label}</span>
      <span style={{ flex: 1, height: 1, background: '#eeeeec' }} />
    </div>
  );
}

const OUTCOME_COLOR: Record<string, string> = { admit: 'var(--ink)', waitlist: 'var(--ink-2)', block: 'var(--ink-warn)' };

/** One steward decision as a log row: who, what, when, then why. */
function DecisionRow({ about, at, viewerId }: { about: NonNullable<StewardChatMessage['about']>; at: string; viewerId?: string }) {
  return (
    <div style={{ ...sans, padding: '9px 0', borderBottom: '1px solid #f0f0ee' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <DecisionLine about={about} viewerId={viewerId} color={OUTCOME_COLOR[about.decision ?? ''] ?? 'var(--ink-2)'} />
        </div>
        <span style={time}>{clock(at)}</span>
      </div>
    </div>
  );
}

/** Owners' and the steward's own words, as chat. */
function ChatLine({ message, isOwn, label }: { message: StewardChatMessage; isOwn: boolean; label: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: isOwn ? 'flex-end' : 'flex-start', gap: 3, margin: '10px 0' }}>
      <span style={{ display: 'flex', gap: 8, fontFamily: 'var(--mac-sans)', fontSize: 11, color: 'var(--ink-2)' }}>
        {!isOwn && <span>{label}</span>}
        <span style={time}>{clock(message.createdAt)}</span>
      </span>
      <div className="wb-chat" style={{
        ...sans,
        maxWidth: '82%',
        border: isOwn ? '1px solid #111' : '1px solid #e6e6e6',
        background: isOwn ? '#111' : '#f7f7f5',
        color: isOwn ? '#fff' : 'var(--ink)',
        padding: '7px 11px',
        borderRadius: 2,
      }}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> }}
        >
          {textOf(message)}
        </ReactMarkdown>
      </div>
    </div>
  );
}
