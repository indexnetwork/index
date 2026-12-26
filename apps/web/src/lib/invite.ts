/**
 * Inviting someone who is not on Index yet.
 *
 * Accepting a person who has no account cannot open a chat, because there is
 * nobody on the other end to read it. What the app offers instead is a message
 * the user sends themselves, through X or their own mail, with the intent that
 * matched them so the invite says why.
 *
 * Each way to send only shows when there is somewhere to send it: X when they
 * have an X link, email when an address is on their profile (the API never
 * shares the account email, so it has to come from what they listed). With
 * neither, the user copies the invite link instead.
 *
 * Kept in step with apps/mac/api/invite.mjs, which does the same job for the
 * macOS app's own bundle.
 */

export const INVITE_URL = 'https://index.network';

function firstName(name?: string | null): string {
  return String(name ?? '').trim().split(/\s+/)[0] || '';
}

/** The pre-written invite, in the sender's own voice. */
export function buildInviteMessage({ name, intent, senderName }: {
  name?: string | null;
  intent?: string | null;
  senderName?: string | null;
} = {}): string {
  const them = firstName(name);
  const me = firstName(senderName);
  const what = String(intent ?? '').trim().replace(/\s+/g, ' ');
  const lines = [
    them ? `Hi ${them},` : 'Hi,',
    '',
    what
      ? `My agent on Index thinks you're someone I should meet, for something I'm working on: "${what}"`
      : "My agent on Index thinks you're someone I should meet.",
    '',
    `Would you be up for connecting? Join me on Index and our agents can set it up: ${INVITE_URL}`,
  ];
  if (me) lines.push('', me);
  return lines.join('\n');
}

/**
 * The invite Index sends to one of your contacts, in pieces, as your agent
 * writes it: the greeting, who is writing and why (which changes when nobody
 * is named), one line per person named, and how to join. Only your note is
 * yours to write; the API builds the email itself from the same pieces.
 * `line` completes "<first name> …", e.g. "needs a payments design partner".
 */
export function wantedInviteParts({ name, people, senderName }: {
  name?: string | null;
  people: { name: string; line: string }[];
  senderName?: string | null;
}) {
  const them = firstName(name);
  const who = senderName?.trim() || 'Someone you know';
  const me = firstName(who) || who;
  return {
    hello: them ? `Hi ${them},` : 'Hi,',
    intro: `I'm an agent on Index. ${who} thinks you should be here: ${people.length === 0
      ? 'people on Index are looking for someone like you.'
      : `${people.length === 1 ? 'someone' : 'a few people'} on Index ${people.length === 1 ? 'is' : 'are'} looking for someone like you:`}`,
    people: people.map((person) => {
      const line = person.line.trim().replace(/\.$/, '');
      return { first: line ? firstName(person.name) : person.name, rest: line };
    }),
    from: `From ${me}:`,
    close: 'Join Index with this email. Your agent talks to theirs first, so you only meet the people worth your time.',
  };
}

/** A subject line for the email version of the invite. */
export function inviteSubject(senderName?: string | null): string {
  const me = firstName(senderName);
  return me ? `${me} would like to connect` : 'Would you like to connect?';
}

const EMAIL = /^(?:mailto:)?([^\s@/]+@[^\s@/]+\.[a-z]{2,})$/i;

/**
 * An email address someone listed among their links, if any. Social links
 * resolve to web addresses only, so an address stored as a link is otherwise
 * dropped; this reads it from the raw {label, value} rows.
 */
export function emailFromSocials(socials: Array<{ label?: string; value?: string }> | undefined | null): string {
  for (const entry of socials ?? []) {
    const match = String(entry?.value ?? '').trim().match(EMAIL);
    if (match) return match[1];
  }
  return '';
}

/** Opens the user's mail app with the invite filled in, addressed to `to`. */
export function inviteEmailHref({ to, subject, body }: { to: string; subject: string; body: string }): string {
  return `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Opens the X DM composer with the invite as the message. */
export function inviteXHref(message: string): string {
  return `https://x.com/messages/compose?text=${encodeURIComponent(message)}`;
}
