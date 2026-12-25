import { actionLink, appLink, morningOffLink } from '../../app-link';
import { escapeHtml, sanitizeUrlForHref } from '../../escapeHtml';
import { knownLine } from '../../personal-agent/morning';

export interface MorningBriefParams {
  viewerId: string;
  name: string;
  talked: number;
  /** Your agent's lines after the greeting, about what your intents did. */
  opening: string;
  /** `org` is named beside them in the subject. */
  waiting: { opportunityId: string; userId: string; name: string; context: string | null; fresh: boolean; org?: string | null }[];
  /**
   * Waiting on the owner, but with someone they already said yes to. `mutual`
   * when that person said yes too. Listed apart; never sent for on their own.
   */
  connected?: { userId: string; name: string; context: string | null; hasChat: boolean; noReply: boolean; mutual: boolean }[];
  /** Question groups not emailed before, each linked to Home with /q/<id>. */
  questions: { text: string; url: string }[];
  /**
   * People the owner can help by introducing one of their contacts, best
   * first. Listed last; never sent for on their own.
   */
  help?: { userId: string; name: string; intent: string; contacts: string[] }[];
  appUrl: string;
  /** True when a reply to this email reaches the personal agent. */
  replyable?: boolean;
}

export interface MorningBriefEmail {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
}

export const MAX_WAITING = 3;
/** As many as Home shows under "you can help". */
export const MAX_HELP = 3;
const MAX_QUESTIONS = 3;

/**
 * Names who is waiting, as what the agents agreed: "Your agents agreed you should talk
 * with A (Org)", "…A and B", "…A, B and others". Never says they want to meet:
 * only the agents agreed so far.
 * Falls back to a count if a name is missing.
 */
const meetSubject = (people: { name: string; org?: string | null }[], more: boolean): string => {
  const names = people.map((person) => person.name.trim());
  if (names.some((name) => !name)) return `Your agents agreed you should talk with ${names.length} people`;
  const named = people.map((person, index) => (person.org ? `${names[index]} (${person.org})` : names[index]));
  if (named.length === 1 && !more) return `Your agents agreed you should talk with ${named[0]}`;
  const all = more ? [...named, 'others'] : named;
  return `Your agents agreed you should talk with ${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
};

const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, length - 1).trimEnd()}…` : value);

/**
 * The daily brief, from the owner's personal agent: its opening, then code
 * lists who is waiting, what to answer and who they can help. Sent only when
 * someone new is waiting on the owner, or a question group is in it. Each
 * person appears once. Accept and pass are signed links that act without signing in.
 *
 * @returns Null when there is nothing to send.
 */
export const morningBriefTemplate = (p: MorningBriefParams): MorningBriefEmail | null => {
  const everyone = p.waiting;
  if (!p.questions.length && !everyone.some((person) => person.fresh)) return null;
  const firstName = p.name.trim().split(/\s+/)[0] || 'there';
  const waiting = everyone.slice(0, MAX_WAITING).map((person) => ({
    name: person.name,
    context: person.context ? clip(person.context, 90) : null,
    profile: appLink('u', person.userId),
    accept: actionLink(person.opportunityId, p.viewerId, 'accept'),
    pass: actionLink(person.opportunityId, p.viewerId, 'decline'),
  }));
  const more = everyone.length - waiting.length;
  const connected = (p.connected ?? []).map((person) => ({
    name: person.name,
    context: person.context ? clip(person.context, 90) : null,
    url: person.hasChat ? `${appLink('u', person.userId)}/chat` : appLink('u', person.userId),
    label: person.hasChat ? 'open chat ›' : 'view profile',
    status: `${person.mutual ? "You're already connected." : 'You already said yes to them.'}${person.noReply ? ' Their last message has no reply yet.' : ''}`,
  }));
  const questions = p.questions.slice(0, MAX_QUESTIONS);
  const help = (p.help ?? []).slice(0, MAX_HELP).map((person) => ({
    name: person.name,
    intent: person.intent ? clip(person.intent, 90) : null,
    profile: appLink('u', person.userId),
    known: knownLine(person.contacts),
  }));
  const helpHead = help.length === 1 ? 'One person you can help:' : `${help.length} people you can help:`;
  const introduceUrl = `${p.appUrl.replace(/\/+$/, '')}/introduce`;

  const shown = Math.min(everyone.length, MAX_WAITING);
  const subject = shown
    ? meetSubject(everyone.slice(0, MAX_WAITING), more > 0)
    :questions.length === 1 ? 'I have a question for you' : `I have ${Math.min(questions.length, MAX_QUESTIONS)} questions for you`;
  const opening = [
    p.opening.trim(),
    shown ? (shown === 1 ? 'Your agents agreed you should talk:' : `Your agents agreed you should talk with these ${shown} people:`) : '',
  ].filter(Boolean).join(' ');
  const ask = questions.length === 1 ? 'One thing I need from you.' : 'A few things I need from you.';

  const offUrl = morningOffLink(p.viewerId);
  const href = (url: string) => escapeHtml(sanitizeUrlForHref(url));
  const small = (url: string, label: string) => `<a href="${href(url)}" style="color: #999; font-size: 11px;">${escapeHtml(label)}</a>`;
  const act = (url: string, label: string) => `<a href="${href(url)}" style="color: #111; font-size: 12px;">${label}</a>`;
  const html = `<div style="font-family: 'SF Mono', Menlo, Consolas, 'Courier New', monospace; font-size: 13px; line-height: 1.7; color: #111; max-width: 560px;">
  <p>Good morning, ${escapeHtml(firstName)}.</p>
  ${questions.length ? `<p>${ask}</p>
  ${questions.map((q) => `<p style="margin: 0 0 14px;">${escapeHtml(q.text)}<br />${act(q.url, 'answer →')}</p>`).join('\n  ')}` : ''}
  ${opening ? `<p>${escapeHtml(opening)}</p>` : ''}
  ${waiting.map((person) => `<p style="margin: 0 0 14px;"><a href="${href(person.profile)}" style="color: #111; font-weight: bold; text-decoration: none;">${escapeHtml(person.name)}</a>${person.context ? `<span style="color: #666;">: ${escapeHtml(person.context)}</span>` : ''}<br />${act(person.accept, 'accept')} <span style="color: #ccc;">·</span> ${act(person.pass, 'pass')}</p>`).join('\n  ')}
  ${more ? `<p>${small(p.appUrl, 'and more')}</p>` : ''}
  ${connected.length ? `<p>From someone you already said yes to:</p>
  ${connected.map((person) => `<p style="margin: 0 0 14px;"><b>${escapeHtml(person.name)}</b>${person.context ? `<span style="color: #666;">: ${escapeHtml(person.context)}</span>` : ''}<br /><span style="color: #666; font-size: 12px;">${escapeHtml(person.status)}</span> ${act(person.url, escapeHtml(person.label))}</p>`).join('\n  ')}` : ''}
  ${help.length ? `<p>${helpHead}</p>
  ${help.map((person) => `<p style="margin: 0 0 14px;"><a href="${href(person.profile)}" style="color: #111; font-weight: bold; text-decoration: none;">${escapeHtml(person.name)}</a>${person.intent ? `<span style="color: #666;">: ${escapeHtml(person.intent)}</span>` : ''}${person.known ? `<br /><span style="color: #666; font-size: 12px;">${escapeHtml(person.known)}</span>` : ''}</p>`).join('\n  ')}
  <p>${act(introduceUrl, 'introduce them →')}</p>` : ''}
  <p>${p.replyable ? 'Reply to this email to answer me. ' : ''}I'll keep going in the background.<br />Your agent</p>
  <p style="color: #999; font-size: 11px; margin-top: 28px;">I only write when I need you. <a href="${href(offUrl)}" style="color: #999;">Turn off the daily brief</a></p>
</div>`;

  const text = [
    `Good morning, ${firstName}.`,
    ...(questions.length ? ['', ask, ...questions.flatMap((q) => ['', q.text, `Answer: ${q.url}`])] : []),
    ...(opening ? ['', opening] : []),
    ...waiting.flatMap((person) => ['', `${person.name}${person.context ? `: ${person.context}` : ''}`, `Accept: ${person.accept}`, `Pass: ${person.pass}`]),
    ...(more ? ['', `and more: ${p.appUrl}`] : []),
    ...(connected.length ? ['', 'From someone you already said yes to:',...connected.flatMap((person) => ['', `${person.name}${person.context ? `: ${person.context}` : ''}`, person.status, `${person.label}: ${person.url}`])] : []),
    ...(help.length ? ['', helpHead, ...help.flatMap((person) => ['', `${person.name}${person.intent ? `: ${person.intent}` : ''}`, ...(person.known ? [person.known] : [])]), '', `Introduce them: ${introduceUrl}`] : []),
    '',
    `${p.replyable ? 'Reply to this email to answer me. ' : ''}I'll keep going in the background.`,
    'Your agent',
    '',
    `I only write when I need you. Turn off the daily brief: ${offUrl}`,
  ].join('\n');

  return {
    subject,
    html,
    text,
    headers: { 'List-Unsubscribe': `<${offUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
};
