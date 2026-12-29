import { sql, type SQL } from 'drizzle-orm';

import { escapeHtml } from '../escapeHtml';

import type { ProposalRow } from '../../adapters/introducer.database.adapter';
import type { OpportunityProposalView, WantedContactView } from '../../services/introducer.service';

/**
 * Inviting one of your contacts to Index: the list of contacts people are
 * looking for, the email Index sends, the record of it on the pairs, and the
 * credit when the contact joins. Nothing here touches the database, so the
 * queries can be run against any Postgres.
 */

/** "Contacts" on Introduce: how many people one contact is shown for. */
const WANTED_PER_CONTACT = 8;

/** A contact is invited at most once in this long. */
const INVITE_EVERY_MS = 24 * 60 * 60 * 1000;

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/** How long after being shown a pair still counts as part of the same visit. */
const SAME_VISIT_MS = 60 * 60 * 1000;

/**
 * The same list, so the same people don't lead it every time. What was never
 * shown, or shown within the last hour (the same visit), keeps its place.
 * What was shown before that goes behind, longest ago first, so everything
 * gets a turn and then the round starts again.
 */
export function rotate<T>(items: T[], shownAt: (item: T) => string | null, now = Date.now()): T[] {
  const seen = (item: T) => { const at = shownAt(item); return at && now - Date.parse(at) >= SAME_VISIT_MS ? Date.parse(at) : null; };
  const fresh = items.filter((item) => seen(item) === null);
  const turned = items.filter((item) => seen(item) !== null).sort((a, b) => seen(a)! - seen(b)!);
  return [...fresh, ...turned];
}

/** Whether the contact was invited within the last day, so another invite must wait. */
export function invitedRecently(invitedAt: string | null, now = Date.now()): boolean {
  return !!invitedAt && now - Date.parse(invitedAt) < INVITE_EVERY_MS;
}

/**
 * Ranked pairs grouped by contact. Each person appears once per contact, for
 * their best pair, and a contact keeps up to WANTED_PER_CONTACT people. A
 * contact's place is the sum of what the judge gave its waiting pairs, so one
 * many people want comes before one a single person wants a lot. Contacts
 * with nobody left to introduce are left out. Contacts you were shown on an
 * earlier visit give way to ones you weren't (see `rotate`), and ones you
 * already invited come last.
 */
export function wantedContacts(rows: ProposalRow[], view: (row: ProposalRow) => OpportunityProposalView, now = Date.now()): WantedContactView[] {
  const groups = new Map<string, { rows: ProposalRow[]; members: Set<string>; score: number }>();
  for (const row of rows) {
    // A pair the introducer made by hand is an introduction they have in mind, not someone looking for the contact:
    // it never makes a contact "wanted", and the invite never names that person.
    if (row.byIntroducer) continue;
    const key = row.contact.email.toLowerCase();
    const group = groups.get(key) ?? { rows: [], members: new Set<string>(), score: 0 };
    groups.set(key, group);
    if (group.members.has(row.member.userId) || group.rows.length >= WANTED_PER_CONTACT) continue;
    group.members.add(row.member.userId);
    group.rows.push(row);
    if (row.status === 'proposed') group.score += row.confidence;
  }
  const latest = (group: { rows: ProposalRow[] }) => group.rows.map((row) => row.shownAt).filter((at): at is string => !!at).sort().at(-1) ?? null;
  const invited = (group: { rows: ProposalRow[] }) => group.rows.some((row) => row.invitedAt);
  const ranked = rotate([...groups.values()].filter((group) => group.score > 0).sort((a, b) => b.score - a.score), latest, now);
  return [...ranked.filter((group) => !invited(group)), ...ranked.filter(invited)]
    .map((group) => {
      const pairs = group.rows.map(view);
      const invitedAt = group.rows.map((row) => row.invitedAt).find(Boolean) ?? null;
      return { contact: { ...pairs[0]!.contact, email: group.rows[0]!.contact.email }, pairs, invitedAt };
    });
}

/**
 * The invite to one of the introducer's contacts, sent by Index in the
 * voice of an Index agent: who is writing and for whom, the people the
 * introducer chose to name with what each is looking for, and how to join.
 * The introducer may rewrite the opening and the close; the list of people,
 * the join link and the way to stop these emails always go as Index words them.
 */
export function contactInviteEmail(row: { webAppUrl: string; introducerName: string; contactName: string | null; people: { name: string; line: string }[]; opening?: string; closing?: string }, offLink: string) {
  const oneLine = (s: string) => s.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 200);
  const own = (s: string | undefined) => (s ?? '').replace(/\0/g, '').replace(/\r\n?/g, '\n').trim().slice(0, 1000);
  const who = oneLine(row.introducerName) || 'Someone you know';
  const people = row.people.map((person) => {
    const line = oneLine(person.line).replace(/\.$/, '');
    return line ? `${firstName(oneLine(person.name))} ${line}` : oneLine(person.name);
  });
  // The opening and the close are the introducer's to rewrite; what they left is worded here.
  const hello = row.contactName?.trim() ? `Hi ${firstName(row.contactName)},` : 'Hi,';
  const intro = `I'm an agent on Index. ${who} thinks you should be here: ${people.length === 0
    ? 'people on Index are looking for someone like you.'
    : `${people.length === 1 ? 'someone' : 'a few people'} on Index ${people.length === 1 ? 'is' : 'are'} looking for someone like you:`}`;
  const opening = own(row.opening) || `${hello}\n\n${intro}`;
  const cta = 'Join Index with this email';
  const closing = own(row.closing) || `${cta}. Your agent talks to theirs first, so you only meet the people worth your time.`;
  const link = `${row.webAppUrl}/login`;
  const off = 'Not interested? Stop these emails';
  const paragraphs = (text: string) => text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const html = (text: string) => paragraphs(text).map((p) => `<p style="white-space: pre-line;">${escapeHtml(p)}</p>`).join('\n  ');
  // The join link rides on its own words when the close still has them, else it follows the close.
  const at = closing.indexOf(cta);
  const closingHtml = at >= 0
    ? html(closing).replace(escapeHtml(cta), `<a href="${escapeHtml(link)}">${cta}</a>`)
    : `${html(closing)}\n  <p><a href="${escapeHtml(link)}">${cta}</a></p>`;
  // In plain text the link goes where the close says to join, or after it.
  const closingText = closing.startsWith(`${cta}.`)
    ? `${cta}: ${link}\n${closing.slice(cta.length + 1).trim()}`
    : `${closing}\n\n${cta}: ${link}`;
  return {
    subject: `${who} invited you to Index`,
    html: `<div style="font-family: Arial, sans-serif;">
  ${html(opening)}${people.length ? `
  <ul>${people.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : ''}
  ${closingHtml}
  <p style="color: #666; font-size: 12px; margin-top: 24px;"><a href="${escapeHtml(offLink)}" style="color: #666;">${off}</a></p>
</div>`,
    text: [opening, ...(people.length ? [people.map((line) => `- ${line}`).join('\n')] : []), closingText, `${off}: ${offLink}`].join('\n\n'),
  };
}

/**
 * Stamp the invite on every pair of this introducer's still waiting for this
 * contact: when it went, and whether the invite named that pair's member.
 * Returns the ids of the pairs stamped.
 */
export function recordInviteSql(introducerUserId: string, contactId: string, namedIds: string[]): SQL {
  return sql`
  update opportunity_proposals p
  set metadata = p.metadata || jsonb_build_object('invite', jsonb_build_object(
        'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'named', ${namedIds.length ? sql`p.id in (${sql.join(namedIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`})),
      updated_at = now()
  where p.introducer_user_id = ${introducerUserId} and p.contact_id = ${contactId} and p.status = 'proposed'
  returning p.id
`;
}

/**
 * Stamp these pairs of the introducer's as shown now. A pair stamped within
 * the last hour keeps its time, so reloading during one visit doesn't keep
 * it in front for good.
 */
export function markShownSql(introducerUserId: string, proposalIds: string[]): SQL {
  return sql`
  update opportunity_proposals p
  set metadata = p.metadata || jsonb_build_object('shown', jsonb_build_object(
        'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))
  where p.introducer_user_id = ${introducerUserId}
    and p.id in (${sql.join(proposalIds.map((id) => sql`${id}`), sql`, `)})
    and (p.metadata->'shown'->>'at' is null or (p.metadata->'shown'->>'at')::timestamptz < now() - interval '1 hour')
  returning p.id
`;
}

/**
 * Contacts who joined after their introducer invited them: an opportunity
 * they now have with someone who was looking for them, made since the invite
 * and not introduced by anyone, gets the introducer on it. Returns the ids of
 * the opportunities credited.
 */
export function creditInvitesSql(): SQL {
  return sql`
  update opportunities o
  set metadata = coalesce(o.metadata, '{}'::jsonb) || jsonb_build_object('introducer', jsonb_build_object(
        'userId', hit.introducer_user_id, 'notify', true, 'invited', true,
        'context', 'I invited ' || split_part(hit.joined_name, ' ', 1) || ' to Index so you two could meet.')),
      updated_at = now()
  from (
    select distinct on (o2.id) o2.id, p.introducer_user_id, coalesce(nullif(u.name, ''), c.name, 'them') as joined_name
    from opportunity_proposals p
    join contacts c on c.id = p.contact_id
    join intents i on i.id = p.intent_id
    join users u on lower(u.email) = c.email and u.email_verified and u.deleted_at is null
    join opportunities o2 on o2.status in ('negotiating', 'pending')
      and jsonb_array_length(o2.actors) = 2
      and o2.actors @> jsonb_build_array(jsonb_build_object('userId', u.id))
      and o2.actors @> jsonb_build_array(jsonb_build_object('userId', i.user_id))
      and o2.metadata->'introducer' is null
      and o2.created_at >= (p.metadata->'invite'->>'at')::timestamptz
    where p.metadata ? 'invite' and p.status = 'proposed'
      and p.introducer_user_id <> u.id and p.introducer_user_id <> i.user_id
    order by o2.id, p.metadata->'invite'->>'at' asc
  ) hit
  where o.id = hit.id and o.metadata->'introducer' is null
  returning o.id
`;
}
