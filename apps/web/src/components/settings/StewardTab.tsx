import { useCallback, useEffect, useRef, useState } from 'react';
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
function DecisionLine({ about, viewerId }: { about: NonNullable<StewardChatMessage['about']>; viewerId?: string }) {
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
      <span><strong style={{ fontWeight: 600 }}>{about.name}</strong>{decided && <span style={muted}> · {decided}</span>}</span>
      {groups.length > 0 ? groups.map(([wants, matches]) => (
        <div key={wants} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span><span style={muted}>wants </span>{clip(wants)}</span>
          {matches.map((match, index) => (
            <span key={index}><span style={muted}>matches {match.with.userId === viewerId ? 'you' : match.with.name}: </span>{clip(match.theirs)}</span>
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e6e6e6', borderRadius: 2, background: '#fff', height: 'min(520px, calc(100vh - 260px))', minHeight: 280 }}>
      <div className="mac-scroll" style={{ flex: 1, overflowY: 'auto', padding: '14px 16px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {!loading && shown.length === 0 && (
            <span style={{ fontFamily: 'var(--mac-sans)', fontSize: 13, lineHeight: 1.45, color: 'var(--ink-2)' }}>
              Nothing yet. The steward posts here when it lets someone in or waitlists them.
            </span>
          )}
          {shown.map((message) => {
            const isOwn = message.role === 'user' && message.senderId === user?.id;
            const label = message.role === 'agent' ? 'steward' : isOwn ? null : (names.get(message.senderId) ?? 'another owner');
            return (
              <div key={message.id} style={{ display: 'flex', flexDirection: 'column', alignItems: isOwn ? 'flex-end' : 'flex-start', gap: 3 }}>
                {label && (
                  <span style={{ fontFamily: 'var(--mac-sans)', fontSize: 11, lineHeight: 1.2, color: 'var(--ink-2)' }}>{label}</span>
                )}
                <div className="wb-chat" style={{
                  maxWidth: '82%',
                  border: '1px solid #000',
                  background: isOwn ? '#000' : '#fff',
                  color: isOwn ? '#fff' : '#000',
                  padding: '8px 11px',
                  fontFamily: 'var(--mac-sans)', fontSize: 13, lineHeight: 1.4,
                  boxShadow: isOwn ? 'none' : 'inset 1px 1px 0 #fff, inset -1px -1px 0 var(--ink-3)',
                }}>
                  {message.about ? <DecisionLine about={message.about} viewerId={user?.id} /> : <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> }}
                  >
                    {textOf(message)}
                  </ReactMarkdown>}
                </div>
              </div>
            );
          })}
          <div ref={endRef} />
        </div>
      </div>

      <form onSubmit={(e) => { e.preventDefault(); void send(); }} style={{ borderTop: '1px solid #000', background: '#fff', padding: '7px 12px 8px', display: 'flex', gap: 10, alignItems: 'flex-end' }}>
        <textarea
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
          placeholder="write to the steward…"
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
