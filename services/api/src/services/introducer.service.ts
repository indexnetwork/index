import { answer, createModel, type Model } from '../lib/ai/model';
import { decideNegotiationOpening, identityPairKeyOf } from '@indexnetwork/protocol';

import { auth } from '../lib/betterauth/auth.instance';
import { executeSendEmail } from '../lib/email/transport.helper';
import { replyAddress } from '../lib/email/reply-address';
import { introductionsOffLink } from '../lib/app-link';
import { escapeHtml } from '../lib/escapeHtml';
import { CALENDAR_SCOPE, addCounts, meetingFrequency } from '../lib/introducer/calendar-frequency';
import { GMAIL_SCOPE, sentFrequency } from '../lib/introducer/gmail-frequency';
import { draftIntro, judgePair } from '../lib/introducer/judge';
import { contactInviteEmail, invitedRecently, rotate, wantedContacts } from '../lib/introducer/invite';
import { introPotential } from '../lib/introducer/potential';
import { findSeatAvatar } from '../lib/introducer/avatar';
import { onePerName } from '../lib/introducer/one-per-name';
import { CONTACT_RESEARCH_ENABLED, researchPerson } from '../lib/introducer/research';
import { log } from '../lib/log';
import { appendClientOpportunityEvent } from '../lib/opportunity/opportunity.command';
import { publishUserEvent, type UserEvent } from '../lib/user-events';
import { EmbedderAdapter } from '../adapters/embedder.adapter';
import { detectSocialLabel } from '../adapters/database.shared';
import { negotiationDatabaseAdapter } from '../adapters/negotiation.database.adapter';
import { introducerDatabaseAdapter, TOP_CONTACTS, type ContactCard, type ContactInput, type IntroducerDatabaseAdapter, type IntroductionRow, type ContactFilter, type ContactListRow, type MatchCandidate, type ProposalRow, type WaitingIntroduction, type AnsweredRow, type MemberIntroRow, CANT_INTRODUCE, INTRO_POTENTIAL_MIN } from '../adapters/introducer.database.adapter';

const logger = log.service.from('IntroducerService');

/** Read access to saved contacts and to "other contacts" (people you've emailed). */
export const CONTACT_SCOPES = [
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/contacts.other.readonly',
] as const;

const PEOPLE_API = 'https://people.googleapis.com/v1';
/** Google caps a page at 1000; 10 pages per source is plenty for a preview. */
const MAX_PAGES = 10;
/** Contacts are re-read from Google in the background once the last sync is this old. */
const SYNC_EVERY_MS = 24 * 60 * 60_000;
/** Below this cosine similarity a card and an intent are not worth a screen. */
const MATCH_FLOOR = 0.2;
/** Contacts read per new intent, across everyone who can introduce it. */
const PER_INTENT = 24;
/** Research: emails per sweep, how many run at once, and tries before giving up. */
const RESEARCH_PER_SWEEP = 10;
const RESEARCH_CONCURRENCY = 3;
const RESEARCH_ATTEMPTS = 3;
/** Intents read per newly synced contact. */
const PER_CONTACT = 3;
/** Pairs one screen call judges. */
const SCREEN_BATCH = 15;
/** Regenerate: intents read per pool contact, pairs checked per run, and contacts checked at once. */
const REGENERATE_PER_CONTACT = 5;
const REGENERATE_MAX = TOP_CONTACTS * REGENERATE_PER_CONTACT;
const REGENERATE_CONCURRENCY = 4;
/** The judge's value (0 to 100) a pair needs to reach the desk: below it, one side gains too little. */
const VALUE_FLOOR = 50;
/** The desk, on Home and on Introduce alike: how many people, and how many contacts each keeps. */
const HELP_SIZE = 30;
const HELP_CANDIDATES = 5;
/** People on the desk one contact may be suggested for at once; the rest wait until those are woken or skipped. */
const HELP_PER_CONTACT = 3;
/** How many contacts each person on the desk should have, when that many fit. */
const HELP_TARGET = 3;
/** Topping a person up: how far down the introducer's contacts to look, and how many to try per person. */
const TOP_UP_RANK = 100;
const TOP_UP_TRIES = 6;
/** Paid lookups one top-up run may start, and how long before the same introducer is topped up again. */
const TOP_UP_LOOKUPS = 12;
const TOP_UP_EVERY_MS = 6 * 60 * 60_000;
/** Unscored intents judged per background pass, and how many at a time. */
const SCORE_BATCH = 60;
const SCORE_CONCURRENCY = 6;
/** How many people the "ask someone" picker returns. */
/** Pick a person: matches of each kind shown, contacts read per member intent, and pairs checked per run (each may be researched, a paid call). */
const PICK_LIMIT = 6;
const GENERATE_PER_INTENT = 6;
const GENERATE_MAX = 8;
const EMBED_BATCH = 64;
const INTRODUCER_REASONING = 'Opened by a third party who knows the second person; that person is not on Index.';
/** The same, for two people who are both on Index. */
const MEMBER_INTRODUCER_REASONING = 'Opened by a third party who knows both people.';
const WEB_APP_URL = process.env.WEB_APP_URL ?? 'https://index.network';

let screenModel: Model | null = null;
function introModel(): Model {
  screenModel ??= createModel({
    apiKey: process.env.OPENROUTER_API_KEY,
    headers: { 'HTTP-Referer': 'https://index.network/introduce', 'X-Title': 'Index Intro Desk' },
    // Prompts carry Google contact data: no provider may keep or train on them.
    zeroRetention: true,
  });
  return screenModel;
}

interface ScreenResult {
  pairs: { i: number; member: string; contact: string; intro: string }[];
}

const screenSchema = {
  type: 'object',
  properties: {
    pairs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer', description: 'The pair number from the list.' },
          member: { type: 'string', description: 'At most 6 words completing "<member first name> …" with what they need, e.g. "needs a payments design partner". Lowercase, no period.' },
          contact: { type: 'string', description: 'At most 6 words completing "<contact first name> …" with who they are for this pair, from their card only, e.g. "runs checkout at Stripe". Lowercase, no period.' },
          intro: { type: 'string', description: "Two short sentences in the introducer's voice to both people, first names, saying concretely why they should talk. Claim nothing about the contact beyond their card. No flattery, no emoji." },
        },
        required: ['i', 'member', 'contact', 'intro'],
        additionalProperties: false,
      },
    },
  },
  required: ['pairs'],
  additionalProperties: false,
};

export type ImportOutcome =
  | { kind: 'ok'; total: number; onIndex: number }
  | { kind: 'not_linked' }
  | { kind: 'missing_scope' }
  | { kind: 'google_error'; status: number };

export interface IntroducerStatus {
  google: { linked: boolean; contactsScope: boolean; gmailScope: boolean; calendarScope: boolean };
  contacts: { total: number; onIndex: number; lastImportAt: string | null };
  /**
   * What pairs are drawn from: the contacts in play, and the network when it's
   * the pool network. `ranked` when they're ranked by how often you email or
   * meet them; without it they're just saved contacts first.
   */
  pool: { contacts: number; network: string | null; ranked: boolean };
  /** Test mode: sending an intro is accepted and nothing happens. */
  dryRun?: boolean;
}

/**
 * A proposal on the Intro Desk: an opportunity nobody has opened yet, in the
 * opportunity format (`detection`, `actors`, `interpretation`, `context`,
 * `confidence`), plus what the card shows. The contact's actor has
 * `contactId` and `via` until opening seats them.
 */
export interface OpportunityProposalView {
  id: string;
  status: ProposalRow['status'];
  /** Why opening failed, said to the introducer. */
  failure: string | null;
  detection: ProposalRow['detection'];
  actors: ProposalRow['actors'];
  interpretation: ProposalRow['interpretation'];
  context: ProposalRow['context'];
  confidence: number;
  /** Where the pair ranks: what the side that gains less gets, times how close the contact is, times how fresh the intent is. */
  score: number;
  /** What your agent said each side gets, one sentence each; null for a pair you added yourself. */
  why: { member: string; contact: string } | null;
  opportunityId: string | null;
  networkTitle: string;
  member: { userId: string; name: string; avatar: string | null; line: string; intentId: string; intentText: string; intentFull: string };
  /** ghostUserId: the contact's identity-only ghost, so the card can open its page. */
  contact: { id: string; name: string; line: string; detail: string | null; avatar: string | null; ghostUserId: string | null };
  /** The draft intro, `metadata.introducer.context` once opened. */
  draft: string;
}

/**
 * One of your contacts who is not on Index, and the people in your networks
 * who could use an introduction to them, best first. `email` is the contact's
 * own address, so you can invite them yourself; only you ever see it.
 */
export interface WantedContactView {
  contact: OpportunityProposalView['contact'] & { email: string };
  pairs: OpportunityProposalView[];
  /** When you invited them to Index yourself; null when you haven't. */
  invitedAt: string | null;
}

/** Someone you can help: one intent of theirs and the contacts of yours who fit it, best first. */
export interface HelpRow {
  intentId: string;
  intentText: string;
  /** The intent as its owner wrote it, for the opened row. */
  intentFull: string;
  member: { userId: string; name: string; avatar: string | null };
  candidates: {
    proposalId: string;
    /** `opening`: you introduced them and both agents are being woken. */
    status: 'proposed' | 'opening';
    contact: OpportunityProposalView['contact'];
    draft: string;
  }[];
}

/** A contact in the owner's contacts list. Only the owner ever reads these. */
export interface ContactView {
  id: string;
  name: string;
  email: string;
  detail: string | null;
  source: 'saved' | 'emailed';
  onIndex: boolean;
  excluded: boolean;
  proposals: number;
  /** What research found on the public web, once Introduce has looked them up. */
  web: { name: string; headline: string | null } | null;
  /** Their photo, when one is known: the member's own, or the one found for their seat. */
  avatar: string | null;
  /** Meetings in the past year (plus sent emails, when Gmail is on), counted at the last sync. */
  frequency: number;
  /** Their place among the closest contacts Introduce draws from; null outside them. */
  rank: number | null;
}

/** Someone you can pick on Introduce: a member of your networks (id = user id) or one of your contacts (id = contact id). */
export interface PickablePerson {
  kind: 'member' | 'contact';
  id: string;
  name: string;
  avatar: string | null;
  /** A member's public intent, or what's known about a contact. */
  line: string | null;
  /** A member's intent that line is from, so you can introduce someone to it yourself. */
  intentId?: string;
  /** Your contact's address, to tell apart contacts with the same name. Never set for a member. */
  email?: string;
}

/**
 * One person Index is checking, or checked, for someone you picked: the
 * other side of the pair (your contact for a member you picked, the member
 * for a contact you picked) and where the check stands. Ones that fit are
 * pairs on the desk, never here.
 */
export interface LookRow {
  id: string;
  status: 'checking' | 'no_fit' | 'not_found';
  name: string;
  avatar: string | null;
  /** Who they are, or for a member what they are looking for. */
  line: string | null;
}

type EmailAccount = NonNullable<Awaited<ReturnType<IntroducerDatabaseAdapter['accountByEmail']>>>;

/** What researching an email, or taking its existing account, came to. */
type SeatOutcome =
  | { kind: 'seated'; userId: string }
  | { kind: 'on_index' | 'opted_out' | 'not_found' }
  | { kind: 'unavailable'; attempts: number };

/**
 * Introducing a member you picked yourself. `opened`: a new introduction, the
 * agents are woken. `joined`: they already had an opportunity, now shown to
 * both as introduced by you. `connected`: they are already connected, nothing
 * changes. `taken`: someone else introduced them already. `ended`: you
 * introduced them before and it is over.
 */
export type MemberIntroOutcome =
  | { kind: 'opened' | 'joined'; opportunityId: string }
  | { kind: 'connected' | 'taken' | 'ended' | 'not_found' | 'not_opened' };

export type WakeOutcome = { kind: 'ok' } | { kind: 'not_found' } | { kind: 'busy' } | { kind: 'gone' };

/**
 * What an introducer learns about an introduction: where it ended up, never
 * how. No turns, no whose-move, no wording, and a "no fit" never says which
 * side or whether an agent or a person said it. `private` means it left the
 * talks and one of the two keeps the outcome from introducers (their
 * `introducerReports` setting is `none`).
 */
export type IntroductionPhase = 'talking' | 'agreed' | 'met' | 'no_fit' | 'quiet' | 'private';

/** A note one side sent back. It never says which side. */
export interface IntroductionReport {
  note: string;
  at: string;
}

export interface IntroductionProgress {
  opportunityId: string;
  createdAt: string;
  /** When its status was last written. */
  updatedAt: string;
  context: string;
  a: IntroductionRow['a'];
  b: IntroductionRow['b'];
  phase: IntroductionPhase;
  reports: IntroductionReport[];
}

/** The phase an opportunity status reads as, before anyone's setting hides it. */
export function phaseOf(status: string): Exclude<IntroductionPhase, 'private'> {
  return status === 'accepted' ? 'met'
    : status === 'rejected' ? 'no_fit'
      : status === 'expired' ? 'quiet'
        : status === 'pending' ? 'agreed'
          : 'talking';
}

/** Longest note a seat may send its introducer. */
export const REPORT_NOTE_MAX = 280;

const INTRODUCE_URL = `${(process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '')}/introduce`;

const PHASE_LABEL: Record<IntroductionPhase, string> = {
  talking: 'talking',
  agreed: 'agreed',
  met: 'met',
  no_fit: 'no fit',
  quiet: 'went quiet',
  private: 'ended',
};

/** One line on where an introduction is, as the Introduce page says it. */
export function phaseLine(p: Pick<IntroductionProgress, 'a' | 'b' | 'phase'>): string {
  const A = firstName(p.a.name), B = firstName(p.b.name);
  switch (p.phase) {
    case 'talking': return 'Both agents are awake and talking privately.';
    case 'agreed': return `The agents agreed. Now it's up to ${A} and ${B}.`;
    case 'met': return `${A} and ${B} both said yes. They're connected.`;
    case 'no_fit': return "It wasn't a fit. Nothing more happens.";
    case 'quiet': return 'It went quiet before both said yes.';
    case 'private': return 'It ended. One of them keeps how it went private.';
  }
}

export type ReportResult = { id: string } | { error: string; status: number };



interface GooglePerson {
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
  organizations?: { name?: string; title?: string }[];
  photos?: { url?: string; default?: boolean; metadata?: { source?: { type?: string } } }[];
}

/**
 * The photo Google has for someone: the one they set on their own account
 * ('profile') before one the owner set in their address book ('contact').
 * Google's lettered placeholders are skipped.
 */
function googlePhoto(person: GooglePerson): { photo: string | null; photoSource: 'profile' | 'contact' | null } {
  const real = (person.photos ?? []).filter((p) => p.url && !p.default && /^https:\/\//.test(p.url));
  const own = real.find((p) => p.metadata?.source?.type === 'PROFILE');
  const pick = own ?? real.find((p) => p.metadata?.source?.type === 'CONTACT');
  return pick ? { photo: pick.url!, photoSource: own ? 'profile' : 'contact' } : { photo: null, photoSource: null };
}

const FAILURES = {
  on_index: 'They joined Index since; their agent can find this on its own.',
  // Never why: the person asked Index to stop, not to tell their contacts.
  opted_out: CANT_INTRODUCE,
  not_found: "We couldn't find them online.",
  research_unavailable: "We couldn't look them up. Try again later.",
  not_visible: "That intent isn't public in a network you share any more.",
  not_opened: "The agents couldn't be woken. Try again.",
} as const;

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function contactName(card: ContactCard): string {
  return card.name?.trim() || card.email.split('@')[0]!;
}

/** The card the matcher embeds and the screen reads: name, role, company, work domain. */
function cardText(card: ContactCard): string {
  const domain = card.email.split('@')[1] ?? '';
  const role = [card.title, card.organization].filter(Boolean).join(', ');
  return [contactName(card), role || null, domain ? `(${domain})` : null].filter(Boolean).join(' — ');
}

/**
 * The introducer. A member's Google contacts are matched, in the background,
 * against public intents in the networks they share; the member picks a pair
 * on the Intro Desk and wakes it. The contact is reached through the member,
 * one hop, never through a network: their seat is in no network, discovery
 * never returns it, and nobody but the introducer can reach them. Progress is
 * the introduction's phase only.
 */
export class IntroducerService {
  // Contact cards come from Google: no provider may keep or train on them.
  private readonly embedder = new EmbedderAdapter({ zeroRetention: true });
  private readonly syncing = new Set<string>();
  private readonly regenerating = new Set<string>();

  constructor(private readonly adapter: IntroducerDatabaseAdapter = introducerDatabaseAdapter) {}

  // ─── contacts ──────────────────────────────────────────────────────────────

  async status(userId: string): Promise<IntroducerStatus> {
    const [account, counts, pool] = await Promise.all([
      this.adapter.googleAccount(userId),
      this.adapter.contactCounts(userId),
      this.adapter.poolSummary(userId),
    ]);
    const granted = (account?.scope ?? '').split(/[,\s]+/);
    return {
      google: {
        linked: account !== undefined,
        // Google access tokens last an hour. Without a refresh token the grant
        // is spent once that hour is up, so ask the member to connect again.
        contactsScope: !!account?.usable && CONTACT_SCOPES.every((s) => granted.includes(s)),
        gmailScope: !!account?.usable && granted.includes(GMAIL_SCOPE),
        calendarScope: !!account?.usable && granted.includes(CALENDAR_SCOPE),
      },
      contacts: {
        total: counts.total,
        onIndex: counts.onIndex,
        lastImportAt: counts.lastImportAt?.toISOString() ?? null,
      },
      pool,
      dryRun: process.env.INTRODUCER_DRY_RUN === 'true',
    };
  }

  /**
   * Keep contacts current without a button: once the last sync is a day old,
   * read Google again in the background. Contacts removed there go here too.
   */
  syncIfStale(userId: string, status: IntroducerStatus): void {
    const last = status.contacts.lastImportAt;
    if (!status.google.contactsScope || !last || Date.now() - Date.parse(last) < SYNC_EVERY_MS) return;
    void this.importContacts(userId).catch((error) => logger.warn('Background contact sync failed', { userId, error: String(error) }));
  }

  /**
   * Read saved contacts and people-you've-emailed from Google, make the stored
   * list match, and mark who is already on Index. Runs on connect, then daily.
   * Matching the new contacts continues in the background.
   */
  async importContacts(userId: string): Promise<ImportOutcome> {
    if (this.syncing.has(userId)) {
      const counts = await this.adapter.contactCounts(userId);
      return { kind: 'ok', total: counts.total, onIndex: counts.onIndex };
    }
    this.syncing.add(userId);
    try {
      const outcome = await this.syncContacts(userId);
      if (outcome.kind === 'ok') {
        void this.matchContacts(userId).catch((error) => logger.warn('Matching new contacts failed', { userId, error: String(error) }));
      }
      return outcome;
    } finally {
      this.syncing.delete(userId);
    }
  }

  private async syncContacts(userId: string): Promise<ImportOutcome> {
    const status = await this.status(userId);
    if (!status.google.linked) return { kind: 'not_linked' };
    if (!status.google.contactsScope) return { kind: 'missing_scope' };

    let accessToken: string;
    try {
      const tokens = await auth.api.getAccessToken({ body: { providerId: 'google', userId } });
      accessToken = tokens.accessToken;
    } catch (error) {
      logger.warn('Google access token unavailable', { userId, error: String(error) });
      return { kind: 'missing_scope' };
    }

    const rows = new Map<string, ContactInput>();
    const add = (people: GooglePerson[], source: ContactInput['source']) => {
      for (const person of people) {
        const org = person.organizations?.[0];
        for (const address of person.emailAddresses ?? []) {
          const email = address.value?.trim().toLowerCase();
          if (!email || !email.includes('@') || rows.has(email)) continue;
          rows.set(email, {
            email,
            name: person.names?.[0]?.displayName?.trim() || null,
            organization: org?.name?.trim() || null,
            title: org?.title?.trim() || null,
            source,
            ...googlePhoto(person),
          });
        }
      }
    };

    const saved = await this.fetchAll(accessToken, '/people/me/connections', { personFields: 'names,emailAddresses,organizations,photos' }, 'connections');
    if ('status' in saved) return saved.status === 401 ? { kind: 'missing_scope' } : { kind: 'google_error', status: saved.status };
    add(saved.people, 'google_contacts');

    const other = await this.fetchAll(accessToken, '/otherContacts', { readMask: 'names,emailAddresses,photos' }, 'otherContacts');
    if ('status' in other) return other.status === 401 ? { kind: 'missing_scope' } : { kind: 'google_error', status: other.status };
    add(other.people, 'google_other');

    await this.adapter.replaceContacts(userId, [...rows.values()]);
    // Closeness is how often you email (Gmail) and meet (Calendar) each person.
    // Both are optional: without them, saved contacts rank before people you've only emailed.
    const [sent, met] = await Promise.all([
      process.env.INTRODUCER_GMAIL === '1' && status.google.gmailScope ? sentFrequency(accessToken) : null,
      process.env.INTRODUCER_CALENDAR === '1' && status.google.calendarScope ? meetingFrequency(accessToken) : null,
    ]);
    const frequency = addCounts(sent, met);
    await this.adapter.rankContacts(userId, frequency);
    const counts = await this.adapter.contactCounts(userId);
    logger.info('Contacts synced', { userId, total: counts.total, onIndex: counts.onIndex });
    return { kind: 'ok', total: counts.total, onIndex: counts.onIndex };
  }

  private async fetchAll(
    accessToken: string,
    path: string,
    params: Record<string, string>,
    listKey: 'connections' | 'otherContacts',
  ): Promise<{ people: GooglePerson[] } | { status: number }> {
    const people: GooglePerson[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ ...params, pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
      const res = await fetch(`${PEOPLE_API}${path}?${query}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!res.ok) {
        logger.warn('Google People API refused', { path, status: res.status });
        return { status: res.status };
      }
      const body = await res.json() as { nextPageToken?: string } & Record<string, GooglePerson[] | undefined>;
      people.push(...(body[listKey] ?? []));
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return { people };
  }

  // ─── matching (background) ─────────────────────────────────────────────────

  /** Embed contact cards that have none yet. @returns The ids embedded. */
  async embedContacts(limit: number, ownerUserId?: string): Promise<string[]> {
    const done: string[] = [];
    while (done.length < limit) {
      const cards = await this.adapter.contactsToEmbed(Math.min(EMBED_BATCH, limit - done.length), ownerUserId);
      if (!cards.length) break;
      const vectors = await this.embedder.generate(cards.map(cardText)) as number[][];
      await this.adapter.setContactEmbeddings(cards.map((card, i) => ({ id: card.id, embedding: vectors[i]! })));
      done.push(...cards.map((c) => c.id));
      if (cards.length < EMBED_BATCH) break;
    }
    return done;
  }

  /** After a sync: embed this member's new cards and match them to intents they can see. */
  async matchContacts(userId: string): Promise<number> {
    const ids = await this.embedContacts(5000, userId);
    let kept = 0;
    for (let i = 0; i < ids.length; i += 200) {
      const candidates = await this.adapter.candidatesForContacts(userId, ids.slice(i, i + 200), PER_CONTACT);
      kept += await this.screenAndStore(candidates);
    }
    if (ids.length) logger.info('Matched new contacts', { userId, embedded: ids.length, kept });
    return kept;
  }

  /**
   * Judge intents nobody has scored yet for how much a warm introduction
   * would help. One that clears the threshold is matched to introducers at
   * once, since it may be older than the sweep's cursor; the rest are never
   * shown to them. A failed judgment leaves the intent for the next pass.
   * @returns How many were scored, of how many were read.
   */
  async scoreIntents(limit: number): Promise<{ scored: number; seen: number }> {
    const pending = await this.adapter.unscoredIntents(limit);
    let scored = 0;
    for (let i = 0; i < pending.length; i += SCORE_CONCURRENCY) {
      await Promise.all(pending.slice(i, i + SCORE_CONCURRENCY).map(async (intent) => {
        const score = await introPotential(intent.text);
        if (score === null) return;
        await this.adapter.setIntroPotential(intent.id, intent.text, score);
        scored += 1;
        if (score >= INTRO_POTENTIAL_MIN) {
          await this.matchIntent(intent.id).catch((error) => logger.warn('Matching a scored intent failed', { intentId: intent.id, error: String(error) }));
        }
      }));
    }
    if (scored) logger.info('Scored introduction potential', { scored });
    return { scored, seen: pending.length };
  }

  /** A new public intent: find who, among the members who can see it, knows someone for it. */
  async matchIntent(intentId: string): Promise<number> {
    const candidates = await this.adapter.candidatesForIntent(intentId, PER_INTENT);
    return this.screenAndStore(candidates);
  }

  private async screenAndStore(all: MatchCandidate[]): Promise<number> {
    const candidates = all.filter((c) => c.score >= MATCH_FLOOR);
    let kept = 0;
    for (let i = 0; i < candidates.length; i += SCREEN_BATCH) {
      const batch = candidates.slice(i, i + SCREEN_BATCH);
      try {
        const rows = await this.screen(batch);
        await this.adapter.insertProposals(rows);
        kept += rows.length;
      } catch (error) {
        logger.warn('Pair screen failed', { error: String(error), size: batch.length });
      }
    }
    return kept;
  }

  private async screen(batch: MatchCandidate[]) {
    const list = batch.map((c, i) =>
      `${i}. ${firstName(c.member.name)} wants: ${clip(c.member.intentText, 300)}\n   Contact: ${cardText(c.contact)}`).join('\n');
    const output = await answer<ScreenResult | undefined>(introModel(), {
      schema: screenSchema,
      prompt: [
        'Someone is deciding which people from their address book to introduce to members of their network.',
        'Each numbered item is a member and what they want, then one of the introducer\'s contacts as their address book has them: name, role, company, email domain.',
        'Keep an item only when the contact\'s role or company makes them plausibly useful for what the member wants: they could offer it, decide on it, or build it with them.',
        'Drop items where the card is too thin to tell, the fit is only a shared topic, or the contact would want the same scarce thing as the member.',
        'For each kept item write the two short lines and the intro.',
        '',
        list,
      ].join('\n'),
    });
    const seen = new Set<number>();
    return (output?.pairs ?? [])
      .filter((p) => p.i >= 0 && p.i < batch.length && !seen.has(p.i) && seen.add(p.i))
      .map((p) => {
        const c = batch[p.i]!;
        return {
          introducerUserId: c.introducerUserId,
          intentId: c.member.intentId,
          contactId: c.contact.id,
          networkId: c.networkId,
          memberUserId: c.member.userId,
          score: c.score,
          intentLine: clip(p.member, 80),
          contactLine: clip(p.contact, 80),
          draft: clip(p.intro, 1000),
        };
      });
  }

  private researching = false;

  /**
   * Match step, woken when an intent is written: embed contact cards still
   * missing one, score intents nobody has scored, and match public intents
   * created since the last pass. Every part is idempotent, so a repeated
   * pass is harmless.
   *
   * @param since - Where the last pass stopped matching intents. Default: an hour back.
   * @returns Where this pass stopped, whether more is due now, and whether a scoring failed and waits for a retry.
   */
  async matchStep(since?: Date): Promise<{ cursor: Date; more: boolean; failed: boolean }> {
    let cursor = since ?? new Date(Date.now() - 60 * 60_000);
    const embedded = await this.embedContacts(500);
    const scoring = await this.scoreIntents(SCORE_BATCH);
    const fresh = await this.adapter.publicIntentsSince(cursor, 100);
    for (const intent of fresh) {
      await this.matchIntent(intent.id).catch((error) => logger.warn('Matching an intent failed', { intentId: intent.id, error: String(error) }));
      cursor = intent.createdAt;
    }
    return {
      cursor,
      more: embedded.length >= 500 || (scoring.seen >= SCORE_BATCH && scoring.scored > 0) || fresh.length >= 100,
      failed: scoring.scored < scoring.seen,
    };
  }

  /**
   * Research step, woken when checking pairs are made: settle checking pairs
   * nothing can work on, then research the contacts that are due.
   *
   * @returns Whether more is due now, and whether pairs are left checking (a contact in its backoff).
   */
  async researchPass(): Promise<{ more: boolean; waiting: boolean }> {
    const retired = await this.adapter.retireStaleChecking(FAILURES.not_visible);
    if (retired) logger.info('Retired checking pairs nothing can work on', { retired });
    const researched = await this.researchStep();
    return { more: researched >= RESEARCH_PER_SWEEP, waiting: this.researchOn() && await this.adapter.hasChecking() };
  }

  private researchOn(): boolean {
    return CONTACT_RESEARCH_ENABLED && !!process.env.PARALLELS_API_KEY;
  }

  /**
   * Email step, woken when an opportunity moves: email contacts a member said
   * yes to, introduced members, members whose contact said yes, and people
   * not on Index a member said yes to.
   *
   * @returns Whether more is due now, and whether a send failed or an invitation waits out its daily cap.
   */
  async emailsStep(): Promise<{ more: boolean; waiting: boolean }> {
    const results = [await this.outreach(), await this.memberIntros(), await this.answered(), await this.ghostInvites()];
    const held = await this.adapter.ghostInviteHeld(GHOST_INVITES_SINCE);
    return { more: results.some((r) => r.full), waiting: held || results.some((r) => r.failed) };
  }

  // ─── research ──────────────────────────────────────────────────────────────

  /**
   * Research each contact with a checking pair once per email: make the
   * identity-only seat, or settle the pairs when there is no one to find.
   * At most 10 emails per pass, 3 at a time; a pass still running skips the next.
   * @returns How many emails were due, or 0 with research off.
   */
  async researchStep(): Promise<number> {
    if (!this.researchOn() || this.researching) return 0;
    this.researching = true;
    try {
      const due = await this.adapter.checkingDue(RESEARCH_PER_SWEEP);
      let next = 0;
      const worker = async () => {
        while (next < due.length) {
          const item = due[next++]!;
          await this.researchEmail(item.email, item.contact).catch((error) => logger.warn('Researching a contact failed', { error: String(error) }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(RESEARCH_CONCURRENCY, due.length) }, worker));
      return due.length;
    } finally {
      this.researching = false;
    }
  }

  /** Emails being researched or judged right now: the sweep and a picked-person run never take one twice at once. */
  private readonly checkingEmails = new Set<string>();

  private async researchEmail(email: string, contact: ContactCard): Promise<void> {
    const key = email.toLowerCase();
    if (this.checkingEmails.has(key)) return;
    this.checkingEmails.add(key);
    try {
      await this.researchEmailNow(email, contact);
    } finally {
      this.checkingEmails.delete(key);
    }
  }

  private async researchEmailNow(email: string, contact: ContactCard): Promise<void> {
    const settle = async (reason: keyof typeof FAILURES) => {
      for (const proposal of await this.adapter.proposalsForEmail(email, 'checking')) {
        await this.adapter.setProposal(proposal.id, { status: 'unmatched', failure: FAILURES[reason] });
      }
    };
    // Asked Index to stop: never researched, seated or introduced again.
    if (await this.adapter.isDoNotContact(email)) return settle('opted_out');
    const existing = await this.adapter.accountByEmail(email);
    const status = await this.adapter.researchStatus(email);
    if (status === 'found') {
      // Researched before: judge its pairs without researching again, unless the ghost has become a real account.
      if (existing?.deleted) return settle('opted_out');
      if (existing?.emailVerified) return settle('on_index');
      if (!await this.adapter.foundSeatId(email)) {
        // The ghost is gone: research this email again later.
        await this.adapter.clearResearch(email);
        return;
      }
      return this.judgeEmail(email);
    }
    // Researched before and found nothing: final, so a new pair settles at once.
    if (!existing && status === 'not_found') return settle('not_found');
    const seat = existing ? await this.adoptAccount(email, existing) : await this.researchAndSeat(email, contact);
    switch (seat.kind) {
      case 'seated':
        return this.judgeEmail(email);
      case 'unavailable':
        if (seat.attempts >= RESEARCH_ATTEMPTS) {
          await settle('research_unavailable');
          await this.adapter.resetResearchAttempts(email);
        }
        return;
      default:
        return settle(seat.kind);
    }
  }

  /**
   * Research one email and seat whoever it finds: an identity-only ghost,
   * recorded per email. Every try is counted before the paid call, so one
   * that fails or loses its seat afterwards is never researched again for
   * free; found nothing is recorded as final. An account that appeared
   * meanwhile is taken as it is.
   * The card is the introducer's own address book: a hint for research to
   * find the right person, never copied onto the seat.
   */
  private async researchAndSeat(email: string, contact: ContactCard): Promise<SeatOutcome> {
    // No API key: nothing would run, so it is not a try.
    if (!CONTACT_RESEARCH_ENABLED || !process.env.PARALLELS_API_KEY) return { kind: 'unavailable', attempts: 0 };
    const attempts = await this.adapter.recordAttempt(email);
    const unavailable = (reason: string): SeatOutcome => {
      logger.info('Contact research', { outcome: 'unavailable', reason, attempts });
      return { kind: 'unavailable', attempts };
    };
    const research = await researchPerson({ name: contact.name, email, organization: contact.organization, title: contact.title });
    if (research.kind === 'unavailable') return unavailable(research.reason);
    if (research.kind === 'not_found') {
      await this.adapter.recordResearch(email, 'not_found');
      logger.info('Contact research', { outcome: 'not_found' });
      return { kind: 'not_found' };
    }
    try {
      const socials = profileLinks(research.socials);
      // The same person under another address: their account, never a second one.
      const same = await this.adapter.accountBySocials(socials);
      if (same) return await this.adoptSamePerson(email, same);
      const created = await this.adapter.createSeat({
        email,
        name: publicName(research.name) ?? nameFromEmail(email),
        intro: research.headline.trim() || null,
        socials,
      });
      if (created) {
        await this.adapter.recordResearch(email, 'found', created.userId);
        await this.storeSeatAvatar(created.userId, { email, photo: research.photo, socials: research.socials });
        logger.info('Contact research', { outcome: 'found' });
        return { kind: 'seated', userId: created.userId };
      }
      // An account appeared while we researched: treat it as any existing one.
      const existing = await this.adapter.accountByEmail(email);
      if (!existing) {
        logger.warn('Seat not created and no account found');
        return unavailable('lost');
      }
      return await this.adoptAccount(email, existing);
    } catch (error) {
      // The try is already counted: let the attempt limit settle it like any other failure.
      logger.warn('Seating a researched contact failed', { error: String(error) });
      return unavailable('seat_failed');
    }
  }

  /**
   * An account the email already has. Claimed or deleted is final; an
   * unclaimed one (an earlier seat) is the seat as it is, intents untouched.
   */
  private async adoptAccount(email: string, account: EmailAccount): Promise<SeatOutcome> {
    if (account.deleted) return { kind: 'opted_out' };
    if (account.emailVerified) return { kind: 'on_index' };
    await this.adapter.recordResearch(email, 'found', account.id);
    if (!account.avatar) await this.storeSeatAvatar(account.id, { email, socials: await this.adapter.seatSocials(account.id) });
    logger.info('Contact research', { outcome: 'existing' });
    return { kind: 'seated', userId: account.id };
  }

  /**
   * Research found a profile an account already holds under another address.
   * A member is on Index (their contacts with this address now say so); a
   * deleted account left; an unclaimed seat is the seat for this address too.
   */
  private async adoptSamePerson(email: string, account: EmailAccount): Promise<SeatOutcome> {
    logger.info('Contact research', { outcome: 'same_person', claimed: account.emailVerified, deleted: account.deleted });
    if (account.deleted) {
      await this.adapter.recordResearch(email, 'not_found');
      return { kind: 'opted_out' };
    }
    if (account.emailVerified) {
      await this.adapter.markContactsOnIndex(email, account.id);
      return { kind: 'on_index' };
    }
    return this.adoptAccount(email, account);
  }

  /** A photo for a seat, when one can be found; a seat without one is fine. */
  private async storeSeatAvatar(seatUserId: string, person: { email: string; photo?: string; socials: string[] }): Promise<void> {
    try {
      const key = await findSeatAvatar(seatUserId, { ...person, googlePhoto: await this.adapter.googleProfilePhoto(person.email) });
      if (key) await this.adapter.setSeatAvatar(seatUserId, key);
      logger.info('Seat avatar', { found: !!key });
    } catch (error) {
      logger.warn('Finding a seat avatar failed', { error: String(error) });
    }
  }

  /**
   * Judge each checking pair of a found email both ways: worth it to both,
   * it goes to the desk with its value (the lower of the two gains); not, or
   * one side gains too little, it settles; no verdict, it stays checking for
   * the next sweep. A pair whose intent is private now is left alone.
   */
  private async judgeEmail(email: string): Promise<void> {
    let unsettled = false;
    for (const proposal of await this.adapter.proposalsForEmail(email, 'checking')) {
      const input = await this.adapter.judgeInput(proposal.id, email);
      if (!input) { unsettled = true; continue; }
      const judgment = await judgePair(input);
      logger.info('Pair judged', { proposalId: proposal.id, mutual: judgment ? judgment.mutual : null, value: judgment?.value ?? null });
      if (!judgment) { unsettled = true; continue; }
      if (!judgment.mutual) {
        await this.adapter.unmatchProposal(proposal.id, 'not mutual');
        continue;
      }
      if (judgment.value < VALUE_FLOOR) {
        await this.adapter.unmatchProposal(proposal.id, 'one side gains too little');
        continue;
      }
      await this.adapter.promoteProposal(proposal.id, {
        confidence: judgment.value / 100,
        card: { member: judgment.memberLine, contact: judgment.contactLine },
        draft: judgment.draft,
        judgment: {
          memberGets: judgment.memberGets, contactGets: judgment.contactGets,
          memberGains: judgment.memberGains, contactGains: judgment.contactGains,
        },
      });
    }
    // Pairs left checking come back after 30 minutes, not every sweep.
    if (unsettled) await this.adapter.touchResearch(email);
  }

  // ─── regenerate ────────────────────────────────────────────────────────────

  /** Whether a regenerate run is still judging for this member. */
  isRegenerating(userId: string): boolean {
    return this.regenerating.has(userId);
  }

  /**
   * New pairs from the pool, on demand: the member's closest contacts are
   * ranked again, then each is matched to the closest intents in their pool
   * network, by what research found about them, else their card. Each pair
   * is checked like any other in the background: a contact never looked up
   * is researched once (a paid call), then the judge reads the pair. Pairs
   * proposed before (on the desk, skipped or settled) are left alone, except
   * pool pairs from before the judge, which go back to be judged.
   * @returns How many new pairs went to check, or `running` when a run is already going.
   */
  async regenerate(userId: string): Promise<{ kind: 'started'; contacts: number; pairs: number } | { kind: 'running' }> {
    if (this.regenerating.has(userId)) return { kind: 'running' };
    this.regenerating.add(userId);
    try {
      // Frequency is what the last sync stored; this only applies the pool's rules to it.
      await this.adapter.rankContacts(userId, null);
      await this.embedContacts(TOP_CONTACTS, userId);
      const pool = await this.adapter.poolContacts(userId);
      const candidates: MatchCandidate[] = [];
      for (let i = 0; i < pool.length; i += EMBED_BATCH) {
        const batch = pool.slice(i, i + EMBED_BATCH);
        const vectors = await this.embedder.generate(batch.map((c) =>
          c.headline.trim() ? `${c.seatName || contactName(c)} — ${c.headline}` : cardText(c))) as number[][];
        for (const [j, contact] of batch.entries()) {
          const card: ContactCard = { id: contact.id, email: contact.email, name: contact.name, organization: contact.organization, title: contact.title };
          candidates.push(...await this.adapter.candidatesForVector(userId, card, vectors[j]!, REGENERATE_PER_CONTACT, true));
        }
      }
      const picked = candidates.filter((c) => c.score >= MATCH_FLOOR).sort((a, b) => b.score - a.score).slice(0, REGENERATE_MAX);
      const lines = new Map(pool.map((c) => [c.id, c.headline.trim() || [c.title, c.organization].filter(Boolean).join(', ')]));
      await this.adapter.insertProposals(picked.map((c) => ({
        introducerUserId: userId,
        intentId: c.member.intentId,
        contactId: c.contact.id,
        networkId: c.networkId,
        memberUserId: c.member.userId,
        score: c.score,
        intentLine: clip(c.member.intentText, 80),
        contactLine: clip(lines.get(c.contact.id) ?? '', 80),
        draft: '',
      })));
      // Pool pairs from before the judge get judged too.
      const requeued = await this.adapter.requeueUnjudged(userId);
      // One research-and-judge per email; the card is research's hint for who to look for.
      const byEmail = new Map([...requeued.map((c) => [c.email.toLowerCase(), c] as const), ...picked.map((c) => [c.contact.email.toLowerCase(), c.contact] as const)]);
      // Hold the sweep's research step off these emails while this run checks them.
      for (const email of byEmail.keys()) await this.adapter.touchResearch(email);
      logger.info('Regenerate started', { userId, contacts: pool.length, pairs: picked.length, requeued: requeued.length });
      void this.researchEmails([...byEmail.entries()])
        .catch((error) => logger.warn('Regenerate checking failed', { userId, error: String(error) }))
        .finally(() => this.regenerating.delete(userId));
      return { kind: 'started', contacts: pool.length, pairs: picked.length };
    } catch (error) {
      this.regenerating.delete(userId);
      throw error;
    }
  }

  // ─── pick a person ─────────────────────────────────────────────────────────

  /** Who you can pick on Introduce: members of your networks first, then your contacts, each person once. */
  async people(userId: string, q: string): Promise<PickablePerson[]> {
    const { contacts, members } = await this.adapter.pickablePeople(userId, q.trim(), PICK_LIMIT);
    return onePerName([
      ...members.map((m): PickablePerson => ({ kind: 'member', id: m.userId, name: m.name, avatar: m.avatar, line: clip(m.intentText, 90) || null, ...(m.intentId ? { intentId: m.intentId } : {}) })),
      ...contacts.map((c): PickablePerson => ({
        kind: 'contact', id: c.id, name: contactName(c), avatar: c.avatar,
        line: c.headline || [c.title, c.organization].filter(Boolean).join(', ') || null,
      })),
    ]);
  }

  /**
   * New pairs for one person you picked. A contact is matched to the intents
   * you can see by what research found about them, else their card; a
   * member's intents to your closest contacts. Each pair then goes through
   * research and the judge like any other, in the background, and shares
   * regenerate's one-run-at-a-time lock and its "still running" poll.
   * @returns How many pairs went to check, `running` while a run is going, or `not_found` for someone you can't pick.
   */
  async generateFor(userId: string, person: { kind: 'contact' | 'member'; id: string }): Promise<{ kind: 'started'; pairs: number } | { kind: 'running' } | { kind: 'not_found' }> {
    if (this.regenerating.has(userId)) return { kind: 'running' };
    this.regenerating.add(userId);
    try {
      let candidates: MatchCandidate[];
      let contactLine = (c: MatchCandidate) => [c.contact.title, c.contact.organization].filter(Boolean).join(', ');
      if (person.kind === 'contact') {
        const contact = await this.adapter.pickedContact(userId, person.id);
        if (!contact) {
          this.regenerating.delete(userId);
          return { kind: 'not_found' };
        }
        const text = contact.headline.trim() ? `${contact.seatName || contactName(contact)} — ${contact.headline}` : cardText(contact);
        const [vector] = await this.embedder.generate([text]) as number[][];
        const card: ContactCard = { id: contact.id, email: contact.email, name: contact.name, organization: contact.organization, title: contact.title };
        candidates = await this.adapter.candidatesForVector(userId, card, vector!, GENERATE_MAX, false);
        if (contact.headline.trim()) contactLine = () => contact.headline;
      } else {
        candidates = await this.adapter.candidatesForMember(userId, person.id, GENERATE_PER_INTENT);
      }
      const picked = candidates.filter((c) => c.score >= MATCH_FLOOR).sort((a, b) => b.score - a.score).slice(0, GENERATE_MAX);
      await this.adapter.insertProposals(picked.map((c) => ({
        introducerUserId: userId,
        intentId: c.member.intentId,
        contactId: c.contact.id,
        networkId: c.networkId,
        memberUserId: c.member.userId,
        score: c.score,
        intentLine: clip(c.member.intentText, 80),
        contactLine: clip(contactLine(c), 80),
        draft: '',
        picked: true,
      })));
      // One research-and-judge per email; the card is research's hint for who to look for.
      const byEmail = new Map(picked.map((c) => [c.contact.email.toLowerCase(), c.contact]));
      for (const email of byEmail.keys()) await this.adapter.touchResearch(email);
      logger.info('Generate started', { userId, kind: person.kind, pairs: picked.length });
      void this.researchEmails([...byEmail.entries()])
        .catch((error) => logger.warn('Generate checking failed', { userId, error: String(error) }))
        .finally(() => this.regenerating.delete(userId));
      return { kind: 'started', pairs: picked.length };
    } catch (error) {
      this.regenerating.delete(userId);
      throw error;
    }
  }

  /** Where the check for a person you picked stands, row by row: still checking first, then the ones turned down in the past day. */
  async looks(userId: string, person: { kind: 'contact' | 'member'; id: string }): Promise<LookRow[]> {
    const rows = await this.adapter.lookRows(userId, person);
    return rows.map((r): LookRow => ({
      id: r.id,
      status: r.status === 'checking' ? 'checking' : r.failure === FAILURES.not_found ? 'not_found' : 'no_fit',
      ...(person.kind === 'member'
        ? { name: r.contactName?.trim() || nameFromEmail(r.contactEmail), avatar: r.contactAvatar, line: r.contactLine ? clip(r.contactLine, 90) : null }
        : { name: r.memberName, avatar: r.memberAvatar, line: clip(r.intentText, 90) || null }),
    }));
  }

  private async researchEmails(items: [string, ContactCard][]): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const [email, card] = items[next++]!;
        await this.researchEmail(email, card).catch((error) => logger.warn('Checking an email failed', { error: String(error) }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(REGENERATE_CONCURRENCY, items.length) }, worker));
  }

  /**
   * Invite one of your contacts to Index. Index sends the email, in an Index
   * agent's voice: that you thought they should be here, the people looking
   * for someone like them that you chose to name (or none), in your words
   * where you rewrote the opening or the close. Nothing goes to the people named. The invite is
   * remembered on the pairs, so a later opportunity between the contact and
   * someone who was looking for them is yours. At most one a day per contact.
   */
  async invited(userId: string, contactId: string, namedIds: string[], words: { opening?: string; closing?: string } = {}): Promise<{ ok: boolean; dryRun?: boolean; reason?: 'recent' | 'opted_out' | 'not_sent' }> {
    // Test mode: a local API on a shared database sends and records nothing.
    if (process.env.INTRODUCER_DRY_RUN === 'true') return { ok: true, dryRun: true };
    const wanted = wantedContacts(await this.adapter.proposals(userId), toProposalView).find((w) => w.contact.id === contactId);
    if (!wanted?.contact.email) return { ok: false };
    if (invitedRecently(wanted.invitedAt)) return { ok: false, reason: 'recent' };
    if (await this.adapter.isDoNotContact(wanted.contact.email)) return { ok: false, reason: 'opted_out' };
    const named = wanted.pairs.filter((pair) => namedIds.includes(pair.id));
    const off = introductionsOffLink(wanted.contact.email);
    const seat = wanted.contact.ghostUserId ?? undefined;
    const result = await executeSendEmail({
      to: wanted.contact.email,
      ...contactInviteEmail({
        webAppUrl: WEB_APP_URL,
        introducerName: await this.adapter.userName(userId),
        contactName: wanted.contact.name,
        people: named.map((pair) => ({ name: pair.member.name, line: pair.member.line })),
        ...words,
      }, off),
      userId: seat,
      // A reply goes to the contact's own agent on Index when they have a profile there, else to the team.
      replyTo: (seat && replyAddress(seat)) || undefined,
      headers: { 'List-Unsubscribe': `<${off}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    }) as { skipped?: boolean };
    if (result.skipped) return { ok: false, reason: 'not_sent' };
    await this.adapter.recordInvite(userId, contactId, named.map((pair) => pair.id));
    logger.info('Contact invited', { contactId, named: named.length });
    return { ok: true };
  }

  // ─── the desk ──────────────────────────────────────────────────────────────

  /**
   * The desk, best first, the same pairs Home shows under "people you can
   * help": each person appears for one intent, the one their best pair is
   * for, with up to HELP_CANDIDATES contacts, for up to HELP_SIZE people.
   * Their other intents wait until that one is introduced or skipped.
   */
  async proposals(userId: string): Promise<OpportunityProposalView[]> {
    this.topUpSoon(userId);
    return deskPairs(await this.adapter.proposals(userId)).map(toProposalView);
  }

  /**
   * The same pairs turned around, for "contacts" on Introduce: your contacts
   * who are not on Index, the most wanted first, each with the people in your
   * networks who could use an introduction to them.
   */
  async wanted(userId: string, top = 0): Promise<WantedContactView[]> {
    this.topUpSoon(userId);
    const contacts = wantedContacts(await this.adapter.proposals(userId), toProposalView);
    // Home shows the first few: next visit they give way to contacts not shown yet.
    if (top > 0) this.shown(userId, contacts.slice(0, top).flatMap((contact) => contact.pairs.map((pair) => pair.id)));
    return contacts;
  }

  /**
   * These pairs were just put in front of the introducer, at the top of Home
   * or in the morning email. Next time, pairs not shown yet come first.
   * Never throws; test mode records nothing.
   */
  shown(userId: string, proposalIds: string[]): void {
    if (process.env.INTRODUCER_DRY_RUN === 'true' || !proposalIds.length) return;
    void this.adapter.markShown(userId, proposalIds).catch((error: unknown) => logger.warn('Marking pairs shown failed', { error: String(error) }));
  }

  // ─── people you can help ───────────────────────────────────────────────────

  /**
   * People you can help, for Home: one row per person, for the one intent of
   * theirs your contacts fit best, with those contacts, best pair first. Only intents a warm introduction
   * would help reach here (see `scoreIntents`). A row keeps its best few
   * contacts.
   *
   * @param topUp - False for a read nobody is looking at (the morning): it starts no paid lookups.
   */
  async help(userId: string, topUp = true): Promise<HelpRow[]> {
    if (topUp) this.topUpSoon(userId);
    return this.helpRows(userId);
  }

  /**
   * How you can help one person, for their profile: the row Home shows for
   * them, their one intent your contacts fit best, with those contacts. The
   * desk's caps on people and on how often one contact is suggested don't
   * apply, so someone the desk has no room for still shows here: you asked
   * about this person.
   */
  async helpFor(userId: string, memberUserId: string): Promise<HelpRow[]> {
    if (userId === memberUserId) return [];
    const pairs = new Set<string>();
    const shown = new Map<string, number>();
    const rows = (await this.adapter.proposals(userId, undefined, memberUserId)).filter((row) => {
      if (row.status !== 'proposed') return true;
      const intent = row.member.intentId;
      const pair = `${intent} ${row.contact.email.toLowerCase()}`;
      if (pairs.has(pair) || (shown.get(intent) ?? 0) >= HELP_CANDIDATES) return false;
      pairs.add(pair);
      shown.set(intent, (shown.get(intent) ?? 0) + 1);
      return true;
    });
    // One row, as on Home: their other intents wait until this one is introduced or skipped.
    return this.groupByIntent(rows).slice(0, 1).map(({ best: _best, shownAt: _shownAt, ...group }) => group);
  }

  private async helpRows(userId: string): Promise<HelpRow[]> {
    // One row per person: their intent with the best pair. Their other intents wait their turn.
    const people = new Set<string>();
    const rows = this.groupByIntent(deskPairs(await this.adapter.proposals(userId)))
      .filter((group) => !people.has(group.member.userId) && !!people.add(group.member.userId));
    // People you were shown on an earlier visit, or morning, give way to ones you weren't.
    return rotate(rows, (group) => group.shownAt).map(({ best: _best, shownAt: _shownAt, ...group }) => group);
  }

  /** Pairs as one row per intent, best pair first, each with its contacts. An intent whose pairs all failed has no row. */
  private groupByIntent(rows: ProposalRow[]): (HelpRow & { best: number; shownAt: string | null })[] {
    const byIntent = new Map<string, HelpRow & { best: number; shownAt: string | null }>();
    // Rows arrive best desk score first, so each intent's candidates do too.
    for (const row of rows) {
      if (row.status === 'failed') continue;
      const id = row.member.intentId;
      const group = byIntent.get(id) ?? {
        intentId: id,
        intentText: row.member.intentText,
        intentFull: row.member.intentFull,
        member: { userId: row.member.userId, name: row.member.name, avatar: row.member.avatar },
        candidates: [],
        best: 0,
        shownAt: null,
      };
      byIntent.set(id, group);
      if (row.status === 'proposed') group.best = Math.max(group.best, row.score);
      if (row.status === 'proposed' && row.shownAt && (!group.shownAt || row.shownAt > group.shownAt)) group.shownAt = row.shownAt;
      const view = toProposalView(row);
      group.candidates.push({ proposalId: view.id, status: row.status === 'opening' ? 'opening' : 'proposed', contact: view.contact, draft: view.draft });
    }
    return [...byIntent.values()].sort((a, b) => b.best - a.best);
  }

  /**
   * Who you can suggest yourself for someone you can help, by name: your
   * contacts, and with an intent given, people already on Index who share a
   * network with it. Someone found more than once is offered once.
   */
  async helpContacts(userId: string, q: string, intentId?: string): Promise<PickablePerson[]> {
    const term = q.trim();
    const [{ contacts }, members] = await Promise.all([
      this.adapter.pickablePeople(userId, term, PICK_LIMIT),
      intentId && term ? this.adapter.pickableMembersFor(userId, intentId, term, PICK_LIMIT) : [],
    ]);
    return onePerName([
      ...members.map((m): PickablePerson => ({ kind: 'member', id: m.userId, name: m.name, avatar: m.avatar, line: m.headline })),
      ...contacts.map((c): PickablePerson => ({
        kind: 'contact', id: c.id, name: contactName(c), avatar: c.avatar, email: c.email,
        line: c.headline || [c.title, c.organization].filter(Boolean).join(', ') || null,
      })),
    ]);
  }

  /**
   * "Someone else in mind", for a person already on Index: introduce them to
   * the intent's owner with your note. If the two already have an opportunity
   * nobody introduced, it becomes yours: both see "you introduced them" on
   * it. Otherwise a new one opens and both agents are woken. Either way both
   * people are emailed your note once the agents agree.
   */
  async introduceMember(userId: string, intentId: string, memberUserId: string, context: string): Promise<MemberIntroOutcome> {
    const target = await this.adapter.memberIntroTarget(userId, intentId, memberUserId);
    if (!target) return { kind: 'not_found' };
    const existing = await this.adapter.liveOpportunityBetween(target.ownerUserId, memberUserId, intentId);
    if (existing) {
      if (existing.introducerUserId === userId) return { kind: 'joined', opportunityId: existing.id };
      if (existing.introducerUserId) return { kind: 'taken' };
      if (existing.status === 'accepted') return { kind: 'connected' };
      if (!await this.adapter.joinAsIntroducer(existing.id, userId, context)) return { kind: 'taken' };
      logger.info('Introducer joined an existing opportunity', { userId, opportunityId: existing.id });
      return { kind: 'joined', opportunityId: existing.id };
    }
    const pairKey = identityPairKeyOf(target.networkId, intentId, memberUserId);
    await negotiationDatabaseAdapter.openCounterparties([{
      pairKey,
      networkId: target.networkId,
      intentA: intentId,
      intentB: null,
      userA: target.ownerUserId,
      userB: memberUserId,
      score: 100,
      reasoning: MEMBER_INTRODUCER_REASONING,
      evidence: [],
      detection: { source: 'introducer', createdBy: userId },
      introducer: { userId, context },
    }], decideNegotiationOpening);
    const opened = await negotiationDatabaseAdapter.findByPairKey(pairKey);
    if (!opened) return { kind: 'not_opened' };
    // The pair's record outlives its talks: one from an earlier introduction that is over is not a new one.
    const record = await this.adapter.reportTarget(opened.opportunityId);
    if (!record || record.status === 'rejected' || record.status === 'expired') return { kind: 'ended' };
    await this.adapter.flagMemberIntro(opened.opportunityId, userId);
    logger.info('Member introduced', { userId, opportunityId: opened.opportunityId });
    return { kind: 'opened', opportunityId: opened.opportunityId };
  }

  /**
   * "Someone else in mind": pair one of your own contacts with an intent you
   * can help with. It goes straight on your desk with an empty intro for you
   * to write: you chose them, so nothing is looked up and no judge reads it.
   * @returns False when the intent is not one you can introduce for, or the contact is not yours to suggest.
   */
  async suggest(userId: string, intentId: string, contactId: string): Promise<boolean> {
    const [intent, contact] = await Promise.all([
      this.adapter.intentForIntroducer(userId, intentId),
      this.adapter.pickedContact(userId, contactId),
    ]);
    if (!intent || !contact) return false;
    await this.adapter.suggestPair({
      introducerUserId: userId, intentId, contactId, networkId: intent.networkId, memberUserId: intent.memberUserId,
      intentLine: clip(intent.text, 80),
      contactLine: clip(contact.headline.trim() || [contact.title, contact.organization].filter(Boolean).join(', '), 80),
    });
    logger.info('Suggested a contact', { userId, intentId });
    return true;
  }

  /**
   * A draft intro for one of your waiting pairs, written when you ask for
   * it: why these two should talk, from the member's ask and what is known
   * about your contact. Kept on the pair when it had none.
   * @returns The draft, or null when there is no such pair or nothing could be written.
   */
  async draft(userId: string, id: string): Promise<string | null> {
    const input = await this.adapter.draftInput(userId, id);
    if (!input) return null;
    const draft = await draftIntro(input);
    if (draft && process.env.INTRODUCER_DRY_RUN !== 'true') await this.adapter.saveDraft(id, draft);
    return draft;
  }

  private readonly toppedUpAt = new Map<string, number>();

  /** Top the introducer's desk up in the background, at most once every few hours. */
  private topUpSoon(userId: string): void {
    const last = this.toppedUpAt.get(userId) ?? 0;
    if (Date.now() - last < TOP_UP_EVERY_MS) return;
    this.toppedUpAt.set(userId, Date.now());
    void this.topUp(userId).catch((error) => logger.warn('Top-up failed', { userId, error: String(error) }));
  }

  /**
   * Fill out the people on an introducer's desk: anyone showing with fewer
   * than three contacts gets the next closest contacts tried for that
   * intent, from further down the introducer's contacts than the pool
   * reaches. Each new pair is checked like any other (looked up once, then
   * judged), so a person only gains contacts who pass. Contacts already
   * looked up are tried first; new lookups are capped per run.
   * @returns How many new pairs went to check.
   */
  async topUp(userId: string): Promise<number> {
    const rows = await this.helpRows(userId);
    const cards = new Map<string, ContactCard>();
    let lookups = 0;
    let made = 0;
    for (const row of rows) {
      const missing = HELP_TARGET - await this.adapter.livePairs(userId, row.intentId);
      if (missing <= 0) continue;
      const intent = await this.adapter.intentForIntroducer(userId, row.intentId);
      if (!intent) continue;
      const tries = (await this.adapter.topUpContacts(userId, row.intentId, TOP_UP_RANK, TOP_UP_TRIES))
        .filter((c) => c.score >= MATCH_FLOOR)
        .filter((c) => c.researched || lookups++ < TOP_UP_LOOKUPS);
      if (!tries.length) continue;
      await this.adapter.insertProposals(tries.map((c) => ({
        introducerUserId: userId, intentId: row.intentId, contactId: c.contact.id,
        networkId: intent.networkId, memberUserId: intent.memberUserId, score: c.score,
        intentLine: clip(intent.text, 80),
        contactLine: clip([c.contact.title, c.contact.organization].filter(Boolean).join(', '), 80),
        draft: '', toppedUp: true,
      })));
      for (const c of tries) cards.set(c.contact.email.toLowerCase(), c.contact);
      made += tries.length;
    }
    if (!made) return 0;
    for (const email of cards.keys()) await this.adapter.touchResearch(email);
    logger.info('Top-up started', { userId, pairs: made, lookups: Math.min(lookups, TOP_UP_LOOKUPS) });
    void this.researchEmails([...cards.entries()]).catch((error) => logger.warn('Top-up checking failed', { userId, error: String(error) }));
    return made;
  }

  /** "Skip" on someone you can help: every pair for them leaves, whichever intent it was for. */
  async dismissHelp(userId: string, intentId: string): Promise<void> {
    await this.adapter.dismissHelp(userId, intentId);
  }

  async skip(userId: string, id: string): Promise<boolean> {
    return this.adapter.claimProposal(id, userId, ['proposed', 'failed'], 'skipped');
  }

  // ─── contacts list ─────────────────────────────────────────────────────────

  async contacts(userId: string, options: { q?: string; filter: ContactFilter; offset: number }): Promise<{ contacts: ContactView[]; total: number }> {
    const { rows, total } = await this.adapter.listContacts(userId, { ...options, limit: 50 });
    return { total, contacts: rows.map(toContactView) };
  }

  /** Never propose this contact, or allow it again. */
  async setExcluded(userId: string, contactId: string, excluded: boolean): Promise<boolean> {
    return this.adapter.setExcluded(userId, contactId, excluded);
  }

  /** Members this introducer said never to suggest. */
  async excludedMembers(userId: string): Promise<{ userId: string; name: string; avatar: string | null }[]> {
    return this.adapter.excludedMembers(userId);
  }

  /** Never propose pairs with this member, or allow them again. */
  async setMemberExcluded(userId: string, memberUserId: string, excluded: boolean): Promise<boolean> {
    return this.adapter.setMemberExcluded(userId, memberUserId, excluded);
  }

  /** Remove one contact from the owner's list for good; a later sync won't bring it back. */
  async removeContact(userId: string, contactId: string): Promise<boolean> {
    return this.adapter.removeContact(userId, contactId);
  }

  /**
   * Delete every imported contact and the proposals made from them. Nothing
   * syncs again until the member reads their contacts again; introductions
   * already opened are kept.
   */
  async deleteContacts(userId: string): Promise<number> {
    const deleted = await this.adapter.deleteContacts(userId);
    logger.info('Contacts deleted by owner', { userId, deleted });
    return deleted;
  }

  /**
   * Wake a pair. Returns at once; the contact is looked up and seated, and
   * both agents woken, in the background. The desk polls the proposal.
   */
  async wake(userId: string, id: string, context: string): Promise<WakeOutcome> {
    const [row] = await this.adapter.proposals(userId, id);
    if (!row) return { kind: 'not_found' };
    if (!await this.adapter.canIntroduce(userId, row.member.intentId, row.networkId)) {
      await this.adapter.setProposal(id, { status: 'failed', failure: FAILURES.not_visible });
      return { kind: 'gone' };
    }
    if (!await this.adapter.claimProposal(id, userId, ['proposed', 'failed'], 'opening')) return { kind: 'busy' };
    void this.seatAndOpen(userId, row, context).catch(async (error) => {
      logger.error('Opening a proposal failed', { proposalId: id, error: String(error) });
      await this.adapter.setProposal(id, { status: 'failed', failure: FAILURES.not_opened });
    });
    return { kind: 'ok' };
  }

  /**
   * Open the pair as an intent-to-identity opportunity: the member's intent
   * on one side, the contact's ghost as a person on the other, reached only
   * through the introducer. The ghost is the one research recorded for the
   * email. A pair proposed before research existed may have none: an earlier
   * unclaimed seat is taken as it is (its intents stay, unused), and an email
   * never researched is researched now. Other pairs are left alone.
   */
  private async seatAndOpen(introducerUserId: string, row: ProposalRow, context: string): Promise<void> {
    const fail = (reason: keyof typeof FAILURES) => this.adapter.setProposal(row.id, { status: 'failed', failure: FAILURES[reason] });
    const email = row.contact.email;
    if (await this.adapter.isDoNotContact(email)) return fail('opted_out');
    const existing = await this.adapter.accountByEmail(email);
    if (existing?.emailVerified && !existing.deleted) return fail('on_index');
    if (existing?.deleted) return fail('opted_out');

    let seatUserId = await this.adapter.foundSeatId(email);
    if (!seatUserId) {
      if (!existing && await this.adapter.researchStatus(email) === 'not_found') return fail('not_opened');
      const seat = existing ? await this.adoptAccount(email, existing) : await this.researchAndSeat(email, row.contact);
      // A third failed try would keep this email out of the research step: start the count over, as the step does.
      if (seat.kind === 'unavailable' && seat.attempts >= RESEARCH_ATTEMPTS) await this.adapter.resetResearchAttempts(email);
      if (seat.kind === 'on_index' || seat.kind === 'opted_out') return fail(seat.kind);
      if (seat.kind !== 'seated') return fail('not_opened');
      seatUserId = seat.userId;
    }

    // One negotiation per introducer: the ghost is reachable only through the introducer who holds its email.
    const pairKey = identityPairKeyOf(`via:${introducerUserId}`, row.member.intentId, seatUserId);
    await negotiationDatabaseAdapter.openCounterparties([{
      pairKey,
      networkId: row.networkId,
      intentA: row.member.intentId,
      intentB: null,
      userA: row.member.userId,
      userB: seatUserId,
      score: 100,
      reasoning: INTRODUCER_REASONING,
      evidence: [],
      detection: { source: 'introducer', createdBy: introducerUserId },
      introducer: { userId: introducerUserId, context },
      via: introducerUserId,
    }], decideNegotiationOpening);
    const opened = await negotiationDatabaseAdapter.findByPairKey(pairKey);
    if (!opened) return fail('not_opened');
    await this.adapter.markOpened(row.id, seatUserId, context, opened.opportunityId);
    logger.info('Proposal opened', { proposalId: row.id, opportunityId: opened.opportunityId });
  }

  // ─── after the agents ──────────────────────────────────────────────────────

  /** The introduction still waiting on this user as the introduced contact, if any. */
  async waitingIntroduction(userId: string): Promise<WaitingIntroduction | null> {
    return this.adapter.waitingIntroduction(userId);
  }

  /** The agents agreed: tell the contact, as the introducer, once. The member's yes is not waited for. */
  private async outreach(): Promise<EmailPass> {
    let failed = false;
    let sent = 0;
    const due = await this.adapter.outreachDue(20);
    for (const row of due) {
      try {
        const off = introductionsOffLink(row.email);
        const result = await executeSendEmail({
          to: row.email, ...introEmail(row, off), userId: row.seatUserId,
          // A reply goes to the contact's own agent on Index, which takes it from there.
          replyTo: replyAddress(row.seatUserId) ?? undefined,
          headers: { 'List-Unsubscribe': `<${off}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
        }) as { skipped?: boolean };
        if (result.skipped) continue;
        await this.adapter.markOpportunity(row.opportunityId, 'introOutreachAt');
        sent += 1;
        logger.info('Introduced contact emailed', { opportunityId: row.opportunityId });
      } catch (error) {
        failed = true;
        logger.error('Introduction email failed', { opportunityId: row.opportunityId, error: String(error) });
      }
    }
    // A full batch only asks for more when it moved: rows skipped or failed stay due and must not spin.
    return { full: due.length >= 20 && sent > 0, failed };
  }

  /**
   * Two members introduced from "someone else…": once the agents agree, each
   * is emailed the introducer's note, once. Someone who turned these emails
   * off is counted as told.
   */
  private async memberIntros(): Promise<EmailPass> {
    let failed = false;
    let sent = 0;
    // Contacts who joined on their introducer's invite: their new opportunities become introductions first.
    await this.adapter.creditInvites().catch((error: unknown) => logger.warn('crediting invites failed', { error: String(error) }));
    const due = await this.adapter.memberIntrosDue(20);
    for (const row of due) {
      try {
        if (row.wantsEmail) {
          const result = await executeSendEmail({
            to: row.email, ...memberIntroEmail(row), userId: row.userId,
            // A reply goes to their own agent on Index, which takes it from there.
            replyTo: replyAddress(row.userId) ?? undefined,
          }) as { skipped?: boolean };
          if (result.skipped) continue;
        }
        await this.adapter.markMemberIntroEmailed(row.opportunityId, row.userId);
        sent += 1;
        logger.info('Introduced member emailed', { opportunityId: row.opportunityId, sent: row.wantsEmail });
      } catch (error) {
        failed = true;
        logger.error('Member introduction email failed', { opportunityId: row.opportunityId, error: String(error) });
      }
    }
    // A full batch only asks for more when it moved: rows skipped or failed stay due and must not spin.
    return { full: due.length >= 20 && sent > 0, failed };
  }

  /**
   * A member said yes to someone not on Index yet, with no introducer: Index
   * emails them the invitation, once per match and at most once a day per
   * person. Signing in with that address makes the profile theirs.
   */
  private async ghostInvites(): Promise<EmailPass> {
    let failed = false;
    let sent = 0;
    const due = await this.adapter.ghostInviteDue(20, GHOST_INVITES_SINCE);
    for (const row of due) {
      try {
        const off = introductionsOffLink(row.email);
        const result = await executeSendEmail({
          to: row.email, ...ghostInviteEmail(row, off), userId: row.ghostUserId,
          // A reply goes to their own agent on Index, which takes it from there.
          replyTo: replyAddress(row.ghostUserId) ?? undefined,
          headers: { 'List-Unsubscribe': `<${off}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
        }) as { skipped?: boolean };
        if (result.skipped) continue;
        await this.adapter.markOpportunity(row.opportunityId, 'ghostInvitedAt');
        sent += 1;
        logger.info('Invited someone not on Index', { opportunityId: row.opportunityId });
      } catch (error) {
        failed = true;
        logger.error('Invitation email failed', { opportunityId: row.opportunityId, error: String(error) });
      }
    }
    // A full batch only asks for more when it moved: rows skipped or failed stay due and must not spin.
    return { full: due.length >= 20 && sent > 0, failed };
  }

  /** The contact said yes: tell the member, once. */
  private async answered(): Promise<EmailPass> {
    let failed = false;
    let sent = 0;
    const due = await this.adapter.answeredDue(20);
    for (const row of due) {
      try {
        // Turned off in settings: counted as told, so it isn't picked up again.
        if (!row.wantsEmail) { await this.adapter.markOpportunity(row.opportunityId, 'introAnsweredAt'); sent += 1; continue; }
        const result = await executeSendEmail({
          to: row.memberEmail, ...answeredEmail(row), userId: row.memberId,
          // A reply goes to the member's own agent on Index, which takes it from there.
          replyTo: replyAddress(row.memberId) ?? undefined,
        }) as { skipped?: boolean };
        if (result.skipped) continue;
        await this.adapter.markOpportunity(row.opportunityId, 'introAnsweredAt');
        sent += 1;
        logger.info('Member told the contact said yes', { opportunityId: row.opportunityId });
      } catch (error) {
        failed = true;
        logger.error('Contact-said-yes email failed', { opportunityId: row.opportunityId, error: String(error) });
      }
    }
    // A full batch only asks for more when it moved: rows skipped or failed stay due and must not spin.
    return { full: due.length >= 20 && sent > 0, failed };
  }

  /**
   * Stop all introductions to an address, from its email's link. A ghost is
   * removed; someone who has since joined Index is told to use settings.
   */
  async stopContact(email: string, source: 'link' | 'one_click' | 'staff'): Promise<'stopped' | 'member'> {
    const outcome = await this.adapter.stopContact(email, source);
    logger.info('Introductions stopped for an address', { source, outcome });
    return outcome;
  }

  // ─── progress ──────────────────────────────────────────────────────────────

  /**
   * @param options.hideCleared - Leave out ended introductions the member cleared from their list on Introduce.
   */
  async introductions(userId: string, opportunityId?: string, options: { hideCleared?: boolean } = {}): Promise<IntroductionProgress[]> {
    const rows = await this.adapter.introductions(userId, opportunityId, undefined, options.hideCleared);
    const [settings, reports] = await Promise.all([
      this.adapter.reportSettings([...new Set(rows.flatMap((row) => [row.a.userId, row.b.userId]))]),
      this.adapter.reports(rows.map((row) => row.opportunityId)),
    ]);
    return rows.map((row) => {
      const phase = phaseOf(row.status);
      // Talks in progress are no news: the introducer opened them. Where they
      // ended up is shared only if neither side turned that off.
      const hidden = phase !== 'talking' && (settings.get(row.a.userId) === 'none' || settings.get(row.b.userId) === 'none');
      return {
        opportunityId: row.opportunityId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        context: row.context,
        a: row.a,
        b: row.b,
        phase: hidden ? 'private' : phase,
        reports: hidden ? [] : (reports.get(row.opportunityId) ?? []).map((r) => ({ note: r.note, at: r.at.toISOString() })),
      };
    });
  }

  /** "Clear" on Introduce: the member's ended introductions leave their list. Returns how many. */
  async clearEndedIntroductions(userId: string): Promise<number> {
    return this.adapter.clearEndedIntroductions(userId);
  }

  // ─── reporting back ────────────────────────────────────────────────────────

  /**
   * Why this seat may not report on this opportunity now, or null when it may.
   * The hosted agent asks before writing a note, so a seat that cannot send
   * one costs no model run.
   *
   * @param opportunityId - The opportunity.
   * @param userId - The seat's owner.
   * @returns The refusal, or null.
   */
  async reportRefusal(opportunityId: string, userId: string): Promise<{ error: string; status: number } | null> {
    const checked = await this.checkReport(opportunityId, userId, null);
    return 'error' in checked ? checked : null;
  }

  /**
   * Every check a report passes, in the order a caller is told about them.
   *
   * @param note - The cleaned note, or null to check the seat alone.
   * @returns The refusal, or the introducer to tell.
   */
  private async checkReport(opportunityId: string, userId: string, note: string | null): Promise<{ error: string; status: number } | { introducerUserId: string }> {
    const target = await this.adapter.reportTarget(opportunityId);
    if (!target || !target.actorIds.includes(userId)) return { error: 'Opportunity not found', status: 404 };
    if (!target.introducerUserId) return { error: 'Nobody introduced this pair, so there is nobody to report to', status: 409 };
    if (target.status === 'negotiating') return { error: 'Report once the negotiation has settled', status: 409 };
    if (note !== null) {
      if (!note) return { error: 'data.note is required: one short line for the person who introduced you', status: 400 };
      if (note.length > REPORT_NOTE_MAX) return { error: `data.note must be at most ${REPORT_NOTE_MAX} characters`, status: 400 };
    }

    const setting = (await this.adapter.reportSettings([userId])).get(userId);
    if (setting !== 'note') {
      return {
        error: setting === 'none'
          ? 'Your settings keep introducers out of how it went. Change "people who introduce you" under Settings → notifications.'
          : 'Your settings share the status with introducers, not notes. Choose "that, and a short note" under Settings → notifications.',
        status: 403,
      };
    }
    if (await this.adapter.hasReported(opportunityId, userId)) {
      return { error: 'You already reported on this introduction', status: 409 };
    }
    return { introducerUserId: target.introducerUserId };
  }

  /**
   * File a seat's note to the introducer: an opportunity event of type
   * `report`. Once per seat, after its negotiation settled, and only when the
   * seat owner's `introducerReports` setting is `note`. The introducer never
   * learns which side sent it.
   *
   * @param opportunityId - The opportunity.
   * @param userId - The seat's owner.
   * @param data - The event's data: `{ note }`.
   */
  async fileReport(opportunityId: string, userId: string, data: Record<string, unknown> | null): Promise<ReportResult> {
    const note = typeof data?.note === 'string' ? data.note.replace(/\s+/g, ' ').trim() : '';
    const target = await this.checkReport(opportunityId, userId, note);
    if ('error' in target) return target;

    let id: string;
    try {
      id = await appendClientOpportunityEvent(opportunityId, userId, { type: 'report', data: { note } });
    } catch (error) {
      // The one-report index caught a concurrent second report.
      if (String(error).includes('opportunity_events_one_report')) return { error: 'You already reported on this introduction', status: 409 };
      throw error;
    }
    void this.publishIntroduction(target.introducerUserId, opportunityId, 'introduction.report').catch((error) => {
      logger.error('Failed to publish introduction report', { opportunityId, error: String(error) });
    });
    return { id };
  }

  /**
   * Tell the introducer an introduction moved. Called on every status write
   * of every opportunity; anything not introduced is skipped.
   *
   * @param opportunityId - The opportunity whose status was written.
   */
  async publishTransition(opportunityId: string): Promise<void> {
    try {
      const target = await this.adapter.reportTarget(opportunityId);
      if (!target?.introducerUserId) return;
      await this.publishIntroduction(target.introducerUserId, opportunityId, 'introduction.status');
    } catch (error) {
      logger.error('Failed to publish introduction status', { opportunityId, error: String(error) });
    }
  }

  private async publishIntroduction(introducerId: string, opportunityId: string, type: 'introduction.status' | 'introduction.report'): Promise<void> {
    const [progress] = await this.introductions(introducerId, opportunityId);
    if (!progress) return;
    // Talks starting again are no news to the person who opened them.
    if (type === 'introduction.status' && progress.phase === 'talking') return;
    const note = progress.reports.at(-1)?.note;
    if (type === 'introduction.report' && !note) return;
    const pair = `${firstName(progress.a.name)} ⇄ ${firstName(progress.b.name)}`;
    const event: UserEvent = {
      type,
      id: opportunityId,
      title: type === 'introduction.report' ? `${pair} · a note back` : `${pair} · ${PHASE_LABEL[progress.phase]}`,
      body: type === 'introduction.report' ? note! : phaseLine(progress),
      link: INTRODUCE_URL,
      data: {
        opportunityId,
        phase: progress.phase,
        ...(type === 'introduction.report' ? { note } : {}),
      },
    };
    await publishUserEvent(introducerId, event);
  }
}

/**
 * Which ranked pairs the desk shows, for Home and Introduce alike. Going down
 * the proposed pairs, best first: a person is shown for the intent of their
 * best pair only, with up to HELP_CANDIDATES contacts, and only the first
 * HELP_SIZE people are shown, and one contact is suggested for at most
 * HELP_PER_CONTACT of them. Pairs already introduced or failed always stay.
 */
function deskPairs(rows: ProposalRow[]): ProposalRow[] {
  const intentOf = new Map<string, string>();
  const shown = new Map<string, number>();
  const pairs = new Set<string>();
  const perContact = new Map<string, number>();
  return rows.filter((row) => {
    if (row.status !== 'proposed') return true;
    const member = row.member.userId;
    const intent = row.member.intentId;
    const contact = row.contact.email.toLowerCase();
    // Checked before the person takes a desk slot, so a person whose only pairs are held back doesn't use one.
    if ((perContact.get(contact) ?? 0) >= HELP_PER_CONTACT) return false;
    if (!intentOf.has(member)) {
      if (intentOf.size >= HELP_SIZE) return false;
      intentOf.set(member, intent);
    }
    const pair = `${intent} ${row.contact.email.toLowerCase()}`;
    if (intentOf.get(member) !== intent || pairs.has(pair) || (shown.get(intent) ?? 0) >= HELP_CANDIDATES) return false;
    pairs.add(pair);
    shown.set(intent, (shown.get(intent) ?? 0) + 1);
    perContact.set(contact, (perContact.get(contact) ?? 0) + 1);
    return true;
  });
}

function toProposalView(row: ProposalRow): OpportunityProposalView {
  const detail = [row.contact.title, row.contact.organization].filter(Boolean).join(', ');
  return {
    id: row.id,
    status: row.status,
    failure: row.failure,
    detection: row.detection,
    actors: row.actors,
    interpretation: row.interpretation,
    context: row.context,
    confidence: row.confidence,
    score: row.score,
    why: row.why,
    opportunityId: row.opportunityId,
    networkTitle: row.networkTitle,
    member: { userId: row.member.userId, name: row.member.name, avatar: row.member.avatar, line: row.card.member, intentId: row.member.intentId, intentText: row.member.intentText, intentFull: row.member.intentFull },
    contact: { id: row.contact.id, name: contactName(row.contact), line: row.card.contact, detail: detail || null, avatar: row.contact.avatar, ghostUserId: row.contact.ghostUserId },
    draft: row.draft,
  };
}

function toContactView(row: ContactListRow): ContactView {
  const detail = [row.title, row.organization].filter(Boolean).join(', ');
  return {
    id: row.id,
    name: contactName(row),
    email: row.email,
    detail: detail || null,
    source: row.source === 'google_contacts' ? 'saved' : 'emailed',
    onIndex: row.onIndex,
    excluded: row.excluded,
    proposals: row.proposals,
    web: row.web,
    avatar: row.avatar,
    frequency: row.frequency,
    rank: row.rank,
  };
}

/** Research's name for someone, unless it reads like a label rather than a name ("Raj (Stripe guy)"). */
function publicName(name: string | undefined): string | null {
  const clean = name?.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 80 || /[()[\]@\d]/.test(clean)) return null;
  return clean;
}

/**
 * A seat's name when research found none: the email's local part, tidied
 * (`raj.patel@` → "Raj Patel"). Never the introducer's address-book label.
 */
function nameFromEmail(email: string): string {
  const local = email.split('@')[0]!.split('+')[0]!;
  const words = local.split(/[._\-\s]+/).filter((w) => /[a-z]/i.test(w));
  const name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  return name || local || email;
}

/** Public profile links research opened; personal sites included. */
function profileLinks(urls: string[]): { label: string; value: string }[] {
  const seen = new Set<string>();
  const rows: { label: string; value: string }[] = [];
  for (const raw of urls) {
    const value = raw.trim();
    if (!/^https?:\/\//i.test(value)) continue;
    const label = detectSocialLabel(value);
    const key = label === 'custom' ? value : label;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ label, value });
  }
  return rows;
}

/**
 * The first email the contact gets, once the agents agreed: who thinks they
 * should meet whom, the introducer's note signed with their name, and that
 * replying is all it takes. The reply goes to the contact's agent on Index.
 */
function introEmail(row: { introducerName: string; memberId: string; memberName: string; memberIntent: string; context: string; seatName: string | null; memberSaidYes: boolean }, offLink: string) {
  const oneLine = (s: string) => s.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 120);
  const intro = oneLine(row.introducerName);
  const member = oneLine(row.memberName);
  // The seat's own name, from research or their email; never the introducer's label for them.
  const hello = row.seatName?.trim() ? `Hi ${firstName(row.seatName)},` : 'Hi,';
  // Sign-in that lands on the member, not the marketing page; the page names them.
  const link = `${WEB_APP_URL}/login?next=${encodeURIComponent(`/u/${row.memberId}`)}`;
  const url = escapeHtml(link);
  // "is interested" only when the member said yes by send time.
  const meet = `${intro} thinks you should meet ${member}${row.memberSaidYes ? `, and ${firstName(member)} is interested` : ''}.`;
  const agent = "I'm an agent on Index coordinating the introduction. If you're interested too, just reply and I'll take it from there.";
  const cta = 'Sign in with this email to see it and reply';
  const off = 'Unsubscribe from these updates';
  const noteHtml = row.context ? `<p style="margin: 16px 0 4px;">\u201c${escapeHtml(row.context)}\u201d</p>
  <p style="margin: 0 0 16px;">\u2014 ${escapeHtml(intro)}</p>` : '';
  return {
    subject: `${intro} introduced you to ${member}`,
    html: `<div style="font-family: Arial, sans-serif;">
  <p>${escapeHtml(hello)}</p>
  <p>${escapeHtml(meet)}</p>
  ${noteHtml}
  <p>${escapeHtml(agent)}</p>
  <p><a href="${url}">${cta}</a></p>
  <p style="color: #666; font-size: 12px; margin-top: 24px;"><a href="${escapeHtml(offLink)}" style="color: #666;">${off}</a></p>
</div>`,
    text: `${hello}

${meet}
${row.context ? `\n\u201c${row.context}\u201d\n\n\u2014 ${intro}\n` : ''}
${agent}

${cta}: ${link}

${off}: ${offLink}`,
  };
}

/**
 * To each of two members someone introduced, once their agents agreed: who
 * thinks they should meet whom, the introducer's note signed with their name,
 * and that replying is all it takes. The reply goes to their own agent.
 */
export function memberIntroEmail(row: Pick<MemberIntroRow, 'name' | 'otherId' | 'otherName' | 'introducerName' | 'context' | 'otherSaidYes'>) {
  const oneLine = (s: string) => s.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 120);
  const intro = oneLine(row.introducerName);
  const other = oneLine(row.otherName);
  const first = firstName(other);
  const hello = row.name.trim() ? `Hi ${firstName(row.name)},` : 'Hi,';
  const link = `${WEB_APP_URL}/u/${encodeURIComponent(row.otherId)}`;
  const url = escapeHtml(link);
  // "is interested" only when the other person said yes by send time.
  const meet = `${intro} thinks you should meet ${other}${row.otherSaidYes ? `, and ${first} is interested` : ''}.`;
  const agent = "I'm an agent on Index coordinating the introduction. If you're interested too, just reply and I'll take it from there.";
  const cta = `See ${first} and decide`;
  const settings = `${WEB_APP_URL}/settings/notifications`;
  const off = 'Unsubscribe from these updates';
  const noteHtml = row.context ? `<p style="margin: 16px 0 4px;">\u201c${escapeHtml(row.context)}\u201d</p>
  <p style="margin: 0 0 16px;">\u2014 ${escapeHtml(intro)}</p>` : '';
  return {
    subject: `${intro} introduced you to ${other}`,
    html: `<div style="font-family: Arial, sans-serif;">
  <p>${escapeHtml(hello)}</p>
  <p>${escapeHtml(meet)}</p>
  ${noteHtml}
  <p>${escapeHtml(agent)}</p>
  <p><a href="${url}">${escapeHtml(cta)}</a></p>
  <p style="color: #666; font-size: 12px; margin-top: 24px;"><a href="${escapeHtml(settings)}" style="color: #666;">${off}</a></p>
</div>`,
    text: `${hello}

${meet}
${row.context ? `\n\u201c${row.context}\u201d\n\n\u2014 ${intro}\n` : ''}
${agent}

${cta}: ${link}

${off}: ${settings}`,
  };
}

/**
 * Yeses before this are never emailed: invitations started with this change,
 * and older matches should not all land at once on the first run.
 */
/** One email pass: a full batch (more may be due), and whether a send failed. */
interface EmailPass { full: boolean; failed: boolean }

const GHOST_INVITES_SINCE = new Date('2026-12-21T02:30:00Z');

/**
 * The invitation to someone not on Index yet, once a member said yes to them.
 * It names who wants to meet them and where, and nothing from anyone's
 * profile or intents: the why stays inside Index, behind signing in.
 */
function ghostInviteEmail(row: { memberId: string; memberName: string; ghostName: string | null; networkTitle: string | null }, offLink: string) {
  const oneLine = (s: string) => s.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 120);
  const member = oneLine(row.memberName) || 'Someone';
  const network = row.networkTitle ? oneLine(row.networkTitle) : null;
  const hello = row.ghostName?.trim() ? `Hi ${firstName(row.ghostName)},` : 'Hi,';
  const link = `${WEB_APP_URL}/login?next=${encodeURIComponent(`/u/${row.memberId}`)}`;
  const url = escapeHtml(link);
  const meet = network
    ? `${member} wants to meet you. You're both in ${network} on Index, and your agents agreed you should talk.`
    : `${member} wants to meet you. You're both on Index, and your agents agreed you should talk.`;
  const cta = 'Sign in with this email to see why and reply';
  const why = network
    ? `Index made a profile for you from public sources so people in ${network} can find you. Signing in makes it yours, and you can change or delete it.`
    : 'Index made a profile for you from public sources. Signing in makes it yours, and you can change or delete it.';
  const off = 'Not interested? Stop these emails';
  return {
    subject: `${member} wants to meet you`,
    html: `<div style="font-family: Arial, sans-serif;">
  <p>${escapeHtml(hello)}</p>
  <p>${escapeHtml(meet)}</p>
  <p><a href="${url}">${cta}</a></p>
  <p style="color: #666; font-size: 12px; margin-top: 24px;">${escapeHtml(why)}</p>
  <p style="color: #666; font-size: 12px;"><a href="${escapeHtml(offLink)}" style="color: #666;">${off}</a></p>
</div>`,
    text: `${hello}

${meet}

${cta}: ${link}

${why}

${off}: ${offLink}`,
  };
}

/**
 * To the member, once the contact said yes, in the intro email's voice: who
 * introduced them to whom, that the contact is interested, and the one thing
 * to do. Not yet decided, a reply is the yes; already decided, the chat is open.
 */
function answeredEmail(row: AnsweredRow) {
  const oneLine = (s: string) => s.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 120);
  const contact = oneLine(row.contactName);
  const first = firstName(contact);
  const intro = oneLine(row.introducerName);
  const link = `${WEB_APP_URL}/u/${encodeURIComponent(row.contactId)}`;
  const url = escapeHtml(link);
  const hello = row.memberName.trim() ? `Hi ${firstName(row.memberName)},` : 'Hi,';
  const meet = `${intro} introduced you to ${contact}, and ${first} is interested.`;
  const agent = row.memberSaidYes
    ? `I'm an agent on Index coordinating the introduction. You both said yes, so your chat with ${first} is open.`
    : "I'm an agent on Index coordinating the introduction. If you're interested too, just reply and I'll take it from there.";
  const cta = row.memberSaidYes ? `Say hi to ${first}` : `See ${first} and decide`;
  const settings = `${WEB_APP_URL}/settings/notifications`;
  const off = 'Unsubscribe from these updates';
  return {
    subject: `${contact} is interested in meeting you`,
    html: `<div style="font-family: Arial, sans-serif;">
  <p>${escapeHtml(hello)}</p>
  <p>${escapeHtml(meet)}</p>
  <p>${escapeHtml(agent)}</p>
  <p><a href="${url}">${escapeHtml(cta)}</a></p>
  <p style="color: #666; font-size: 12px; margin-top: 24px;"><a href="${escapeHtml(settings)}" style="color: #666;">${off}</a></p>
</div>`,
    text: `${hello}

${meet}

${agent}

${cta}: ${link}

${off}: ${settings}`,
  };
}

export const introducerService = new IntroducerService();
