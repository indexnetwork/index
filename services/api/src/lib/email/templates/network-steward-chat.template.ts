import { escapeHtml, sanitizeUrlForHref } from '../../escapeHtml';
import type { StewardAbout } from '../../steward/steward-chat-about';

/** One line of the steward chat: a decision, or someone's words. */
export type StewardChatItem =
  | { kind: 'decision'; about: StewardAbout }
  | { kind: 'words'; senderName: string; text: string };

export interface NetworkStewardChatParams {
  recipientName: string;
  networkTitle: string;
  items: StewardChatItem[];
  /** The recipient, so a match with them reads "you". */
  recipientId: string;
  /** The network's steward tab. */
  url: string;
  /** Base of profile links, e.g. https://index.network. */
  appUrl: string;
  settingsUrl: string;
  /** True when replying to this email posts into the steward chat. */
  replyable?: boolean;
}

export interface NetworkStewardChatEmail {
  subject: string;
  html: string;
  text: string;
}

const DECIDED: Record<string, string> = { admit: 'let in', waitlist: 'waitlisted', block: 'kept out' };
const clip = (value: string, length = 180) => {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > length ? `${flat.slice(0, length - 1).trimEnd()}…` : flat;
};
const oneLine = (value: string) => value.replace(/[\r\n\t\f\v\0]+/g, ' ').trim();

function decidedOf(about: StewardAbout): string {
  if (about.decision === 'admit' && about.reason === 'A match arrived') return 'let in from the waitlist';
  return DECIDED[about.decision ?? ''] ?? about.decision ?? 'decided on';
}

/**
 * One email for what is new in a network's steward chat, oldest first:
 * the steward's decisions with who each person matches, and anything said.
 */
export const networkStewardChatTemplate = (p: NetworkStewardChatParams): NetworkStewardChatEmail => {
  const firstName = p.recipientName.trim().split(/\s+/)[0] || 'there';
  const network = oneLine(p.networkTitle).slice(0, 200);
  const decisions = p.items.filter((item): item is Extract<StewardChatItem, { kind: 'decision' }> => item.kind === 'decision');
  const tally = (['admit', 'waitlist', 'block'] as const)
    .map((d) => [d, decisions.filter((item) => item.about.decision === d).length] as const)
    .filter(([, n]) => n > 0)
    .map(([d, n]) => `${DECIDED[d]} ${n}`)
    .join(', ');
  const words = p.items.filter((item): item is Extract<StewardChatItem, { kind: 'words' }> => item.kind === 'words');
  const subject = decisions.length === 1
    ? `${network}: ${oneLine(decisions[0].about.name)} ${decidedOf(decisions[0].about)}`
    : decisions.length > 1
      ? `${network}: the steward ${tally}`
      : `${oneLine(words[words.length - 1]?.senderName ?? 'The steward')} in ${network}'s steward chat`;

  const href = (url: string) => escapeHtml(sanitizeUrlForHref(url));
  const profile = (userId: string) => `${p.appUrl}/u/${encodeURIComponent(userId)}`;
  const person = (userId: string, name: string) => `<a href="${href(profile(userId))}" style="color: #111;">${escapeHtml(name)}</a>`;
  const muted = 'color: #666;';

  const htmlItem = (item: StewardChatItem) => {
    if (item.kind === 'words') {
      return `<p style="color: #333;"><span style="${muted}">${escapeHtml(item.senderName)}:</span> ${escapeHtml(clip(item.text, 400))}</p>`;
    }
    const { about } = item;
    const lines = about.matches.length
      ? about.matches.map((m) => `<br /><span style="${muted}">wants</span> ${escapeHtml(clip(m.wants))}<br /><span style="${muted}">matches ${m.with.userId === p.recipientId ? 'you' : person(m.with.userId, m.with.name)}:</span> ${escapeHtml(clip(m.theirs))}`).join('')
      : about.reason ? `<br /><span style="${muted}">${escapeHtml(clip(about.reason))}</span>` : '';
    return `<p style="padding-bottom: 10px; border-bottom: 1px solid #eee;"><b>${person(about.userId, about.name)}</b> <span style="${about.decision === 'block' ? 'color: #b42318;' : muted}">· ${escapeHtml(decidedOf(about))}</span>${lines}</p>`;
  };
  const textItem = (item: StewardChatItem) => {
    if (item.kind === 'words') return `${item.senderName}: ${clip(item.text, 400)}`;
    const { about } = item;
    const lines = about.matches.length
      ? about.matches.flatMap((m) => [`  wants ${clip(m.wants)}`, `  matches ${m.with.userId === p.recipientId ? 'you' : m.with.name}: ${clip(m.theirs)}`])
      : about.reason ? [`  ${clip(about.reason)}`] : [];
    return [`${about.name} · ${decidedOf(about)} (${profile(about.userId)})`, ...lines].join('\n');
  };

  const intro = decisions.length
    ? `${firstName}, the steward of ${network} decided on ${decisions.length === 1 ? 'someone' : `${decisions.length} people`}.`
    : `${firstName}, there's something new in ${network}'s steward chat.`;
  const undo = p.replyable ? 'Reply to this email to undo anything or tell the steward what to do differently,' : 'To undo anything, write to the steward';

  const html = `<div style="font-family: 'SF Mono', Menlo, Consolas, 'Courier New', monospace; font-size: 13px; line-height: 1.7; color: #111; max-width: 560px;">
  <p>${escapeHtml(intro)}</p>
  ${p.items.map(htmlItem).join('\n  ')}
  <p>${escapeHtml(undo)} ${p.replyable ? 'or ' : 'in '}<a href="${href(p.url)}" style="color: #111;">open the steward chat ›</a></p>
  <p style="color: #999; font-size: 11px; margin-top: 28px;"><a href="${href(p.settingsUrl)}" style="color: #999;">Turn off steward emails</a></p>
</div>`;

  const text = [
    intro,
    ...p.items.flatMap((item) => ['', textItem(item)]),
    '',
    `${undo} ${p.replyable ? 'or open the steward chat' : 'in the steward chat'}: ${p.url}`,
    '',
    `Turn off steward emails: ${p.settingsUrl}`,
  ].join('\n');

  return { subject, html, text };
};
