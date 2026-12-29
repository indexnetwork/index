import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';

import db from '../lib/drizzle/drizzle';
import { applyOpportunityEvent } from '../lib/opportunity/opportunity.command';
import * as schema from '../schemas/database.schema';
import type { IntroducerReportSetting, OpportunityProposalActor, OpportunityProposalStatus } from '../schemas/database.schema';
import { allowsSeatSql } from '../lib/intent/allowed-seats';
import { kickIntroducer } from '../lib/introducer-kicks';
import { creditInvitesSql, markShownSql, recordInviteSql } from '../lib/introducer/invite';

const { contacts, users, opportunityProposals, introducerExclusions } = schema;

export interface ContactInput {
  email: string;
  name: string | null;
  organization: string | null;
  title: string | null;
  source: 'google_contacts' | 'google_other';
  /** Google's photo for them, and whose it is: their own profile photo, or one the owner set. */
  photo: string | null;
  photoSource: 'profile' | 'contact' | null;
}

/** A contact as the matcher and the desk see them. Email stays server-side. */
export interface ContactCard {
  id: string;
  email: string;
  name: string | null;
  organization: string | null;
  title: string | null;
}

/**
 * One possible introduction, before the screen: a public intent the
 * introducer can see in `networkId`, and one of the introducer's contacts who
 * is not on Index.
 */
export interface MatchCandidate {
  introducerUserId: string;
  networkId: string;
  score: number;
  member: { userId: string; name: string; intentId: string; intentText: string };
  contact: ContactCard;
}

/** A stored proposal, in the opportunity format, with what the Intro Desk card shows. */
export interface ProposalRow {
  id: string;
  status: OpportunityProposalStatus;
  failure: string | null;
  confidence: number;
  /** Where it sits on the desk: value × closeness × freshness. Zero outside the desk query. */
  score: number;
  detection: Record<string, unknown>;
  actors: OpportunityProposalActor[];
  interpretation: Record<string, unknown>;
  context: Record<string, unknown>;
  /** The two card lines. */
  card: { member: string; contact: string };
  /** What the judge said each side gets; null for a pair the introducer added themselves. */
  why: { member: string; contact: string } | null;
  /** The introducer paired these two by hand: nobody's agent found that the member is looking for this contact. */
  byIntroducer: boolean;
  /** The draft intro (`metadata.introducer.context`). */
  draft: string;
  networkId: string;
  networkTitle: string;
  opportunityId: string | null;
  /** When the introducer invited this contact to Index themselves; null when they haven't. */
  invitedAt: string | null;
  /** When this pair was last shown to the introducer at the top of Home or in the morning email; null when never. */
  shownAt: string | null;
  /** intentText: the intent's summary when it has one. intentFull: the intent as its owner wrote it. */
  member: { userId: string; name: string; avatar: string | null; intentId: string; intentText: string; intentFull: string };
  /** avatar: the face Google shows you for them, else the one research found on the web. Only the desk reads it. */
  /** ghostUserId: the identity-only seat research found for the contact, so their name can open it. */
  contact: ContactCard & { avatar: string | null; ghostUserId: string | null };
  createdAt: Date;
}

/** A contact as the contacts list shows it to its owner. */
export interface ContactListRow extends ContactCard {
  source: string;
  onIndex: boolean;
  excluded: boolean;
  /** Proposals still waiting on the desk for this contact. */
  proposals: number;
  /** What research found on the public web, when Introduce has looked them up. */
  web: { name: string; headline: string | null } | null;
  /** Their photo: the member's own when they are on Index, else the one found for their seat. */
  avatar: string | null;
  /** Meetings (and sent emails, when Gmail is on) counted at the last sync. */
  frequency: number;
  /** Their place among the closest contacts Introduce draws from; null outside them. */
  rank: number | null;
}

/** `closest`: the contacts Introduce draws from, closest first, by how often you meet them. */
export type ContactFilter = 'all' | 'closest' | 'not_on_index' | 'on_index' | 'excluded' | 'researched';

export interface IntroductionRow {
  opportunityId: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  context: string;
  a: { userId: string; name: string; avatar: string | null; intentText: string };
  b: { userId: string; name: string; avatar: string | null; intentText: string };
}

/** A contact said yes to an introduction; the member hasn't been told yet. */
export interface AnsweredRow {
  opportunityId: string;
  memberId: string;
  memberEmail: string;
  memberName: string;
  contactId: string;
  contactName: string;
  introducerName: string;
  /** The member had already said yes, so the chat is open. */
  memberSaidYes: boolean;
  /** False when the member turned off "an opportunity surfaces" emails. */
  wantsEmail: boolean;
}

/** What an introducer sees for a pair that can't go ahead because the contact stopped. Never why. */
export const CANT_INTRODUCE = "They can't be introduced through Index.";

/** An introduction still waiting on the contact it was made to: they haven't said yes or pass. */
export interface WaitingIntroduction {
  opportunityId: string;
  memberId: string;
  memberName: string;
  introducerName: string;
}

/** A member said yes to someone not on Index yet, with no introducer in between: invite them. */
export interface GhostInviteRow {
  opportunityId: string;
  ghostUserId: string;
  email: string;
  ghostName: string | null;
  /** Who said yes; the email names them and its link signs in straight to them. */
  memberId: string;
  memberName: string;
  /** The network they were matched in, when it has a name to show. */
  networkTitle: string | null;
}

/** An introduction a member said yes to, whose contact has not heard yet. */
export interface OutreachRow {
  opportunityId: string;
  seatUserId: string;
  email: string;
  /** The seat's own name (`users.name`), never the introducer's address-book label. */
  seatName: string | null;
  introducerName: string;
  /** The member the contact was paired with; the email's link signs in straight to them. */
  memberId: string;
  memberName: string;
  memberIntent: string;
  context: string;
  /** The member already said yes when the email went out. */
  memberSaidYes: boolean;
}

/** A member introduced to another member from "someone else…", still to be told by email. */
export interface MemberIntroRow {
  opportunityId: string;
  /** Who this email goes to. */
  userId: string;
  email: string;
  name: string;
  /** The person they were introduced to; the email's link opens them. */
  otherId: string;
  otherName: string;
  introducerName: string;
  context: string;
  /** The other person already said yes when the email went out. */
  otherSaidYes: boolean;
  /** False when they turned off "an opportunity surfaces" emails. */
  wantsEmail: boolean;
}

type Row = Record<string, unknown>;
const rowsOf =(result: unknown): Row[] => (result as { rows?: Row[] }).rows ?? (result as Row[]);

function toProposalRow(r: Row): ProposalRow {
  const metadata = r.metadata as { introducer: { context: string }; card: { member: string; contact: string }; invite?: { at: string }; shown?: { at: string }; judgment?: { by?: string; memberGets?: string; contactGets?: string } };
  return {
    id: String(r.id),
    status: String(r.status) as OpportunityProposalStatus,
    failure: (r.failure as string | null) ?? null,
    confidence: Number(r.confidence),
    score: Number(r.score ?? 0),
    detection: r.detection as Record<string, unknown>,
    actors: r.actors as OpportunityProposalActor[],
    interpretation: r.interpretation as Record<string, unknown>,
    context: r.context as Record<string, unknown>,
    card: metadata.card,
    why: metadata.judgment?.memberGets && metadata.judgment.contactGets
      ? { member: metadata.judgment.memberGets, contact: metadata.judgment.contactGets } : null,
    byIntroducer: metadata.judgment?.by === 'introducer',
    draft: metadata.introducer.context,
    networkId: String(r.network_id),
    networkTitle: String(r.network_title),
    opportunityId: (r.opportunity_id as string | null) ?? null,
    invitedAt: metadata.invite?.at ?? null,
    shownAt: metadata.shown?.at ?? null,
    createdAt: new Date(String(r.created_at)),
    member: {
      userId: String(r.member_id), name: String(r.member_name), avatar: (r.member_avatar as string | null) ?? null,
      intentId: String(r.intent_id), intentText: oneStatement(String(r.intent_text)), intentFull: oneStatement(String(r.intent_full ?? r.intent_text)),
    },
    contact: {
      id: String(r.contact_id), email: String(r.email), name: (r.name as string | null) ?? null,
      organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
      avatar: (r.contact_avatar as string | null) || null,
      ghostUserId: (r.contact_ghost_id as string | null) ?? null,
    },
  };
}

/** Mailboxes anyone can have; their domain says nothing about the person. */
const FREEMAIL = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de',
  'yandex.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'hey.com', 'fastmail.com',
];

/** A shared inbox is a team, not a person; the regex matches the local part. */
const SHARED_INBOX = '^(info|hello|contact|team|press|office|support|hi|careers|jobs|media|pr|partners|invest|investment|investments|admin|enquiries|inquiries|sales|founders|noreply|no-reply|notifications|billing|help|community|events|marketing|ops|hr|legal|accounts|newsletter)$';

/** The pool: an introducer's closest contacts, the only ones embedded, matched and researched. */
export const TOP_CONTACTS = 30;

/**
 * Index Early Birds. An introducer who is a member pairs only from this
 * network; anyone else pairs from every network they share.
 */
export const POOL_NETWORK_ID = process.env.INTRODUCER_NETWORK_ID || '5afc0751-84df-47ce-b519-88121e8aae38';

/** Whether `network` is in the pool of the introducer `user`: the pool network if they're in it, else any of theirs. */
function inPoolNetwork(network: SQL, user: SQL): SQL {
  return sql`(${network} = ${POOL_NETWORK_ID} or not exists (
    select 1 from network_members pm join networks pn on pn.id = pm.network_id and pn.deleted_at is null
    where pm.network_id = ${POOL_NETWORK_ID} and pm.user_id = ${user} and pm.deleted_at is null))`;
}

/** A pair made for someone the introducer picked; it stays on the desk whatever the pool. */
export const PICKED = 'introducer-pick';

/**
 * A pair still in its introducer's pool (aliases p proposal, c its contact):
 * one of their closest contacts and an intent in their pool network, or one
 * they asked for by picking a person.
 */
/**
 * A pair made to fill out someone already on the introducer's desk, from
 * further down their contacts than the pool reaches. Like a pick, it stays
 * on the desk whatever the pool.
 */
export const TOPPED_UP = 'introducer-topup';

const IN_POOL = sql`(p.detection->>'createdBy' in (${PICKED}, ${TOPPED_UP})
  or (c.rank <= ${TOP_CONTACTS} and ${inPoolNetwork(sql`p.network_id`, sql`p.introducer_user_id`)}))`;

/**
 * Where a pair sits on the desk (aliases p, c, i its intent): what the side
 * that gains less gets (the judge's value, 0 to 1), times how close the
 * contact is (1 for the closest, 0.7 for the 30th or anyone outside the
 * pool), times how fresh the intent is (1 up to 14 days old, 0.7 from 90),
 * divided by one plus the contact's other proposed pairs, so a contact
 * paired with many members sinks below ones paired with few.
 */
const DESK_SCORE = sql`(p.confidence::float8
  * (case when c.rank is null or c.rank > ${TOP_CONTACTS} then 0.7 else 1 - 0.3 * (c.rank - 1)::float8 / ${TOP_CONTACTS - 1} end)
  * greatest(0.7, least(1.0, 1 - 0.3 * (extract(epoch from now() - i.created_at) / 86400 - 14) / 76))
  / (1 + (select count(*) from opportunity_proposals op join contacts oc on oc.id = op.contact_id
          where op.introducer_user_id = p.introducer_user_id and op.status = 'proposed' and op.id <> p.id
            and lower(oc.email) = lower(c.email)))::float8)`;

/**
 * Pairs one contact may have open (checking, proposed or opening) for its
 * introducer before the matcher stops making more. Without it, a contact
 * whose card sits near what most members ask for (an investor, say) is
 * paired with nearly every new intent.
 */
export const MAX_OPEN_PER_CONTACT = 8;

/** How many pairs the contact `c` (by address, for its owner) has open. */
const OPEN_PAIRS_OF_CONTACT = sql`(select count(*) from opportunity_proposals op join contacts oc on oc.id = op.contact_id
  where op.introducer_user_id = c.owner_user_id and lower(oc.email) = lower(c.email)
    and op.status in ('checking', 'proposed', 'opening'))`;

/** The contact `c` may still be given new pairs. */
const UNDER_PAIR_CAP = sql`${OPEN_PAIRS_OF_CONTACT} < ${MAX_OPEN_PER_CONTACT}`;

/** Machine and help-desk senders, by how their address starts: support-123@, noreply+x@, updates@. */
const MACHINE_INBOX = '^(support|noreply|no-reply|donotreply|do-not-reply|notifications?|updates?|alerts?|digest|mailer|bounces?|destek)([^a-z]|$)';

/** A person's own address (alias c): a real name, not the address itself, not a team inbox or a machine sender. */
const PERSON_CONTACT = sql`c.name is not null and position('@' in c.name) = 0
  and c.name <> split_part(c.email, '@', 1)
  and split_part(c.email, '@', 1) !~* ${SHARED_INBOX}
  and split_part(c.email, '@', 1) !~* ${MACHINE_INBOX}`;

/** A proposed pair the judge passed (alias p): judged both ways, and worth at least 50 to the side that gains less. */
const JUDGED = sql`(p.metadata ? 'judgment' and p.confidence::float8 >= 0.5)`;

/** Public, live intents whose owners verified their email: the only side the matcher reads. */
/** Profiles that name one person, so a shared handle means a shared account. */
const SAME_PERSON_LABELS = ['linkedin', 'twitter', 'github'];

/** A profile link or handle reduced to its handle (`linkedin.com/in/jane/` → `jane`); null for anything but a profile. */
export function socialHandle(value: string): string | null {
  const handle = value.trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^(www|m|mobile)\./, '')
    .replace(/[?#].*$/, '').replace(/\/+$/, '')
    .replace(/^(linkedin\.com\/in\/|x\.com\/|twitter\.com\/|github\.com\/|@)/, '');
  return handle.length >= 3 && !handle.includes('/') && !handle.includes('.') ? handle : null;
}

/** `socialHandle` in SQL, over `s.value` (alias `s` user_socials). */
const SOCIAL_HANDLE = sql`regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
  lower(trim(s.value)), '^https?://', ''), '^(www|m|mobile)\\.', ''), '[?#].*$', ''), '/+$', ''),
  '^(linkedin\\.com/in/|x\\.com/|twitter\\.com/|github\\.com/|@)', '')`;

/** A contact's researched seat (aliases `r` contact_research, `g` users): still unclaimed and not opted out. */
const RESEARCHED_SEAT = sql`g.id = r.seat_user_id and g.deleted_at is null and g.email_verified = false`;

/**
 * One intent, as one plain sentence. Some intents were saved as several
 * quoted statements on their own lines; an introducer is shown the first,
 * without the quotes around it.
 */
export function oneStatement(text: string): string {
  const first = text.split(/\n+/).map((line) => line.trim()).find(Boolean) ?? '';
  return first.replace(/^["“”'‘’]+|["“”'‘’]+$/g, '').trim();
}

/**
 * A live, public intent of a member in good standing. The desk introduces
 * members to contacts not on Index, so the intent must accept both the
 * introducer and the ghost seat (see allowed-seats).
 */
const LIVE_PUBLIC_INTENT = sql`
  i.archived_at is null and (i.status is null or i.status = 'active') and i.is_private = false
  and i.embedding is not null and u.email_verified and u.deleted_at is null and u.shadowbanned_at is null
  and ${allowsSeatSql(sql`i.allowed_seats`, 'introducer')} and ${allowsSeatSql(sql`i.allowed_seats`, 'ghost')}`;

/** How far back an unscored intent may have been written or last changed and still be scored for introducers. */
export const SCORE_WINDOW_DAYS = 7;

/** The lowest introduction potential (0 to 100) an intent needs before introducers are shown it. */
export const INTRO_POTENTIAL_MIN = 80;

/** Intent `i` is one a warm introduction would help: scored, and at or above the threshold. */
const NEEDS_INTRO = sql.raw(`i.intro_potential >= ${INTRO_POTENTIAL_MIN}`);

/**
 * No bar for a person the introducer searched for by name: they chose who to
 * help, so any public intent of that person counts, scored or not.
 */
const NEEDS_INTRO_PICKED = sql.raw('true');

/**
 * A pair the desk and the research step may still show or work on: its intent is
 * still public, live and in the pair's network, the member is in good standing, and the member and the
 * introducer are both current members of the pair's network. Aliases: p proposal,
 * i its intent, u the intent's owner.
 */
/**
 * The intent's owner is still a member of the network it is shared in (aliases
 * inw the intent's network, i the intent). A pair is filed under one network,
 * and one filed under a network its owner has left is never checked or shown.
 */
const OWNER_IN_NET = sql`exists (select 1 from network_members om
  where om.network_id = inw.network_id and om.user_id = i.user_id and om.deleted_at is null)`;

/** The contact's address hasn't asked Index to stop introducing them. */
const NOT_STOPPED = sql`not exists (select 1 from do_not_contact dnc where dnc.email = lower(c.email))`;

const VISIBLE_MEMBER_SIDE = sql`
  ${LIVE_PUBLIC_INTENT} and (${NEEDS_INTRO} or (${NEEDS_INTRO_PICKED} and p.detection->>'createdBy' in ('introducer-pick', 'introducer-topup')))
  and exists (select 1 from intent_networks inw where inw.intent_id = i.id and inw.network_id = p.network_id and inw.visibility = 'networks_only')
  and exists (select 1 from network_members mm where mm.network_id = p.network_id and mm.user_id = u.id and mm.deleted_at is null)
  and exists (select 1 from network_members mi where mi.network_id = p.network_id and mi.user_id = p.introducer_user_id and mi.deleted_at is null)`;

/**
 * A checking pair research and judging may still work on: the introducer has
 * not excluded or removed the contact, the contact has not joined Index, and
 * the introducer has not excluded the member. Aliases: p proposal, c its
 * contact, u the intent's owner.
 */
const OPEN_CONTACT_SIDE = sql`
  c.excluded_at is null and ${NOT_STOPPED} and c.removed_at is null and c.matched_user_id is null
  and not exists (select 1 from introducer_exclusions x where x.introducer_user_id = p.introducer_user_id and x.excluded_user_id = u.id)`;

/**
 * Storage for the introducer: a member's imported contacts, the introductions
 * the matcher proposes to them, the seats of contacts they introduce, and the
 * status (never the wording) of the introductions they opened.
 */
export class IntroducerDatabaseAdapter {
  /**
   * Make the owner's contacts equal Google's list: insert or update each row,
   * drop rows Google no longer returns, then match emails to Index accounts.
   * A changed card loses its embedding so the matcher reads it again.
   */
  async replaceContacts(ownerUserId: string, rows: ContactInput[]): Promise<void> {
    // Every row this sync touches gets a later updated_at; the rest are gone from Google.
    const [{ started }] = await db.execute<{ started: string }>(sql`select now()::text as started`) as unknown as { started: string }[];
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      await db.insert(contacts)
        .values(chunk.map((r) => ({ ownerUserId, ...r })))
        .onConflictDoUpdate({
          target: [contacts.ownerUserId, contacts.email],
          set: {
            name: sql`coalesce(excluded.name, ${contacts.name})`,
            organization: sql`coalesce(excluded.organization, ${contacts.organization})`,
            title: sql`coalesce(excluded.title, ${contacts.title})`,
            // A saved contact outranks someone you've only emailed.
            source: sql`case when ${contacts.source} = 'google_contacts' then ${contacts.source} else excluded.source end`,
            embedding: sql`case when (coalesce(excluded.name, ${contacts.name}), coalesce(excluded.organization, ${contacts.organization}), coalesce(excluded.title, ${contacts.title}))
              is distinct from (${contacts.name}, ${contacts.organization}, ${contacts.title}) then null else ${contacts.embedding} end`,
            photo: sql`excluded.photo`,
            photoSource: sql`excluded.photo_source`,
            updatedAt: sql`now()`,
          },
        });
    }
    await db.delete(contacts).where(and(
      eq(contacts.ownerUserId, ownerUserId),
      sql`${contacts.updatedAt} < ${started}::timestamptz`,
    ));
    // On Index means a verified account. Unclaimed seats (people introduced or
    // found who never signed up) stay contacts you can introduce.
    await db.execute(sql`
      update contacts c set matched_user_id = u.id
      from users u
      where c.owner_user_id = ${ownerUserId}
        and lower(u.email) = c.email
        and u.email_verified
        and u.deleted_at is null
        and u.id <> ${ownerUserId}
    `);
  }

  /**
   * Keep only the owner's 30 closest contacts in play: store each contact's
   * sent-mail frequency, then number the top 30 people (not removed,
   * excluded, stopped, on Index or a team inbox) by frequency, saved before
   * emailed-only, oldest first. Everyone else gets no rank. One statement,
   * so it is atomic.
   * @param frequency Emails sent plus meetings per lowercased address; null keeps the frequency stored before.
   */
  async rankContacts(ownerUserId: string, frequency: Map<string, number> | null): Promise<void> {
    const entries = frequency ? [...frequency.entries()] : [];
    const freq = entries.length
      ? sql`(select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) from (values ${sql.join(entries.map(([email, n]) => sql`(${email}::text, ${n}::int)`), sql`, `)}) as t(k, v))`
      : sql`'{}'::jsonb`;
    const counted = frequency ? sql`coalesce((freq.m ->> c.email)::int, 0)` : sql`c.frequency`;
    await db.execute(sql`
      with freq as (select ${freq} as m),
      scored as (
        select c.id, ${counted} as frequency,
               coalesce(c.removed_at is null and c.excluded_at is null and ${NOT_STOPPED} and c.matched_user_id is null
                 and ${PERSON_CONTACT}, false) as eligible,
               c.source, c.created_at
        from contacts c, freq
        where c.owner_user_id = ${ownerUserId}
      ),
      ranked as (
        select id, frequency,
               case when eligible then row_number() over (
                 partition by eligible order by frequency desc, (source = 'google_contacts') desc, created_at asc, id
               ) end as pos
        from scored
      )
      update contacts c
      set frequency = r.frequency,
          rank = case when r.pos <= ${TOP_CONTACTS} then r.pos::int end
      from ranked r
      where c.id = r.id
    `);
  }

  /**
   * What the owner's pairs are drawn from: how many closest contacts, whether
   * any was ranked by how often they email or meet (else it's saved contacts
   * first, in no real order), and the pool network's name when they're in it.
   */
  async poolSummary(ownerUserId: string): Promise<{ contacts: number; network: string | null; ranked: boolean }> {
    const [row] = rowsOf(await db.execute(sql`
      select (select count(*)::int from contacts c where c.owner_user_id = ${ownerUserId} and c.rank <= ${TOP_CONTACTS}
                and c.removed_at is null and c.excluded_at is null and c.matched_user_id is null) as contacts,
             exists (select 1 from contacts c where c.owner_user_id = ${ownerUserId} and c.rank <= ${TOP_CONTACTS} and c.frequency > 0) as ranked,
             (select n.title from network_members m join networks n on n.id = m.network_id and n.deleted_at is null
               where m.network_id = ${POOL_NETWORK_ID} and m.user_id = ${ownerUserId} and m.deleted_at is null) as network
    `));
    return { contacts: Number(row?.contacts ?? 0), network: (row?.network as string | null) ?? null, ranked: row?.ranked === true };
  }

  async contactCounts(ownerUserId: string): Promise<{ total: number; onIndex: number; lastImportAt: Date | null }> {
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        onIndex: sql<number>`count(${contacts.matchedUserId})::int`,
        lastImportAt: sql<Date | null>`max(${contacts.updatedAt})`,
      })
      .from(contacts)
      .where(and(eq(contacts.ownerUserId, ownerUserId), isNull(contacts.removedAt)));
    return { total: row?.total ?? 0, onIndex: row?.onIndex ?? 0, lastImportAt: row?.lastImportAt ? new Date(row.lastImportAt) : null };
  }

  /**
   * The viewer's Google account, if they linked Google: its scope string and
   * whether we can still reach Google for them (a refresh token, or an access
   * token that has not expired yet).
   */
  async googleAccount(userId: string): Promise<{ scope: string | null; usable: boolean } | undefined> {
    const [row] = await db
      .select({
        scope: schema.accounts.scope,
        hasRefreshToken: sql<boolean>`${schema.accounts.refreshToken} is not null`,
        accessTokenExpiresAt: schema.accounts.accessTokenExpiresAt,
      })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, 'google')))
      .limit(1);
    if (!row) return undefined;
    const expiresAt = row.accessTokenExpiresAt ? new Date(row.accessTokenExpiresAt).getTime() : null;
    const usable = row.hasRefreshToken || expiresAt === null || expiresAt > Date.now();
    return { scope: row.scope, usable };
  }

  // ─── matching ──────────────────────────────────────────────────────────────

  /**
   * Contacts not on Index whose card has not been embedded yet, and that say
   * something beyond a name: a title, an organization, or a work domain.
   */
  async contactsToEmbed(limit: number, ownerUserId?: string): Promise<ContactCard[]> {
    const freemail = sql.join(FREEMAIL.map((d) => sql`${d}`), sql`, `);
    return db
      .select({ id: contacts.id, email: contacts.email, name: contacts.name, organization: contacts.organization, title: contacts.title })
      .from(contacts)
      .where(and(
        ownerUserId ? eq(contacts.ownerUserId, ownerUserId) : sql`true`,
        isNull(contacts.matchedUserId),
        isNull(contacts.excludedAt),
        isNull(contacts.embedding),
        sql`${contacts.rank} <= ${TOP_CONTACTS}`,
        // A person: a real name and a personal address, not a team inbox.
        sql`${contacts.name} is not null and position('@' in ${contacts.name}) = 0
             and ${contacts.name} <> split_part(${contacts.email}, '@', 1)
             and split_part(${contacts.email}, '@', 1) !~* ${SHARED_INBOX}`,
        sql`(${contacts.title} is not null or ${contacts.organization} is not null
             or split_part(${contacts.email}, '@', 2) not in (${freemail}))`,
      ))
      .limit(limit);
  }

  async setContactEmbeddings(rows: { id: string; embedding: number[] }[]): Promise<void> {
    for (const row of rows) {
      await db.update(contacts).set({ embedding: row.embedding }).where(eq(contacts.id, row.id));
    }
  }

  /**
   * For one public intent: the closest contacts, not on Index, held by people
   * who share one of the intent's networks. Pairs already suggested are skipped.
   */
  async candidatesForIntent(intentId: string, limit: number): Promise<MatchCandidate[]> {
    const result = await db.execute(sql`
      with it as (
        select i.id, i.user_id, i.embedding, coalesce(nullif(i.summary, ''), i.payload) as text, u.name as member_name
        from intents i join users u on u.id = i.user_id
        where i.id = ${intentId} and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO}
      ),
      introducers as (
        select distinct on (m.user_id) m.user_id, m.network_id
        from intent_networks inw
        join network_members m on m.network_id = inw.network_id and m.deleted_at is null
        join networks n on n.id = inw.network_id and n.deleted_at is null
        where inw.intent_id = ${intentId} and inw.visibility = 'networks_only'
          and m.user_id <> (select user_id from it)
          and ${inPoolNetwork(sql`inw.network_id`, sql`m.user_id`)}
        order by m.user_id, m.network_id
      )
      select c.id as contact_id, c.email, c.name, c.organization, c.title,
             c.owner_user_id, intr.network_id,
             it.id as intent_id, it.user_id as member_id, it.member_name, it.text,
             1 - (c.embedding <=> it.embedding) as score
      from it
      join contacts c on c.embedding is not null and c.rank <= ${TOP_CONTACTS} and c.matched_user_id is null and c.excluded_at is null and ${NOT_STOPPED}
        and ${UNDER_PAIR_CAP}
      join introducers intr on intr.user_id = c.owner_user_id
      where not exists (
        select 1 from opportunity_proposals s
        where s.introducer_user_id = c.owner_user_id and s.intent_id = it.id and s.contact_id = c.id
      )
        and not exists (
          select 1 from introducer_exclusions x
          where x.introducer_user_id = c.owner_user_id and x.excluded_user_id = it.user_id
        )
      order by c.embedding <=> it.embedding
      limit ${limit}
    `);
    return rowsOf(result).map(toCandidate);
  }

  /**
   * For some of one member's contacts: the closest public intents in the
   * member's pool network, a few per contact. Runs after a contact sync.
   */
  async candidatesForContacts(ownerUserId: string, contactIds: string[], perContact: number): Promise<MatchCandidate[]> {
    if (!contactIds.length) return [];
    const result = await db.execute(sql`
      with nets as (
        select m.network_id from network_members m
        join networks n on n.id = m.network_id and n.deleted_at is null
        where m.user_id = ${ownerUserId} and m.deleted_at is null
          and ${inPoolNetwork(sql`m.network_id`, sql`m.user_id`)}
      )
      select c.id as contact_id, c.email, c.name, c.organization, c.title,
             c.owner_user_id, x.network_id,
             x.intent_id, x.member_id, x.member_name, x.text, x.score
      from contacts c
      cross join lateral (
        select i.id as intent_id, i.user_id as member_id, u.name as member_name,
               coalesce(nullif(i.summary, ''), i.payload) as text,
               (select inw.network_id from intent_networks inw join nets on nets.network_id = inw.network_id
                 where inw.intent_id = i.id and inw.visibility = 'networks_only' and ${OWNER_IN_NET} limit 1) as network_id,
               1 - (i.embedding <=> c.embedding) as score
        from intents i join users u on u.id = i.user_id
        where ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO}
          and i.user_id <> ${ownerUserId}
          and not exists (select 1 from introducer_exclusions x
                          where x.introducer_user_id = ${ownerUserId} and x.excluded_user_id = i.user_id)
          and exists (select 1 from intent_networks inw join nets on nets.network_id = inw.network_id
                      where inw.intent_id = i.id and inw.visibility = 'networks_only' and ${OWNER_IN_NET})
        order by i.embedding <=> c.embedding
        limit ${perContact}
      ) x
      where c.owner_user_id = ${ownerUserId}
        and c.id in (${sql.join(contactIds.map((id) => sql`${id}`), sql`, `)})
        and c.embedding is not null and c.rank <= ${TOP_CONTACTS} and c.excluded_at is null and ${NOT_STOPPED}
        and ${UNDER_PAIR_CAP}
        and not exists (
          select 1 from opportunity_proposals s
          where s.introducer_user_id = c.owner_user_id and s.intent_id = x.intent_id and s.contact_id = c.id
        )
    `);
    return rowsOf(result).map(toCandidate);
  }

  /**
   * One member's pool: their closest contacts still open to suggest (not
   * excluded, removed, stopped or on Index), closest first, with what
   * research found about each when it has. Contacts research found nobody
   * for are left out.
   */
  async poolContacts(ownerUserId: string): Promise<(ContactCard & { headline: string; seatName: string })[]> {
    const result = await db.execute(sql`
      select c.id, c.email, c.name, c.organization, c.title,
             coalesce(web.name, '') as seat_name, coalesce(web.intro, '') as headline
      from contacts c
      left join lateral (
        select g.name, g.intro from contact_research r join users g on ${RESEARCHED_SEAT}
        where r.email = lower(c.email) and r.status = 'found'
        limit 1
      ) web on true
      where c.owner_user_id = ${ownerUserId} and c.rank <= ${TOP_CONTACTS}
        and c.excluded_at is null and ${NOT_STOPPED} and c.removed_at is null and c.matched_user_id is null
        and not exists (select 1 from contact_research nf where nf.email = lower(c.email) and nf.status = 'not_found')
      order by c.rank asc
    `);
    return rowsOf(result).map((r) => ({
      id: String(r.id), email: String(r.email), name: (r.name as string | null) ?? null,
      organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
      seatName: String(r.seat_name ?? ''), headline: String(r.headline ?? ''),
    }));
  }

  /**
   * For one contact, by a vector of what research found about them: the
   * closest public intents its owner can see, skipping pairs ever proposed.
   * @param pooled Only intents in the owner's pool network, and only as many as the contact has room for
   *   under MAX_OPEN_PER_CONTACT; a person picked by hand reads every network, uncapped.
   */
  async candidatesForVector(ownerUserId: string, contact: ContactCard, vector: number[], limit: number, pooled: boolean): Promise<MatchCandidate[]> {
    const v = `[${vector.join(',')}]`;
    const result = await db.execute(sql`
      with nets as (
        select m.network_id from network_members m
        join networks n on n.id = m.network_id and n.deleted_at is null
        where m.user_id = ${ownerUserId} and m.deleted_at is null
          ${pooled ? sql`and ${inPoolNetwork(sql`m.network_id`, sql`m.user_id`)}` : sql``}
      )
      select i.id as intent_id, i.user_id as member_id, u.name as member_name,
             coalesce(nullif(i.summary, ''), i.payload) as text,
             (select inw.network_id from intent_networks inw join nets on nets.network_id = inw.network_id
               where inw.intent_id = i.id and inw.visibility = 'networks_only' and ${OWNER_IN_NET} limit 1) as network_id,
             1 - (i.embedding <=> ${v}::vector) as score
      from intents i join users u on u.id = i.user_id
      where ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO}
        and i.user_id <> ${ownerUserId}
        and not exists (select 1 from introducer_exclusions x
                        where x.introducer_user_id = ${ownerUserId} and x.excluded_user_id = i.user_id)
        and exists (select 1 from intent_networks inw join nets on nets.network_id = inw.network_id
                    where inw.intent_id = i.id and inw.visibility = 'networks_only' and ${OWNER_IN_NET})
        and not exists (select 1 from opportunity_proposals s
                        where s.introducer_user_id = ${ownerUserId} and s.intent_id = i.id and s.contact_id = ${contact.id})
      order by i.embedding <=> ${v}::vector
      limit ${pooled ? sql`greatest(0, least(${limit}, ${MAX_OPEN_PER_CONTACT} - (select count(*) from opportunity_proposals op
          join contacts oc on oc.id = op.contact_id
          where op.introducer_user_id = ${ownerUserId} and lower(oc.email) = lower(${contact.email})
            and op.status in ('checking', 'proposed', 'opening'))))` : sql`${limit}`}
    `);
    return rowsOf(result).map((r) => ({
      introducerUserId: ownerUserId,
      networkId: String(r.network_id),
      score: Number(r.score),
      member: { userId: String(r.member_id), name: String(r.member_name), intentId: String(r.intent_id), intentText: String(r.text) },
      contact,
    }));
  }

  /**
   * Who you can pick on Introduce, by name: your contacts still open to
   * suggest, and everyone in your networks, with a public intent of theirs
   * you can see when they have one.
   */
  async pickablePeople(ownerUserId: string, q: string, limit: number): Promise<{
    contacts: (ContactCard & { avatar: string | null; headline: string | null })[];
    members: { userId: string; name: string; avatar: string | null; intentId: string | null; intentText: string }[];
  }> {
    const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const contactRows = rowsOf(await db.execute(sql`
      select c.id, c.email, c.name, c.organization, c.title,
             coalesce(c.photo, web.avatar) as avatar, web.intro as headline
      from contacts c
      left join lateral (
        select g.avatar, g.intro from contact_research r join users g on ${RESEARCHED_SEAT}
        where r.email = lower(c.email) and r.status = 'found'
        limit 1
      ) web on true
      where c.owner_user_id = ${ownerUserId}
        and c.removed_at is null and c.excluded_at is null and ${NOT_STOPPED} and c.matched_user_id is null
        ${like ? sql`and (c.name ilike ${like} or c.email ilike ${like} or c.organization ilike ${like} or c.title ilike ${like})` : sql``}
      order by (web.intro is not null) desc, c.name asc nulls last, c.email asc
      limit ${limit}
    `));
    // Everyone in a network you're in, with the public intent of theirs you can see, if any: the strongest ask first.
    const memberRows = rowsOf(await db.execute(sql`
      with nets as (
        select m.network_id from network_members m
        join networks n on n.id = m.network_id and n.deleted_at is null
        where m.user_id = ${ownerUserId} and m.deleted_at is null
      )
      select u.id as user_id, u.name, u.avatar, it.intent_id, it.text
      from users u
      left join lateral (
        select i.id as intent_id, coalesce(nullif(i.summary, ''), i.payload) as text
        from intents i
        where i.user_id = u.id and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO_PICKED}
          and exists (select 1 from intent_networks inw join nets on nets.network_id = inw.network_id
                      where inw.intent_id = i.id and inw.visibility = 'networks_only' and ${OWNER_IN_NET})
        order by i.intro_potential desc nulls last, i.created_at desc
        limit 1
      ) it on true
      where u.email_verified and u.deleted_at is null and u.shadowbanned_at is null
        and u.id <> ${ownerUserId}
        ${like ? sql`and u.name ilike ${like}` : sql``}
        and not exists (select 1 from introducer_exclusions x
                        where x.introducer_user_id = ${ownerUserId} and x.excluded_user_id = u.id)
        and exists (select 1 from network_members um join nets on nets.network_id = um.network_id
                    where um.user_id = u.id and um.deleted_at is null)
      order by (it.intent_id is not null) desc, u.name asc
      limit ${limit}
    `));
    return {
      contacts: contactRows.map((r) => ({
        id: String(r.id), email: String(r.email), name: (r.name as string | null) ?? null,
        organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
        avatar: (r.avatar as string | null) || null, headline: (r.headline as string | null) || null,
      })),
      members: memberRows.map((r) => ({
        userId: String(r.user_id), name: String(r.name), avatar: (r.avatar as string | null) || null, intentId: r.intent_id ? String(r.intent_id) : null, intentText: String(r.text ?? ''),
      })),
    };
  }

  /**
   * Where the check for a person you picked stands: each pair made for them
   * that is still being checked, or was turned down in the past day. Pairs
   * that passed are on the desk, not here. Checking first, then newest.
   */
  async lookRows(ownerUserId: string, person: { kind: 'contact' | 'member'; id: string }): Promise<{
    id: string; status: 'checking' | 'unmatched'; failure: string | null;
    memberName: string; memberAvatar: string | null; intentText: string;
    contactId: string; contactName: string | null; contactEmail: string; contactLine: string | null; contactAvatar: string | null;
  }[]> {
    const rows = rowsOf(await db.execute(sql`
      select p.id, p.status, p.failure, u.name as member_name, u.avatar as member_avatar,
             coalesce(nullif(i.summary, ''), i.payload) as intent_text,
             c.id as contact_id, c.name, c.email, coalesce(c.photo, web.avatar) as contact_avatar,
             coalesce(web.intro, nullif(concat_ws(', ', c.title, c.organization), '')) as contact_line
      from opportunity_proposals p
      join intents i on i.id = p.intent_id
      join users u on u.id = i.user_id
      join contacts c on c.id = p.contact_id
      left join lateral (
        select g.avatar, g.intro from contact_research r join users g on ${RESEARCHED_SEAT}
        where r.email = lower(c.email) and r.status = 'found'
        limit 1
      ) web on true
      where p.introducer_user_id = ${ownerUserId} and p.detection->>'createdBy' = ${PICKED}
        and i.is_private = false
        and ${person.kind === 'member' ? sql`i.user_id = ${person.id}` : sql`c.id = ${person.id}`}
        and (p.status = 'checking' or (p.status = 'unmatched' and p.updated_at > now() - interval '1 day'))
      order by (p.status = 'checking') desc, p.updated_at desc
      limit 24
    `));
    return rows.map((r) => ({
      id: String(r.id), status: r.status === 'checking' ? 'checking' as const : 'unmatched' as const, failure: (r.failure as string | null) ?? null,
      memberName: String(r.member_name), memberAvatar: (r.member_avatar as string | null) || null, intentText: String(r.intent_text ?? ''),
      contactId: String(r.contact_id), contactName: (r.name as string | null) ?? null, contactEmail: String(r.email),
      contactLine: (r.contact_line as string | null) || null, contactAvatar: (r.contact_avatar as string | null) || null,
    }));
  }

  /** One of your contacts still open to suggest, with what research found about them, if it has. */
  async pickedContact(ownerUserId: string, contactId: string): Promise<(ContactCard & { headline: string; seatName: string }) | null> {
    const [r] = rowsOf(await db.execute(sql`
      select c.id, c.email, c.name, c.organization, c.title, g.name as seat_name, g.intro as headline
      from contacts c
      left join contact_research r on r.email = lower(c.email) and r.status = 'found'
      left join users g on ${RESEARCHED_SEAT}
      where c.id = ${contactId} and c.owner_user_id = ${ownerUserId}
        and c.removed_at is null and c.excluded_at is null and ${NOT_STOPPED} and c.matched_user_id is null
      limit 1
    `));
    if (!r) return null;
    return {
      id: String(r.id), email: String(r.email), name: (r.name as string | null) ?? null,
      organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
      seatName: String(r.seat_name ?? ''), headline: String(r.headline ?? ''),
    };
  }

  /**
   * For one member of your networks: each public intent of theirs you can
   * see, with your closest contacts by card, skipping pairs ever proposed.
   */
  async candidatesForMember(ownerUserId: string, memberUserId: string, perIntent: number): Promise<MatchCandidate[]> {
    const result = await db.execute(sql`
      with nets as (
        select m.network_id from network_members m
        join networks n on n.id = m.network_id and n.deleted_at is null
        where m.user_id = ${ownerUserId} and m.deleted_at is null
      ),
      its as (
        select i.id as intent_id, i.user_id as member_id, u.name as member_name, i.embedding,
               coalesce(nullif(i.summary, ''), i.payload) as text,
               (select inw.network_id from intent_networks inw join nets on nets.network_id = inw.network_id
                 where inw.intent_id = i.id and inw.visibility = 'networks_only' and ${OWNER_IN_NET} limit 1) as network_id
        from intents i join users u on u.id = i.user_id
        where i.user_id = ${memberUserId} and i.user_id <> ${ownerUserId} and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO_PICKED}
          and not exists (select 1 from introducer_exclusions x
                          where x.introducer_user_id = ${ownerUserId} and x.excluded_user_id = i.user_id)
      )
      select x.contact_id, x.email, x.name, x.organization, x.title, ${ownerUserId}::text as owner_user_id,
             its.network_id, its.intent_id, its.member_id, its.member_name, its.text, x.score
      from its
      cross join lateral (
        select c.id as contact_id, c.email, c.name, c.organization, c.title, 1 - (c.embedding <=> its.embedding) as score
        from contacts c
        where c.owner_user_id = ${ownerUserId} and c.embedding is not null
          and c.removed_at is null and c.excluded_at is null and ${NOT_STOPPED} and c.matched_user_id is null
          and not exists (select 1 from opportunity_proposals s
                          where s.introducer_user_id = ${ownerUserId} and s.intent_id = its.intent_id and s.contact_id = c.id)
        order by c.embedding <=> its.embedding
        limit ${perIntent}
      ) x
      where its.network_id is not null
    `);
    return rowsOf(result).map(toCandidate);
  }

  /** Public intents created since a moment, oldest first: the matcher's work queue. */
  async publicIntentsSince(since: Date, limit: number): Promise<{ id: string; createdAt: Date }[]> {
    const result = await db.execute(sql`
      select i.id, i.created_at from intents i join users u on u.id = i.user_id
      where i.created_at > ${since.toISOString()}::timestamptz and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO}
        and exists (select 1 from intent_networks inw where inw.intent_id = i.id and inw.visibility = 'networks_only')
      order by i.created_at asc
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({ id: String(r.id), createdAt: new Date(String(r.created_at)) }));
  }

  /** Store proposals in the opportunity format; a pair already proposed is left alone. */
  async insertProposals(rows: {
    introducerUserId: string; intentId: string; contactId: string; networkId: string; memberUserId: string;
    score: number; intentLine: string; contactLine: string; draft: string;
    /** Set for a pair made for a person the introducer picked. */
    picked?: boolean;
    /** Set for a pair made to fill out someone already on the desk. */
    toppedUp?: boolean;
  }[]): Promise<void> {
    if (!rows.length) return;
    const now = new Date().toISOString();
    await db.insert(opportunityProposals).values(rows.map((r) => ({
      introducerUserId: r.introducerUserId,
      intentId: r.intentId,
      contactId: r.contactId,
      networkId: r.networkId,
      detection: { source: 'introducer' as const, createdBy: r.picked ? PICKED : r.toppedUp ? TOPPED_UP : 'introducer-matcher', triggeredBy: r.intentId, timestamp: now },
      actors: [
        { role: 'party' as const, userId: r.memberUserId, networkId: r.networkId, intent: r.intentId },
        { role: 'party' as const, contactId: r.contactId, via: r.introducerUserId },
      ],
      interpretation: { category: 'introduction', reasoning: `${r.intentLine} ⇄ ${r.contactLine}`, confidence: r.score },
      context: { networkId: r.networkId },
      confidence: String(r.score),
      metadata: { introducer: { userId: r.introducerUserId, context: r.draft }, card: { member: r.intentLine, contact: r.contactLine } },
      status: 'checking' as const,
    }))).onConflictDoNothing();
    // New checking pairs: research their contacts.
    kickIntroducer('research');
  }

  // ─── the desk ──────────────────────────────────────────────────────────────

  /**
   * The desk: proposals still to act on (proposed, opening, failed). Proposed
   * pairs come first, only those still in the pool, best desk score first;
   * ties go to the closer contact, then the newer intent. The caller caps
   * how often one person shows.
   *
   * @param memberUserId - Only pairs for this member's intents.
   */
  async proposals(introducerUserId: string, id?: string, memberUserId?: string): Promise<ProposalRow[]> {
    const result = await db.execute(sql`
      select p.id, p.status, p.failure, p.confidence, ${DESK_SCORE} as score, p.detection, p.actors, p.interpretation, p.context, p.metadata,
             p.network_id, n.title as network_title, p.opportunity_id, p.created_at,
             u.id as member_id, u.name as member_name, u.avatar as member_avatar,
             i.id as intent_id, case when i.is_private then '' else coalesce(nullif(i.summary, ''), i.payload) end as intent_text,
             case when i.is_private then '' else i.payload end as intent_full,
             c.id as contact_id, c.email, c.name, c.organization, c.title,
             coalesce(c.photo, web.avatar) as contact_avatar, web.id as contact_ghost_id
      from opportunity_proposals p
      join intents i on i.id = p.intent_id
      join users u on u.id = i.user_id
      join contacts c on c.id = p.contact_id
      join networks n on n.id = p.network_id
      left join lateral (
        select g.id, g.avatar from contact_research r join users g on ${RESEARCHED_SEAT}
        where r.email = c.email and r.status = 'found'
        limit 1
      ) web on true
      where p.introducer_user_id = ${introducerUserId}
        ${memberUserId ? sql`and u.id = ${memberUserId}` : sql``}
        ${id ? sql`and p.id = ${id}` : sql`
        and p.status in ('proposed', 'opening', 'failed')
        and c.excluded_at is null and ${NOT_STOPPED} and c.matched_user_id is null
        and not exists (select 1 from introducer_exclusions x
                        where x.introducer_user_id = p.introducer_user_id and x.excluded_user_id = u.id)
        and (p.status <> 'proposed' or (${VISIBLE_MEMBER_SIDE} and ${IN_POOL} and ${JUDGED}))`}
      order by (p.status = 'proposed') desc, score desc, c.rank asc nulls last, i.created_at desc
      limit 300
    `);
    return rowsOf(result).map(toProposalRow);
  }

  /**
   * Pairs on the desk from before the judge: proposed straight from the
   * screen, never judged. Those still in the pool go back to checking, so
   * research and the judge read them like any new pair.
   * @returns The contacts they were made from, one per email.
   */
  async requeueUnjudged(introducerUserId: string): Promise<ContactCard[]> {
    const result = await db.execute(sql`
      with moved as (
        update opportunity_proposals p set status = 'checking', updated_at = now()
        from contacts c
        where c.id = p.contact_id and p.introducer_user_id = ${introducerUserId}
          and p.status = 'proposed' and not (p.metadata ? 'judgment') and ${IN_POOL}
        returning c.id, c.email, c.name, c.organization, c.title
      )
      select distinct on (lower(email)) id, email, name, organization, title from moved
    `);
    return rowsOf(result).map((r) => ({
      id: String(r.id), email: String(r.email), name: (r.name as string | null) ?? null,
      organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
    }));
  }

  async setProposal(id: string, patch: Partial<{ status: OpportunityProposalStatus; failure: string | null }>): Promise<void> {
    await db.update(opportunityProposals).set({ ...patch, updatedAt: new Date() }).where(eq(opportunityProposals.id, id));
  }

  /**
   * Opened: the contact's actor gets its seat (a person, no intent), the
   * proposal keeps the intro that was sent, and links the opportunity.
   */
  async markOpened(id: string, seatUserId: string, context: string, opportunityId: string): Promise<void> {
    await db.execute(sql`
      update opportunity_proposals set
        actors = jsonb_set(actors, '{1,userId}', to_jsonb(${seatUserId}::text)) #- '{1,intent}',
        metadata = jsonb_set(metadata, '{introducer,context}', to_jsonb(${context}::text)),
        status = 'opened', failure = null, opportunity_id = ${opportunityId}, updated_at = now()
      where id = ${id}
    `);
  }

  /** Move a proposal from one status to another; false when it was not in `from`. */
  async claimProposal(id: string, introducerUserId: string, from: OpportunityProposalStatus[], to: OpportunityProposalStatus): Promise<boolean> {
    const rows = await db.update(opportunityProposals)
      .set({ status: to, failure: null, updatedAt: new Date() })
      .where(and(
        eq(opportunityProposals.id, id),
        eq(opportunityProposals.introducerUserId, introducerUserId),
        inArray(opportunityProposals.status, from),
      ))
      .returning({ id: opportunityProposals.id });
    return rows.length > 0;
  }

  // ─── contacts list ─────────────────────────────────────────────────────────

  /** The owner's contacts, filtered and searched, with how many proposals each has waiting. */
  async listContacts(ownerUserId: string, options: { q?: string; filter: ContactFilter; limit: number; offset: number }): Promise<{ rows: ContactListRow[]; total: number }> {
    const q = options.q?.trim();
    const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const where = sql`c.owner_user_id = ${ownerUserId} and c.removed_at is null
      ${like ? sql`and (c.name ilike ${like} or c.email ilike ${like} or c.organization ilike ${like} or c.title ilike ${like})` : sql``}
      ${options.filter === 'closest' ? sql`and c.rank <= ${TOP_CONTACTS} and c.frequency > 0`
        : options.filter === 'not_on_index' ? sql`and c.matched_user_id is null and c.excluded_at is null`
        : options.filter === 'on_index' ? sql`and c.matched_user_id is not null`
          : options.filter === 'excluded' ? sql`and c.excluded_at is not null`
            : options.filter === 'researched' ? sql`and exists (select 1 from contact_research r join users g on ${RESEARCHED_SEAT} where r.email = c.email and r.status = 'found')` : sql``}`;
    const [count] = rowsOf(await db.execute(sql`select count(*)::int as n from contacts c where ${where}`));
    const result = await db.execute(sql`
      select c.id, c.email, c.name, c.organization, c.title, c.source, c.frequency, c.rank,
             c.matched_user_id is not null as on_index, c.excluded_at is not null as excluded,
             (select count(*)::int from opportunity_proposals p where p.contact_id = c.id and p.status = 'proposed') as proposals,
             web.name as web_name, web.intro as web_headline,
             -- Their own Index photo, else the face Google shows you for them, else the one found on the web.
             coalesce(mu.avatar, c.photo, web.avatar) as avatar
      from contacts c
      left join users mu on mu.id = c.matched_user_id and mu.deleted_at is null
      left join lateral (
        select g.name, g.intro, g.avatar
        from contact_research r join users g on ${RESEARCHED_SEAT}
        where r.email = c.email and r.status = 'found'
        limit 1
      ) web on true
      where ${where}
      order by ${options.filter === 'excluded'
        // Never-suggest reads newest first, so a fresh pick sits on the first page.
        ? sql`c.excluded_at desc, c.id`
        : options.filter === 'closest' ? sql`c.rank asc, c.id`
        : sql`proposals desc, (web.name is not null) desc, (c.title is not null or c.organization is not null) desc, c.name asc nulls last, c.email asc`}
      limit ${options.limit} offset ${options.offset}
    `);
    return {
      total: Number(count?.n ?? 0),
      rows: rowsOf(result).map((r) => ({
        id: String(r.id), email: String(r.email), name: (r.name as string | null) ?? null,
        organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
        source: String(r.source), onIndex: Boolean(r.on_index), excluded: Boolean(r.excluded), proposals: Number(r.proposals),
        web: r.web_name == null ? null : { name: String(r.web_name), headline: (r.web_headline as string | null) || null },
        avatar: (r.avatar as string | null) || null,
        frequency: Number(r.frequency ?? 0),
        rank: r.rank == null ? null : Number(r.rank),
      })),
    };
  }

  /** Never suggest this contact (or allow it again). Excluding also takes their waiting and checking proposals off the desk. */
  async setExcluded(ownerUserId: string, contactId: string, excluded: boolean): Promise<boolean> {
    const rows = await db.update(contacts)
      .set({ excludedAt: excluded ? new Date() : null })
      .where(and(eq(contacts.id, contactId), eq(contacts.ownerUserId, ownerUserId), isNull(contacts.removedAt)))
      .returning({ id: contacts.id });
    if (!rows.length) return false;
    if (excluded) {
      await db.update(opportunityProposals).set({ status: 'skipped', updatedAt: new Date() })
        .where(and(eq(opportunityProposals.contactId, contactId), inArray(opportunityProposals.status, ['checking', 'proposed', 'failed'])));
    }
    return true;
  }

  /** Members you said never to suggest, newest first. */
  async excludedMembers(introducerUserId: string): Promise<{ userId: string; name: string; avatar: string | null }[]> {
    return db
      .select({ userId: users.id, name: users.name, avatar: users.avatar })
      .from(introducerExclusions)
      .innerJoin(users, eq(users.id, introducerExclusions.excludedUserId))
      .where(eq(introducerExclusions.introducerUserId, introducerUserId))
      .orderBy(sql`${introducerExclusions.createdAt} desc`);
  }

  /**
   * Never suggest pairs with this member (or allow them again). Excluding also
   * takes the waiting proposals built on their intents off the desk.
   */
  async setMemberExcluded(introducerUserId: string, memberUserId: string, excluded: boolean): Promise<boolean> {
    if (!excluded) {
      await db.delete(introducerExclusions).where(and(
        eq(introducerExclusions.introducerUserId, introducerUserId),
        eq(introducerExclusions.excludedUserId, memberUserId),
      ));
      return true;
    }
    if (introducerUserId === memberUserId) return false;
    const [member] = await db.select({ id: users.id }).from(users).where(eq(users.id, memberUserId));
    if (!member) return false;
    await db.insert(introducerExclusions).values({ introducerUserId, excludedUserId: memberUserId }).onConflictDoNothing();
    await db.execute(sql`
      update opportunity_proposals p set status = 'skipped', updated_at = now()
      from intents i
      where i.id = p.intent_id and i.user_id = ${memberUserId}
        and p.introducer_user_id = ${introducerUserId} and p.status in ('checking', 'proposed', 'failed')
    `);
    return true;
  }

  /**
   * Remove one contact. The row stays, marked removed and excluded, so the
   * next Google sync doesn't bring it back; its waiting proposals are skipped.
   */
  async removeContact(ownerUserId: string, contactId: string): Promise<boolean> {
    const now = new Date();
    const rows = await db.update(contacts)
      .set({ removedAt: now, excludedAt: sql`coalesce(${contacts.excludedAt}, ${now})` })
      .where(and(eq(contacts.id, contactId), eq(contacts.ownerUserId, ownerUserId), isNull(contacts.removedAt)))
      .returning({ id: contacts.id });
    if (!rows.length) return false;
    await db.update(opportunityProposals).set({ status: 'skipped', updatedAt: now })
      .where(and(eq(opportunityProposals.contactId, contactId), inArray(opportunityProposals.status, ['checking', 'proposed', 'failed'])));
    return true;
  }

  /** Delete every contact the owner imported, and the proposals made from them. Opened introductions stay. */
  async deleteContacts(ownerUserId: string): Promise<number> {
    const rows = await db.delete(contacts).where(eq(contacts.ownerUserId, ownerUserId)).returning({ id: contacts.id });
    return rows.length;
  }

  /** Whether the introducer can still see this intent in this network. */
  async canIntroduce(introducerUserId: string, intentId: string, networkId: string): Promise<boolean> {
    const result = await db.execute(sql`
      select 1 from intents i
      join users u on u.id = i.user_id
      join intent_networks inw on inw.intent_id = i.id and inw.network_id = ${networkId} and inw.visibility = 'networks_only'
      join network_members m on m.network_id = ${networkId} and m.user_id = ${introducerUserId} and m.deleted_at is null
      where i.id = ${intentId} and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO_PICKED} and i.user_id <> ${introducerUserId}
      limit 1
    `);
    return rowsOf(result).length > 0;
  }

  // ─── introduction potential ────────────────────────────────────────────────

  // Kept short so turning this on does not judge, match and look up contacts for every intent ever written.
  /**
   * Live public intents nobody has scored yet (new, or reworded since),
   * newest first: the ones introducers cannot be shown until they are.
   */
  async unscoredIntents(limit: number): Promise<{ id: string; text: string }[]> {
    const result = await db.execute(sql`
      select i.id, i.payload from intents i join users u on u.id = i.user_id
      where ${LIVE_PUBLIC_INTENT} and i.intro_potential is null
        -- Only intents written or changed lately: an older one waits until its owner touches it.
        and greatest(i.created_at, i.updated_at) > now() - ${sql.raw(`interval '${SCORE_WINDOW_DAYS} days'`)}
        and exists (select 1 from intent_networks inw where inw.intent_id = i.id and inw.visibility = 'networks_only')
      order by i.created_at desc
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({ id: String(r.id), text: String(r.payload ?? '') }));
  }

  /** Record an intent's introduction potential, unless its words changed while it was being judged. */
  async setIntroPotential(intentId: string, text: string, score: number): Promise<void> {
    await db.update(schema.intents)
      .set({ introPotential: score })
      .where(and(eq(schema.intents.id, intentId), eq(schema.intents.payload, text)));
  }

  /**
   * An intent the introducer may be shown, with what a pair for it needs: its
   * owner, its words, and a network the two share (the pool network first).
   * Null when it is not one they can introduce for.
   */
  async intentForIntroducer(introducerUserId: string, intentId: string): Promise<{ memberUserId: string; networkId: string; text: string } | null> {
    const [r] = rowsOf(await db.execute(sql`
      select i.user_id, coalesce(nullif(i.summary, ''), i.payload) as text, inw.network_id
      from intents i
      join users u on u.id = i.user_id
      join intent_networks inw on inw.intent_id = i.id and inw.visibility = 'networks_only'
      join networks n on n.id = inw.network_id and n.deleted_at is null
      join network_members m on m.network_id = inw.network_id and m.user_id = ${introducerUserId} and m.deleted_at is null
      where i.id = ${intentId} and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO_PICKED} and i.user_id <> ${introducerUserId}
        and not exists (select 1 from introducer_exclusions x
                        where x.introducer_user_id = ${introducerUserId} and x.excluded_user_id = i.user_id)
      order by (inw.network_id = ${POOL_NETWORK_ID}) desc
      limit 1
    `));
    return r ? { memberUserId: String(r.user_id), networkId: String(r.network_id), text: String(r.text ?? '') } : null;
  }

  /** How many pairs for an intent are still alive for this introducer: shown, being checked, or just introduced. */
  async livePairs(introducerUserId: string, intentId: string): Promise<number> {
    const [r] = rowsOf(await db.execute(sql`
      select count(*)::int as n from opportunity_proposals p
      where p.introducer_user_id = ${introducerUserId} and p.intent_id = ${intentId}
        and p.status in ('proposed', 'checking', 'opening')
    `));
    return Number(r?.n ?? 0);
  }

  /**
   * More of the introducer's contacts to try for one intent: the closest
   * `maxRank` of them, never paired with it before, nearest to the intent
   * first. Contacts already looked up come ahead of the rest, since trying
   * them costs nothing; ones that could not be found online are left out.
   */
  async topUpContacts(introducerUserId: string, intentId: string, maxRank: number, limit: number): Promise<{ contact: ContactCard; score: number; researched: boolean }[]> {
    const result = await db.execute(sql`
      select c.id, c.email, c.name, c.organization, c.title, 1 - (i.embedding <=> c.embedding) as score,
             coalesce(r.status = 'found', false) as researched
      from contacts c
      join intents i on i.id = ${intentId}
      left join contact_research r on r.email = lower(c.email)
      where c.owner_user_id = ${introducerUserId} and c.removed_at is null and c.excluded_at is null
        and c.matched_user_id is null and ${NOT_STOPPED}
        and c.embedding is not null and i.embedding is not null and c.rank <= ${maxRank}
        and coalesce(r.status, 'found') <> 'not_found'
        and ${UNDER_PAIR_CAP}
        and not exists (select 1 from opportunity_proposals s
                        where s.introducer_user_id = ${introducerUserId} and s.intent_id = i.id and s.contact_id = c.id)
      order by coalesce(r.status = 'found', false) desc, i.embedding <=> c.embedding
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      contact: {
        id: String(r.id), email: String(r.email), name: (r.name as string | null) ?? null,
        organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
      },
      score: Number(r.score), researched: Boolean(r.researched),
    }));
  }

  /**
   * Put a pair the introducer chose themselves straight on their desk: no
   * lookup and no judge, since they know both people. A pair that was
   * skipped, settled, still being checked, or proposed by the matcher but
   * never shown (unjudged, or outside the pool) comes back as theirs; one
   * already opened is left alone.
   */
  async suggestPair(row: {
    introducerUserId: string; intentId: string; contactId: string; networkId: string; memberUserId: string;
    intentLine: string; contactLine: string;
  }): Promise<void> {
    await this.insertProposals([{ ...row, score: 1, draft: '', picked: true }]);
    await db.execute(sql`
      update opportunity_proposals
      set status = 'proposed', failure = null, updated_at = now(), confidence = '1',
          detection = jsonb_set(detection, '{createdBy}', to_jsonb(${PICKED}::text)),
          -- The desk shows only judged pairs: here the introducer is the judge.
          metadata = case when metadata ? 'judgment' then metadata
                          else metadata || '{"judgment": {"by": "introducer"}}'::jsonb end
      where introducer_user_id = ${row.introducerUserId} and intent_id = ${row.intentId} and contact_id = ${row.contactId}
        and status in ('proposed', 'checking', 'skipped', 'unmatched', 'failed')
    `);
  }

  // ─── introducing a member ──────────────────────────────────────────────────

  /**
   * Members you could introduce to an intent's owner yourself, by name:
   * verified people in a network where you can see that intent and its owner
   * is a member too. Never you, never the owner.
   */
  async pickableMembersFor(introducerUserId: string, intentId: string, q: string, limit: number): Promise<{ userId: string; name: string; avatar: string | null; headline: string | null }[]> {
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const result = await db.execute(sql`
      select pm.id, pm.name, pm.avatar, pm.intro
      from users pm
      where pm.email_verified and pm.deleted_at is null and pm.shadowbanned_at is null
        and pm.id <> ${introducerUserId} and pm.name ilike ${like}
        and exists (${this.sharedIntentNetwork(introducerUserId, intentId, sql`pm.id`)})
      order by pm.name asc
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      userId: String(r.id), name: String(r.name), avatar: (r.avatar as string | null) || null, headline: (r.intro as string | null) || null,
    }));
  }

  /**
   * The networks where an introduction of `memberUserId` to this intent's
   * owner can sit: the intent is shared there, and the introducer, the owner
   * and the member all belong. One row per network, with the owner.
   */
  private sharedIntentNetwork(introducerUserId: string, intentId: string, memberUserId: ReturnType<typeof sql>) {
    return sql`
      select i.user_id as owner_id, inw.network_id
      from intents i
      join users u on u.id = i.user_id
      join intent_networks inw on inw.intent_id = i.id and inw.visibility = 'networks_only'
      join networks n on n.id = inw.network_id and n.deleted_at is null
      join network_members mi on mi.network_id = inw.network_id and mi.user_id = ${introducerUserId} and mi.deleted_at is null
      join network_members mo on mo.network_id = inw.network_id and mo.user_id = i.user_id and mo.deleted_at is null
      join network_members mp on mp.network_id = inw.network_id and mp.user_id = ${memberUserId} and mp.deleted_at is null
        and mp.permissions && ARRAY['owner', 'member', 'admin']::text[]
      where i.id = ${intentId} and ${LIVE_PUBLIC_INTENT} and ${NEEDS_INTRO_PICKED}
        and i.user_id <> ${introducerUserId} and i.user_id <> ${memberUserId}
        and not exists (select 1 from introducer_exclusions x
                        where x.introducer_user_id = ${introducerUserId} and x.excluded_user_id = i.user_id)
    `;
  }

  /** Where you can introduce this member to this intent's owner (the pool network first), or null when you can't. */
  async memberIntroTarget(introducerUserId: string, intentId: string, memberUserId: string): Promise<{ ownerUserId: string; networkId: string } | null> {
    const [r] = rowsOf(await db.execute(sql`
      select t.owner_id, t.network_id
      from (${this.sharedIntentNetwork(introducerUserId, intentId, sql`${memberUserId}`)}) t
      join users pm on pm.id = ${memberUserId} and pm.id <> ${introducerUserId}
        and pm.email_verified and pm.deleted_at is null and pm.shadowbanned_at is null
      order by (t.network_id = ${POOL_NETWORK_ID}) desc
      limit 1
    `));
    return r ? { ownerUserId: String(r.owner_id), networkId: String(r.network_id) } : null;
  }

  /**
   * An opportunity these two people already have that is still alive (the
   * agents are talking, it waits on them, or they are connected), the one for
   * this intent first.
   */
  async liveOpportunityBetween(userA: string, userB: string, intentId: string): Promise<{ id: string; status: string; introducerUserId: string | null } | null> {
    const [r] = rowsOf(await db.execute(sql`
      select o.id, o.status, o.metadata->'introducer'->>'userId' as introducer
      from opportunities o
      where o.status in ('negotiating', 'pending', 'accepted')
        and jsonb_array_length(o.actors) = 2
        and o.actors @> ${JSON.stringify([{ userId: userA }])}::jsonb
        and o.actors @> ${JSON.stringify([{ userId: userB }])}::jsonb
      order by (o.actors @> ${JSON.stringify([{ intent: intentId }])}::jsonb) desc, o.updated_at desc
      limit 1
    `));
    return r ? { id: String(r.id), status: String(r.status), introducerUserId: (r.introducer as string | null) ?? null } : null;
  }

  /**
   * The introducer invited one of their contacts to Index themselves: every
   * pair waiting for that contact is stamped, and the ones the invite named
   * say so. Nothing is sent to anyone.
   * @returns How many pairs were stamped; 0 when the contact isn't theirs or has no pairs waiting.
   */
  async recordInvite(introducerUserId: string, contactId: string, namedIds: string[]): Promise<number> {
    const result = await db.execute(recordInviteSql(introducerUserId, contactId, namedIds));
    return rowsOf(result).length;
  }

  /** These pairs were just put in front of the introducer; ones stamped within the last hour keep their time. */
  async markShown(introducerUserId: string, proposalIds: string[]): Promise<void> {
    if (proposalIds.length) await db.execute(markShownSql(introducerUserId, proposalIds));
  }

  /**
   * Contacts who joined after their introducer invited them: an opportunity
   * they now have with someone who was looking for them, made since the
   * invite and not introduced by anyone, gets the introducer on it. Both then
   * see it as introduced, and both are emailed so once the agents agree.
   * @returns How many opportunities were credited.
   */
  async creditInvites(): Promise<number> {
    const result = await db.execute(creditInvitesSql());
    return rowsOf(result).length;
  }

  /**
   * Put the introducer and their note on an opportunity two members already
   * have, so both see it as introduced. Only one nobody introduced yet, and
   * only before they are connected.
   * @returns False when it was introduced or settled meanwhile.
   */
  async joinAsIntroducer(opportunityId: string, introducerUserId: string, context: string): Promise<boolean> {
    const result = await db.execute(sql`
      update opportunities
      set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('introducer',
            jsonb_build_object('userId', ${introducerUserId}::text, 'context', ${context}::text, 'notify', true)),
          updated_at = now()
      where id = ${opportunityId} and status in ('negotiating', 'pending') and metadata->'introducer' is null
      returning id
    `);
    return rowsOf(result).length > 0;
  }

  /** Mark an opportunity this introducer just opened between two members: both are emailed once the agents agree. */
  async flagMemberIntro(opportunityId: string, introducerUserId: string): Promise<void> {
    await db.execute(sql`
      update opportunities
      set metadata = jsonb_set(metadata, '{introducer,notify}', 'true'::jsonb)
      where id = ${opportunityId} and metadata->'introducer'->>'userId' = ${introducerUserId}
    `);
  }

  /**
   * Members introduced to each other from "someone else…" whose agents agreed
   * and who have not been emailed: one row per person still to tell. Someone
   * who already answered is not emailed.
   */
  async memberIntrosDue(limit: number): Promise<MemberIntroRow[]> {
    const result = await db.execute(sql`
      select o.id as opportunity_id, me.id as user_id, me.email, me.name,
             other.id as other_id, other.name as other_name, iu.name as introducer_name,
             coalesce(o.metadata->'introducer'->>'context', '') as context,
             exists (
               select 1 from opportunity_events e
               where e.opportunity_id = o.id and e.type = 'committed' and e.actor_user_id = other.id
             ) as other_said_yes,
             coalesce((select ns.preferences->>'opportunity' from user_notification_settings ns where ns.user_id = me.id), 'true') <> 'false' as wants_email
      from opportunities o
      cross join lateral jsonb_array_elements(o.actors) a
      cross join lateral jsonb_array_elements(o.actors) b
      join users me on me.id = a->>'userId' and me.email_verified and me.deleted_at is null
      join users other on other.id = b->>'userId' and other.id <> me.id and other.deleted_at is null
      join users iu on iu.id = o.metadata->'introducer'->>'userId' and iu.deleted_at is null
      where o.metadata->'introducer'->>'notify' = 'true'
        and o.status = 'pending'
        and jsonb_array_length(o.actors) = 2
        and not (coalesce(o.metadata->'introEmailedTo', '{}'::jsonb) ? me.id)
        and not exists (
          select 1 from opportunity_events e
          where e.opportunity_id = o.id and e.actor_user_id = me.id and e.type in ('committed', 'declined')
        )
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      opportunityId: String(r.opportunity_id),
      userId: String(r.user_id),
      email: String(r.email),
      name: String(r.name ?? ''),
      otherId: String(r.other_id),
      otherName: String(r.other_name ?? ''),
      introducerName: String(r.introducer_name ?? ''),
      context: String(r.context),
      otherSaidYes: r.other_said_yes === true,
      wantsEmail: r.wants_email !== false,
    }));
  }

  /** This person was told about the introduction (or keeps these emails off): never picked up again. */
  async markMemberIntroEmailed(opportunityId: string, userId: string): Promise<void> {
    await db.execute(sql`
      update opportunities
      set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{introEmailedTo}',
            coalesce(metadata->'introEmailedTo', '{}'::jsonb) || jsonb_build_object(${userId}::text, now()::text))
      where id = ${opportunityId}
    `);
  }

  /**
   * "Skip" on someone you can help: every pair still proposed for that
   * person is skipped, for the intent shown and for their other intents, so
   * saying it once is enough.
   */
  async dismissHelp(introducerUserId: string, intentId: string): Promise<void> {
    await db.execute(sql`
      update opportunity_proposals p
      set status = 'skipped', updated_at = now()
      where p.introducer_user_id = ${introducerUserId} and p.status = 'proposed'
        and p.intent_id in (select i.id from intents i
                            where i.user_id = (select o.user_id from intents o where o.id = ${intentId}))
    `);
  }

  // ─── seats ─────────────────────────────────────────────────────────────────

  /** The account an email already has, if any, with whether it is claimed or gone. */
  async accountByEmail(email: string): Promise<{ id: string; emailVerified: boolean; deleted: boolean; avatar: string | null } | null> {
    const [row] = await db.select({ id: users.id, emailVerified: users.emailVerified, deletedAt: users.deletedAt, avatar: users.avatar })
      .from(users).where(sql`lower(${users.email}) = lower(${email})`).limit(1);
    return row ? { id: row.id, emailVerified: row.emailVerified, deleted: row.deletedAt !== null, avatar: row.avatar ?? null } : null;
  }

  /**
   * The photo a person set on their own Google account, as any introducer's
   * contacts carry it. Photos an owner set in their address book are never returned.
   */
  async googleProfilePhoto(email: string): Promise<string | null> {
    const [row] = await db.select({ photo: contacts.photo }).from(contacts)
      .where(and(eq(contacts.email, email.toLowerCase()), eq(contacts.photoSource, 'profile'), isNotNull(contacts.photo)))
      .limit(1);
    return row?.photo ?? null;
  }

  /**
   * The account that already holds one of these profiles (LinkedIn, X or
   * GitHub), whatever its email: the same person under another address.
   * Live claimed accounts first, then unclaimed seats, then deleted ones.
   */
  async accountBySocials(links: { label: string; value: string }[]): Promise<{ id: string; emailVerified: boolean; deleted: boolean; avatar: string | null } | null> {
    const wanted = links
      .filter((l) => SAME_PERSON_LABELS.includes(l.label))
      .map((l) => ({ label: l.label, handle: socialHandle(l.value) }))
      .filter((l): l is { label: string; handle: string } => !!l.handle);
    if (!wanted.length) return null;
    const matches = sql.join(wanted.map((w) => sql`(s.label = ${w.label} and ${SOCIAL_HANDLE} = ${w.handle})`), sql` or `);
    const [row] = rowsOf(await db.execute(sql`
      select u.id, u.email_verified, u.deleted_at, u.avatar
      from user_socials s join users u on u.id = s.user_id
      where ${matches}
      order by (u.deleted_at is null) desc, u.email_verified desc, u.created_at asc
      limit 1
    `));
    return row ? { id: String(row.id), emailVerified: !!row.email_verified, deleted: row.deleted_at !== null, avatar: (row.avatar as string | null) ?? null } : null;
  }

  /** This address belongs to a member under another email: their contacts with it count as on Index. */
  async markContactsOnIndex(email: string, userId: string): Promise<void> {
    await db.execute(sql`
      update contacts set matched_user_id = ${userId}
      where email = ${email.toLowerCase()} and matched_user_id is null and owner_user_id <> ${userId}
    `);
  }

  /** A seat's profile links, as research stored them. */
  async seatSocials(seatUserId: string): Promise<string[]> {
    const rows = await db.select({ value: schema.userSocials.value }).from(schema.userSocials).where(eq(schema.userSocials.userId, seatUserId));
    return rows.map((r) => r.value);
  }

  /** Give an unclaimed seat the photo found for it; a claimed account's own avatar is never touched. */
  async setSeatAvatar(seatUserId: string, avatar: string): Promise<void> {
    await db.update(users).set({ avatar, updatedAt: new Date() })
      .where(and(eq(users.id, seatUserId), eq(users.emailVerified, false), isNull(users.avatar)));
  }

  /**
   * Seat someone outside Index: an unverified identity with no intents and no
   * network, so discovery never finds them. Morning briefs are off; signing in
   * with the email claims it. Null when the email already has an account.
   */
  async createSeat(person: {
    email: string; name: string; intro: string | null; socials: { label: string; value: string }[];
  }): Promise<{ userId: string } | null> {
    return db.transaction(async (tx) => {
      // A stop that landed while research ran: no ghost, nothing kept.
      const [stopped] = await tx.select({ email: schema.doNotContact.email }).from(schema.doNotContact)
        .where(eq(schema.doNotContact.email, person.email.trim().toLowerCase())).limit(1);
      if (stopped) return null;
      const [user] = await tx.insert(users)
        .values({ email: person.email, name: person.name, intro: person.intro, emailVerified: false })
        .onConflictDoNothing()
        .returning({ id: users.id });
      if (!user) return null;
      if (person.socials.length) await tx.insert(schema.userSocials).values(person.socials.map((s) => ({ userId: user.id, ...s })));
      await tx.insert(schema.userNotificationSettings).values({ userId: user.id, preferences: { morningBrief: false } });
      return { userId: user.id };
    });
  }

  // ─── research ──────────────────────────────────────────────────────────────

  /**
   * Emails with a checking proposal still to settle, oldest first: ones to
   * research (skipping ones tried 3 times or within 30 minutes), ones already
   * found not to exist online, and ones already found (judged, not researched, at most every 30 minutes).
   */
  /** Whether any checking pair is left for research to settle, due now or after its backoff. */
  async hasChecking(): Promise<boolean> {
    const result = await db.execute(sql`
      select 1
      from opportunity_proposals p
      join intents i on i.id = p.intent_id
      join users u on u.id = i.user_id
      join contacts c on c.id = p.contact_id
      left join contact_research r on r.email = lower(c.email)
      where p.status = 'checking' and ${VISIBLE_MEMBER_SIDE} and ${OPEN_CONTACT_SIDE} and ${IN_POOL}
        and (r.status in ('not_found', 'found') or (r.status is null and (r.email is null or r.attempts < 3)))
      limit 1
    `);
    return rowsOf(result).length > 0;
  }

  async checkingDue(limit: number): Promise<{ email: string; contact: ContactCard }[]> {
    const result = await db.execute(sql`
      select * from (
      select distinct on (lower(c.email)) lower(c.email) as key, p.created_at,
             c.id as contact_id, c.email, c.name, c.organization, c.title
      from opportunity_proposals p
      join intents i on i.id = p.intent_id
      join users u on u.id = i.user_id
      join contacts c on c.id = p.contact_id
      left join contact_research r on r.email = lower(c.email)
      where p.status = 'checking' and ${VISIBLE_MEMBER_SIDE} and ${OPEN_CONTACT_SIDE} and ${IN_POOL}
        and (
          r.status = 'not_found'
          or (r.status = 'found' and (r.last_attempt_at is null or r.last_attempt_at < now() - interval '30 minutes'))
          or (r.status is null and (r.email is null or (r.attempts < 3 and (r.last_attempt_at is null or r.last_attempt_at < now() - interval '30 minutes'))))
        )
      order by lower(c.email), p.created_at asc
      ) due
      order by created_at asc
      limit ${limit}
    `);
    return rowsOf(result)
      .map((r) => ({
        email: String(r.key),
        contact: {
          id: String(r.contact_id), email: String(r.email), name: (r.name as string | null) ?? null,
          organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
        },
      }));
  }

  /**
   * What the judge reads for one checking pair: the introducer, the member
   * and the member's intent, and the ghost found for the contact's email.
   * Only public intents are ever read; null when the pair can't be judged
   * (no ghost, the member's intent is private now).
   */
  async judgeInput(proposalId: string, email: string): Promise<{
    introducer: { name: string; intro: string | null; intents: string[] };
    member: { name: string; intro: string | null; intent: string; network: string };
    contact: { name: string; headline: string; socials: string[] };
  } | null> {
    const result = await db.execute(sql`
      select iu.id as introducer_id, iu.name as introducer_name, iu.intro as introducer_intro,
             mu.name as member_name, mu.intro as member_intro,
             case when i.is_private then null else coalesce(nullif(i.summary, ''), i.payload) end as intent_text,
             g.id as ghost_id, g.name as ghost_name, g.intro as ghost_intro,
             n.title as network_title
      from opportunity_proposals p
      join networks n on n.id = p.network_id
      join intents i on i.id = p.intent_id
      join users mu on mu.id = i.user_id
      join users iu on iu.id = p.introducer_user_id
      join contact_research r on r.email = ${email.toLowerCase()} and r.status = 'found'
      join users g on g.id = r.seat_user_id
      where p.id = ${proposalId} and p.status = 'checking'
    `);
    const [row] = rowsOf(result);
    if (!row || !row.intent_text) return null;
    const introducerIntents = await db.execute(sql`
      select coalesce(nullif(i.summary, ''), i.payload) as text
      from intents i
      where i.user_id = ${String(row.introducer_id)}
        and i.archived_at is null and (i.status is null or i.status = 'active') and i.is_private = false
      order by i.created_at desc
      limit 5
    `);
    const socials = await db.select({ value: schema.userSocials.value }).from(schema.userSocials)
      .where(eq(schema.userSocials.userId, String(row.ghost_id)));
    return {
      introducer: {
        name: String(row.introducer_name), intro: (row.introducer_intro as string | null) ?? null,
        intents: rowsOf(introducerIntents).map((r) => String(r.text)).filter(Boolean),
      },
      member: { name: String(row.member_name), intro: (row.member_intro as string | null) ?? null, intent: String(row.intent_text), network: String(row.network_title ?? '') },
      contact: { name: String(row.ghost_name), headline: String(row.ghost_intro ?? ''), socials: socials.map((s) => s.value) },
    };
  }

  /** A judged pair worth both sides: shown on the desk. Only a pair still checking is changed. */
  async promoteProposal(id: string, pair: {
    confidence: number; card: { member: string; contact: string }; draft: string;
    judgment: { memberGets: string; contactGets: string; memberGains: number; contactGains: number };
  }): Promise<void> {
    const reasoning = `${pair.card.member} ⇄ ${pair.card.contact}`;
    await db.execute(sql`
      update opportunity_proposals set
        status = 'proposed',
        confidence = ${String(pair.confidence)},
        interpretation = coalesce(interpretation, '{}'::jsonb)
          || jsonb_build_object('reasoning', ${reasoning}::text, 'confidence', ${pair.confidence}::float8),
        metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{introducer}',
                     coalesce(metadata->'introducer', '{}'::jsonb) || jsonb_build_object('context', ${pair.draft}::text))
          || jsonb_build_object(
               'card', jsonb_build_object('member', ${pair.card.member}::text, 'contact', ${pair.card.contact}::text),
               'judgment', jsonb_build_object('memberGets', ${pair.judgment.memberGets}::text, 'contactGets', ${pair.judgment.contactGets}::text,
                                              'memberGains', ${pair.judgment.memberGains}::int, 'contactGains', ${pair.judgment.contactGains}::int)),
        updated_at = now()
      where id = ${id} and status = 'checking'
    `);
  }

  /**
   * What a draft intro for one of the introducer's waiting pairs is written
   * from: the two people and the introducer. The contact is described by what
   * research found when it found them, else by their card.
   */
  async draftInput(introducerUserId: string, proposalId: string): Promise<{
    introducer: { name: string; intro: string | null; intents: string[] };
    member: { name: string; intro: string | null; intent: string; network: string };
    contact: { name: string; headline: string; socials: string[] };
  } | null> {
    const [row] = rowsOf(await db.execute(sql`
      select iu.name as introducer_name, iu.intro as introducer_intro,
             mu.name as member_name, mu.intro as member_intro,
             case when i.is_private then null else i.payload end as intent_text,
             c.name as contact_name, c.email, c.title, c.organization,
             g.id as ghost_id, g.name as ghost_name, g.intro as ghost_intro,
             n.title as network_title
      from opportunity_proposals p
      join networks n on n.id = p.network_id
      join intents i on i.id = p.intent_id
      join users mu on mu.id = i.user_id
      join users iu on iu.id = p.introducer_user_id
      join contacts c on c.id = p.contact_id
      left join contact_research r on r.email = lower(c.email) and r.status = 'found'
      left join users g on g.id = r.seat_user_id and g.deleted_at is null
      where p.id = ${proposalId} and p.introducer_user_id = ${introducerUserId} and p.status in ('proposed', 'failed')
    `));
    if (!row || !row.intent_text) return null;
    const socials = row.ghost_id
      ? await db.select({ value: schema.userSocials.value }).from(schema.userSocials).where(eq(schema.userSocials.userId, String(row.ghost_id)))
      : [];
    const card = [row.title, row.organization].filter(Boolean).join(', ');
    return {
      introducer: { name: String(row.introducer_name), intro: (row.introducer_intro as string | null) ?? null, intents: [] },
      member: { name: String(row.member_name), intro: (row.member_intro as string | null) ?? null, intent: String(row.intent_text), network: String(row.network_title ?? '') },
      contact: {
        name: String(row.ghost_name ?? row.contact_name ?? String(row.email).split('@')[0]),
        headline: String(row.ghost_intro ?? card ?? ''),
        socials: socials.map((s) => s.value),
      },
    };
  }

  /** Keep a draft intro on a waiting pair that has none, so it is there next time. */
  async saveDraft(id: string, draft: string): Promise<void> {
    await db.execute(sql`
      update opportunity_proposals set
        metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{introducer}',
                     coalesce(metadata->'introducer', '{}'::jsonb) || jsonb_build_object('context', ${draft}::text)),
        updated_at = now()
      where id = ${id} and status in ('proposed', 'failed') and coalesce(metadata->'introducer'->>'context', '') = ''
    `);
  }

  /** A judged pair that doesn't work both ways: settled with the reason. Only a pair still checking is changed. */
  async unmatchProposal(id: string, failure: string): Promise<void> {
    await db.update(opportunityProposals)
      .set({ status: 'unmatched', failure, updatedAt: new Date() })
      .where(and(eq(opportunityProposals.id, id), eq(opportunityProposals.status, 'checking')));
  }

  /**
   * Checking pairs nothing will ever work on again: the member left the
   * pair's network or no longer stands, the intent stopped being public and
   * live there, the introducer left, or the contact side closed. Research and
   * the judge skip them, so without this they sit in checking for good and
   * count against the contact's open pairs. Pairs only outside the pool
   * (rank moved) are left alone, since a re-rank can bring them back.
   * @returns How many were settled.
   */
  async retireStaleChecking(failure: string): Promise<number> {
    const result = await db.execute(sql`
      update opportunity_proposals p set status = 'unmatched', failure = ${failure}, updated_at = now()
      from intents i, users u, contacts c
      where i.id = p.intent_id and u.id = i.user_id and c.id = p.contact_id
        and p.status = 'checking' and p.updated_at < now() - interval '1 day'
        and not (${VISIBLE_MEMBER_SIDE} and ${OPEN_CONTACT_SIDE})
      returning p.id
    `);
    return rowsOf(result).length;
  }

  /** A found email's judging left pairs checking: wait out the backoff before judging it again. */
  async touchResearch(email: string): Promise<void> {
    await db.update(schema.contactResearch).set({ lastAttemptAt: new Date() }).where(eq(schema.contactResearch.email, email.toLowerCase()));
  }

  /**
   * The ghost found for an email, if it is still one. A seat can hold another
   * address of the same person, so one claimed under that address is no seat.
   */
  async foundSeatId(email: string): Promise<string | null> {
    const [row] = rowsOf(await db.execute(sql`
      select g.id from contact_research r join users g on ${RESEARCHED_SEAT}
      where r.email = ${email.toLowerCase()}
    `));
    return row ? String(row.id) : null;
  }

  /** A found row lost its ghost: forget the result so the email is researched again after the backoff. */
  async clearResearch(email: string): Promise<void> {
    await db.update(schema.contactResearch)
      .set({ status: null, seatUserId: null, attempts: 0, lastAttemptAt: new Date() })
      .where(eq(schema.contactResearch.email, email.toLowerCase()));
  }

  /** After giving up: start the count over but keep the last try's time, so a later pair retries after the backoff. */
  async resetResearchAttempts(email: string): Promise<void> {
    await db.update(schema.contactResearch).set({ attempts: 0 }).where(eq(schema.contactResearch.email, email.toLowerCase()));
  }

  /** Whether research settled this email, if it did. */
  async researchStatus(email: string): Promise<'found' | 'not_found' | null> {
    const [row] = await db.select({ status: schema.contactResearch.status }).from(schema.contactResearch)
      .where(eq(schema.contactResearch.email, email.toLowerCase()));
    return row?.status ?? null;
  }

  /** Count one research try, before it runs. @returns How many tries the email has had, this one included. */
  async recordAttempt(email: string): Promise<number> {
    const now = new Date();
    const [row] = await db.insert(schema.contactResearch).values({ email: email.toLowerCase(), attempts: 1, lastAttemptAt: now })
      .onConflictDoUpdate({
        target: schema.contactResearch.email,
        set: { attempts: sql`${schema.contactResearch.attempts} + 1`, lastAttemptAt: now },
      })
      .returning({ attempts: schema.contactResearch.attempts });
    return row?.attempts ?? 1;
  }

  /** Every proposal of one status made from a contact with this email, across introducers. */
  async proposalsForEmail(email: string, status: 'checking'): Promise<ProposalRow[]> {
    const result = await db.execute(sql`
      select p.id, p.status, p.failure, p.confidence, p.detection, p.actors, p.interpretation, p.context, p.metadata,
             p.network_id, n.title as network_title, p.opportunity_id, p.created_at,
             u.id as member_id, u.name as member_name, u.avatar as member_avatar,
             i.id as intent_id, case when i.is_private then '' else coalesce(nullif(i.summary, ''), i.payload) end as intent_text,
             case when i.is_private then '' else i.payload end as intent_full,
             c.id as contact_id, c.email, c.name, c.organization, c.title
      from opportunity_proposals p
      join intents i on i.id = p.intent_id
      join users u on u.id = i.user_id
      join contacts c on c.id = p.contact_id
      join networks n on n.id = p.network_id
      where lower(c.email) = ${email.toLowerCase()} and p.status = ${status}
        and ${VISIBLE_MEMBER_SIDE} and ${OPEN_CONTACT_SIDE}
      order by p.created_at asc
    `);
    return rowsOf(result).map(toProposalRow);
  }

  /** What a research try found, or a seat taken as it is. Final; the try itself was counted by `recordAttempt`. */
  async recordResearch(email: string, outcome: 'found' | 'not_found', seatUserId?: string): Promise<void> {
    const key = email.toLowerCase();
    const now = new Date();
    const set = { status: outcome, seatUserId: outcome === 'found' ? seatUserId ?? null : null, researchedAt: now, lastAttemptAt: now };
    await db.insert(schema.contactResearch).values({ email: key, attempts: 1, ...set })
      .onConflictDoUpdate({ target: schema.contactResearch.email, set });
  }

  /** Woken introductions a member said yes to, whose contact was not emailed yet. */
  async outreachDue(limit: number): Promise<OutreachRow[]> {
    const result = await db.execute(sql`
      select o.id as opportunity_id, seat.id as seat_id, seat.email, seat.name as seat_name,
             intro.name as introducer_name, mu.id as member_id, mu.name as member_name,
             -- An intent made private after the member said yes is never emailed.
             case when mi.is_private then '' else coalesce(nullif(mi.summary, ''), mi.payload) end as member_intent,
             coalesce(o.metadata->'introducer'->>'context', '') as context,
             exists (
               select 1 from opportunity_events e
               where e.opportunity_id = o.id and e.type = 'committed' and e.actor_user_id = mu.id
             ) as member_said_yes,
             coalesce((select ns.preferences->>'opportunity' from user_notification_settings ns where ns.user_id = mu.id), 'true') <> 'false' as wants_email
      from opportunity_proposals s
      join opportunities o on o.id = s.opportunity_id
      join users seat on seat.id = s.actors->1->>'userId' and not seat.email_verified and seat.deleted_at is null
      join users intro on intro.id = s.introducer_user_id
      join intents mi on mi.id = s.intent_id
      join users mu on mu.id = mi.user_id
      -- Sent once the agents agree; the member's yes is not waited for.
      -- A pass or an expiry before the cron runs is never emailed.
      where s.status = 'opened'
        and o.status = 'pending'
        and o.metadata->>'introOutreachAt' is null
        and not exists (select 1 from do_not_contact dnc where dnc.email = lower(seat.email))
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      opportunityId: String(r.opportunity_id),
      seatUserId: String(r.seat_id),
      email: String(r.email),
      seatName: (r.seat_name as string | null) ?? null,
      introducerName: String(r.introducer_name),
      memberId: String(r.member_id),
      memberName: String(r.member_name),
      memberIntent: String(r.member_intent),
      context: String(r.context),
      memberSaidYes: r.member_said_yes === true,
    }));
  }

  /**
   * The newest introduction waiting on this user as the introduced contact:
   * they sit on it `via` an introducer, the agents agreed, and they haven't
   * answered. Null when there is none.
   */
  async waitingIntroduction(userId: string): Promise<WaitingIntroduction | null> {
    const [r] = rowsOf(await db.execute(sql`
      select o.id as opportunity_id, mu.id as member_id, mu.name as member_name, iu.name as introducer_name
      from opportunities o
      cross join lateral jsonb_array_elements(o.actors) me
      cross join lateral jsonb_array_elements(o.actors) other
      join users mu on mu.id = other->>'userId' and mu.deleted_at is null
      join users iu on iu.id = me->>'via'
      where me->>'userId' = ${userId} and me ? 'via'
        and other->>'userId' <> ${userId} and other->>'role' = 'party'
        and o.status = 'pending'
        and not exists (
          select 1 from opportunity_events e
          where e.opportunity_id = o.id and e.actor_user_id = ${userId} and e.type in ('committed', 'declined')
        )
      order by o.updated_at desc
      limit 1
    `));
    if (!r) return null;
    return {
      opportunityId: String(r.opportunity_id),
      memberId: String(r.member_id),
      memberName: String(r.member_name ?? ''),
      introducerName: String(r.introducer_name ?? ''),
    };
  }

  // ─── stop ──────────────────────────────────────────────────────────────────

  /** True when this address asked Index to stop introducing them. */
  /** A user's display name, or '' when there is none. */
  async userName(userId: string): Promise<string> {
    const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.name?.trim() ?? '';
  }

  async isDoNotContact(email: string): Promise<boolean> {
    const [row] = await db.select({ email: schema.doNotContact.email }).from(schema.doNotContact)
      .where(eq(schema.doNotContact.email, email.trim().toLowerCase())).limit(1);
    return !!row;
  }

  /**
   * Stop introducing this address, for good. Its ghost (an account nobody
   * claimed) is stripped to a tombstone: research, links and sessions go,
   * the email is freed, and its open introductions end as no fit. Pairs still
   * waiting on any introducer's desk are taken off. A claimed account is
   * left alone: that person is on Index and can delete it themselves.
   * Returns what was found for the address.
   */
  async stopContact(email: string, source: 'link' | 'one_click' | 'staff'): Promise<'stopped' | 'member'> {
    const address = email.trim().toLowerCase();
    return db.transaction(async (tx) => {
      const [account] = await tx.select({ id: users.id, emailVerified: users.emailVerified, deletedAt: users.deletedAt })
        .from(users).where(sql`lower(${users.email}) = ${address}`).limit(1);
      if (account?.emailVerified && !account.deletedAt) return 'member';
      // Their ghost: the account under this address, or the seat research matched to it under another of their addresses.
      let seat = account && !account.emailVerified ? { id: account.id, email: address, deletedAt: account.deletedAt } : null;
      if (!seat && !account?.emailVerified) {
        const [found] = rowsOf(await tx.execute(sql`
          select g.id, g.email, g.deleted_at from contact_research r join users g on ${RESEARCHED_SEAT}
          where r.email = ${address}
        `));
        if (found) seat = { id: String(found.id), email: String(found.email).toLowerCase(), deletedAt: found.deleted_at as Date | null };
      }
      // Both addresses: the person asked to stop, not one of their inboxes.
      const addresses = seat && seat.email !== address ? [address, seat.email] : [address];
      for (const a of addresses) await tx.insert(schema.doNotContact).values({ email: a, source }).onConflictDoNothing();
      // Only a ghost is stripped; a deleted member's own account is left as their deletion left it.
      if (seat) {
        const ghost = seat.id;
        // End open introductions through the event log, as a decline does, so no later event revives them.
        const open = rowsOf(await tx.execute(sql`
          select id from opportunities
          where status in ('negotiating', 'pending')
            and exists (select 1 from jsonb_array_elements(actors) a where a->>'userId' = ${ghost})
        `)).map((r) => String(r.id));
        for (const id of open) await applyOpportunityEvent(tx, id, { type: 'declined', actorUserId: null });
        // What research wrote about them and what their agent said: the reasoning, their turns, any intents.
        await tx.execute(sql`
          update opportunities set interpretation = jsonb_set(interpretation, '{reasoning}', '""'::jsonb)
          where exists (select 1 from jsonb_array_elements(actors) a where a->>'userId' = ${ghost})
        `);
        await tx.execute(sql`delete from negotiation_turns where seat_user_id = ${ghost}`);
        await tx.execute(sql`delete from intent_networks where intent_id in (select id from intents where user_id = ${ghost})`);
        await tx.execute(sql`delete from intents where user_id = ${ghost}`);
        await tx.delete(schema.userSocials).where(eq(schema.userSocials.userId, ghost));
        await tx.delete(schema.userNotificationSettings).where(eq(schema.userNotificationSettings.userId, ghost));
        await tx.delete(schema.sessions).where(eq(schema.sessions.userId, ghost));
        await tx.delete(schema.accounts).where(eq(schema.accounts.userId, ghost));
        await tx.update(users).set({
          // Neutral, so nobody who sees the ended introduction learns they asked to stop.
          name: 'Someone', intro: null, avatar: null, location: null,
          email: `removed-${ghost}@removed.invalid`, deletedAt: seat.deletedAt ?? new Date(), updatedAt: new Date(),
        }).where(eq(users.id, ghost));
        await tx.delete(schema.contactResearch).where(eq(schema.contactResearch.seatUserId, ghost));
      }
      await tx.delete(schema.contactResearch).where(inArray(schema.contactResearch.email, addresses));
      await tx.execute(sql`
        update opportunity_proposals p set status = 'unmatched', failure = ${CANT_INTRODUCE}
        from contacts c
        where c.id = p.contact_id and lower(c.email) in (${sql.join(addresses.map((a) => sql`${a}`), sql`, `)}) and p.status in ('proposed', 'checking')
      `);
      // The line research wrote about them, on every desk's pairs with them.
      await tx.execute(sql`
        update opportunity_proposals p
        set metadata = (coalesce(p.metadata, '{}'::jsonb) #- '{card,contact}') #- '{judgment}',
            interpretation = jsonb_set(p.interpretation, '{reasoning}', '""'::jsonb)
        from contacts c
        where c.id = p.contact_id and lower(c.email) in (${sql.join(addresses.map((a) => sql`${a}`), sql`, `)})
      `);
      return 'stopped';
    });
  }

  // ─── after the contact says yes ────────────────────────────────────────────

  /**
   * Introductions where the contact said yes and the member hasn't been told:
   * one email to the member each. Only yeses from the last day, so nothing
   * old is ever sent.
   */
  async answeredDue(limit: number): Promise<AnsweredRow[]> {
    const result = await db.execute(sql`
      select o.id as opportunity_id, o.status, mu.id as member_id, mu.email as member_email, mu.name as member_name,
             cu.id as contact_id, cu.name as contact_name, iu.name as introducer_name,
             exists (
               select 1 from opportunity_events e
               where e.opportunity_id = o.id and e.type = 'committed' and e.actor_user_id = mu.id
             ) as member_said_yes
      from opportunity_proposals s
      join opportunities o on o.id = s.opportunity_id
      join users cu on cu.id = s.actors->1->>'userId' and cu.deleted_at is null
      join users iu on iu.id = s.introducer_user_id
      join intents mi on mi.id = s.intent_id
      join users mu on mu.id = mi.user_id and mu.deleted_at is null
      where s.status = 'opened'
        and o.status in ('pending', 'accepted')
        and o.metadata->>'introAnsweredAt' is null
        and exists (
          select 1 from opportunity_events e
          where e.opportunity_id = o.id and e.type = 'committed' and e.actor_user_id = cu.id
            and e.at > now() - interval '1 day'
        )
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      opportunityId: String(r.opportunity_id),
      memberId: String(r.member_id),
      memberEmail: String(r.member_email),
      memberName: String(r.member_name ?? ''),
      contactId: String(r.contact_id),
      contactName: String(r.contact_name ?? ''),
      introducerName: String(r.introducer_name ?? ''),
      memberSaidYes: r.member_said_yes === true,
      wantsEmail: r.wants_email !== false,
    }));
  }

  /**
   * Matches a member said yes to whose other side has never signed in, and
   * that no introducer is carrying (those get the introduction email instead).
   * At most one per person: someone matched by several members hears from one
   * today and the rest on later days. Only yeses from `since` on, so turning
   * this on does not email old matches.
   */
  async ghostInviteDue(limit: number, since: Date): Promise<GhostInviteRow[]> {
    return this.ghostInvites(limit, since, false);
  }

  /** Whether an invitation waits out its person's one-a-day cap, so the step knows to look again later. */
  async ghostInviteHeld(since: Date): Promise<boolean> {
    return (await this.ghostInvites(1, since, true)).length > 0;
  }

  private async ghostInvites(limit: number, since: Date, held: boolean): Promise<GhostInviteRow[]> {
    const result = await db.execute(sql`
      select * from (
        select distinct on (g.id)
               o.id as opportunity_id, g.id as ghost_id, g.email, g.name as ghost_name,
               m.id as member_id, m.name as member_name, n.title as network_title
        from opportunities o
        join users a on a.id = o.actors->0->>'userId'
        join users b on b.id = o.actors->1->>'userId'
        cross join lateral (
          select case when a.email_verified then b.id else a.id end as ghost_id,
                 case when a.email_verified then a.id else b.id end as member_id
        ) p
        join users g on g.id = p.ghost_id and not g.email_verified and g.deleted_at is null
        join users m on m.id = p.member_id and m.email_verified and m.deleted_at is null and m.shadowbanned_at is null
        left join networks n on n.id = o.context->>'networkId' and n.deleted_at is null
        where o.status in ('pending', 'accepted')
          and jsonb_array_length(o.actors) = 2
          and o.metadata->'introducer' is null
          and o.metadata->>'ghostInvitedAt' is null
          and o.metadata->>'ghostContactedAt' is null
          and o.metadata->>'introOutreachAt' is null
          and exists (
            select 1 from opportunity_events e
            where e.opportunity_id = o.id and e.type = 'committed'
              and e.actor_user_id = m.id and e.at >= ${since.toISOString()}::timestamptz
          )
          and g.email like '%@%.%' and g.email not like '%.invalid'
          and not exists (select 1 from do_not_contact dnc where dnc.email = lower(g.email))
          and ${held ? sql`exists` : sql`not exists`} (
            select 1 from opportunities o2
            where o2.actors @> jsonb_build_array(jsonb_build_object('userId', g.id))
              and (o2.metadata->>'ghostInvitedAt')::timestamptz > now() - interval '1 day'
          )
        order by g.id, o.updated_at
      ) due
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      opportunityId: String(r.opportunity_id),
      ghostUserId: String(r.ghost_id),
      email: String(r.email),
      ghostName: (r.ghost_name as string | null) ?? null,
      memberId: String(r.member_id),
      memberName: String(r.member_name ?? ''),
      networkTitle: (r.network_title as string | null) ?? null,
    }));
  }

  async markOpportunity(opportunityId: string, key: 'introOutreachAt' | 'introAnsweredAt' | 'ghostInvitedAt'): Promise<void> {
    await db.execute(sql`
      update opportunities
      set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(${key}::text, now()::text)
      where id = ${opportunityId}
    `);
  }

  // ─── progress ──────────────────────────────────────────────────────────────

  /**
   * Introductions the viewer opened, newest first: who, and the opportunity's status. Never the turns.
   * `hideCleared` leaves out ended ones the viewer cleared from their list.
   */
  async introductions(viewerId: string, opportunityId?: string, limit = 20, hideCleared = false): Promise<IntroductionRow[]> {
    const result = await db.execute(sql`
      select o.id as opportunity_id, o.status, o.created_at, o.updated_at,
             o.metadata->'introducer'->>'context' as context,
             n.initiator_user_id as a_user, ua.name as a_name, ua.avatar as a_avatar,
             case when ia.is_private then '' else coalesce(nullif(ia.summary, ''), ia.payload) end as a_text,
             n.responder_user_id as b_user,
             -- A removed contact shows under the name in the introducer's own address book, never as removed.
             case when ub.deleted_at is not null and not ub.email_verified
               then coalesce((select c.name from opportunity_proposals s join contacts c on c.id = s.contact_id where s.opportunity_id = o.id limit 1), 'your contact')
               else ub.name end as b_name,
             ub.avatar as b_avatar,
             case when ib.id is null or ib.is_private then '' else coalesce(nullif(ib.summary, ''), ib.payload, '') end as b_text
      from opportunities o
      join negotiations n on n.opportunity_id = o.id
      join users ua on ua.id = n.initiator_user_id
      join users ub on ub.id = n.responder_user_id
      join intents ia on ia.id = n.initiator_intent_id
      left join intents ib on ib.id = n.responder_intent_id
      where o.metadata->'introducer'->>'userId' = ${viewerId}
        -- A contact introduced through Introduce sits as a person, with no intent.
        -- Identity introductions between members are left out, as before,
        -- except a member the introducer picked under "someone else…".
        and (ib.id is not null or (n.responder_intent_id is null and o.actors->1->>'via' is not null)
             or o.metadata->'introducer'->>'notify' = 'true')
        ${opportunityId ? sql`and o.id = ${opportunityId}` : sql``}
        ${hideCleared ? sql`and not (o.metadata->>'introClearedAt' is not null and o.status in ('accepted', 'rejected', 'expired'))` : sql``}
      order by o.created_at desc
      limit ${limit}
    `);
    return rowsOf(result).map((r) => ({
      opportunityId: String(r.opportunity_id),
      status: String(r.status),
      createdAt: new Date(String(r.created_at)),
      updatedAt: new Date(String(r.updated_at)),
      context: String(r.context ?? ''),
      a: { userId: String(r.a_user), name: String(r.a_name), avatar: (r.a_avatar as string | null) ?? null, intentText: String(r.a_text) },
      b: { userId: String(r.b_user), name: String(r.b_name), avatar: (r.b_avatar as string | null) ?? null, intentText: String(r.b_text) },
    }));
  }

  /**
   * "Clear" on the introducer's list: every introduction they opened that has
   * ended leaves it. The introductions themselves are untouched.
   *
   * @returns How many were cleared.
   */
  async clearEndedIntroductions(viewerId: string): Promise<number> {
    const result = await db.execute(sql`
      update opportunities
      set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('introClearedAt', now()::text)
      where metadata->'introducer'->>'userId' = ${viewerId}
        and status in ('accepted', 'rejected', 'expired')
        and metadata->>'introClearedAt' is null
      returning id
    `);
    return rowsOf(result).length;
  }

  /**
   * What each person lets their introducers learn. A person with no setting
   * shares the status and a note: their agent writes one when the talks settle.
   * A contact who has not signed up has no agent of their own to write it.
   */
  async reportSettings(userIds: string[]): Promise<Map<string, IntroducerReportSetting>> {
    const settings = new Map<string, IntroducerReportSetting>(userIds.map((id) => [id, 'note']));
    if (!userIds.length) return settings;
    const rows = await db.select({ userId: schema.userNotificationSettings.userId, preferences: schema.userNotificationSettings.preferences })
      .from(schema.userNotificationSettings)
      .where(inArray(schema.userNotificationSettings.userId, userIds));
    for (const row of rows) {
      const value = (row.preferences as { introducerReports?: unknown } | null)?.introducerReports;
      if (value === 'status' || value === 'none') settings.set(row.userId, value);
    }
    return settings;
  }

  /** Notes the seats sent back, oldest first. Who sent each is never returned. */
  async reports(opportunityIds: string[]): Promise<Map<string, { note: string; at: Date }[]>> {
    const grouped = new Map<string, { note: string; at: Date }[]>();
    if (!opportunityIds.length) return grouped;
    const rows = await db.select({ opportunityId: schema.opportunityEvents.opportunityId, data: schema.opportunityEvents.data, at: schema.opportunityEvents.at })
      .from(schema.opportunityEvents)
      .where(and(inArray(schema.opportunityEvents.opportunityId, opportunityIds), eq(schema.opportunityEvents.type, 'report')))
      .orderBy(schema.opportunityEvents.at);
    for (const row of rows) {
      const note = typeof row.data?.note === 'string' ? row.data.note : '';
      if (!note) continue;
      const list = grouped.get(row.opportunityId) ?? [];
      list.push({ note, at: row.at });
      grouped.set(row.opportunityId, list);
    }
    return grouped;
  }

  /** What reporting back reads of an opportunity: its status, its introducer, and its seats. */
  async reportTarget(opportunityId: string): Promise<{ status: string; introducerUserId: string | null; actorIds: string[] } | null> {
    const [row] = await db.select({
      status: schema.opportunities.status,
      actors: schema.opportunities.actors,
      introducer: sql<string | null>`${schema.opportunities.metadata}->'introducer'->>'userId'`,
    })
      .from(schema.opportunities)
      .where(eq(schema.opportunities.id, opportunityId))
      .limit(1);
    if (!row) return null;
    return {
      status: row.status,
      introducerUserId: row.introducer ?? null,
      actorIds: (row.actors ?? []).map((actor) => actor.userId).filter(Boolean),
    };
  }

  /** Whether this seat already reported on this opportunity. */
  async hasReported(opportunityId: string, userId: string): Promise<boolean> {
    const [row] = await db.select({ id: schema.opportunityEvents.id })
      .from(schema.opportunityEvents)
      .where(and(eq(schema.opportunityEvents.opportunityId, opportunityId), eq(schema.opportunityEvents.actorUserId, userId), eq(schema.opportunityEvents.type, 'report')))
      .limit(1);
    return !!row;
  }

  /** Display names for a set of users. */
  async names(userIds: string[]): Promise<Map<string, string>> {
    if (!userIds.length) return new Map();
    const rows = await db.select({ id: users.id, name: users.name }).from(users).where(and(inArray(users.id, userIds), isNotNull(users.name)));
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}

function toCandidate(r: Row): MatchCandidate {
  return {
    introducerUserId: String(r.owner_user_id),
    networkId: String(r.network_id),
    score: Number(r.score),
    member: { userId: String(r.member_id), name: String(r.member_name), intentId: String(r.intent_id), intentText: String(r.text) },
    contact: {
      id: String(r.contact_id), email: String(r.email), name: (r.name as string | null) ?? null,
      organization: (r.organization as string | null) ?? null, title: (r.title as string | null) ?? null,
    },
  };
}

export const introducerDatabaseAdapter = new IntroducerDatabaseAdapter();
