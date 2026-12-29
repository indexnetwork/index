import type { useAuthenticatedAPI } from '../lib/api';

export interface IntroducerStatus {
  google: { linked: boolean; contactsScope: boolean; gmailScope: boolean; calendarScope: boolean };
  contacts: { total: number; onIndex: number; lastImportAt: string | null };
  /**
   * What pairs are drawn from: your contacts in play, and the network when pairs
   * come from one network only. `ranked` when they're ranked by how often you
   * email or meet them, so they really are your closest.
   */
  pool?: { contacts: number; network: string | null; ranked: boolean };
  /** Test mode: sending an intro is accepted and nothing happens. */
  dryRun?: boolean;
}

/**
 * An opportunity nobody has opened yet, in the opportunity format, plus what
 * the card shows: a member's need ⇄ one of your contacts who is not on Index.
 */
export interface OpportunityProposal {
  id: string;
  status: 'proposed' | 'skipped' | 'opening' | 'opened' | 'failed';
  /** Why opening failed, in plain words. */
  failure: string | null;
  detection: Record<string, unknown>;
  actors: Record<string, unknown>[];
  interpretation: Record<string, unknown>;
  context: Record<string, unknown>;
  confidence: number;
  /** Where the pair ranks: what the side that gains less gets, times how close the contact is, times how fresh the intent is. */
  score?: number;
  /** What your agent said each side gets, one sentence each; null for a pair you added yourself. */
  why?: { member: string; contact: string } | null;
  opportunityId: string | null;
  networkTitle: string;
  /** intentText: the intent's summary when it has one. intentFull: the intent as its owner wrote it. */
  member: { userId: string; name: string; avatar: string | null; line: string; intentId?: string; intentText: string; intentFull?: string };
  /** avatar: the face Google shows you for them, else the one Introduce found on the web. */
  /** ghostUserId: the identity-only ghost research found for them; their page is /u/<ghostUserId>. */
  contact: { id: string; name: string; line: string; detail: string | null; avatar: string | null; ghostUserId: string | null };
  draft: string;
}

/**
 * One of your contacts who is not on Index, and the people in your networks
 * who are looking for someone like them, best first. Index emails the contact
 * your invite, naming any of those people or none. `email` is the contact's own
 * address, where it goes.
 */
/** The words of an invite you rewrote: the opening above the people named, and the close below them. Left out, Index words them itself. */
export interface InviteWords {
  opening?: string;
  closing?: string;
}

export interface WantedContact {
  contact: OpportunityProposal['contact'] & { email: string };
  pairs: OpportunityProposal[];
  /** When you invited them; null when you haven't. */
  invitedAt: string | null;
}

/** One of your contacts who fits someone's intent, as "people you can help" shows them. */
export interface HelpCandidate {
  proposalId: string;
  /** `opening`: you introduced them and both agents are being woken. */
  status: 'proposed' | 'opening';
  contact: OpportunityProposal['contact'];
  draft: string;
}

/** Someone you can help: one intent of theirs and the contacts of yours who fit it, best first. */
export interface HelpRow {
  intentId: string;
  intentText: string;
  /** The intent as its owner wrote it, for the opened row. */
  intentFull?: string;
  member: { userId: string; name: string; avatar: string | null };
  candidates: HelpCandidate[];
}

/**
 * What introducing someone already on Index came to. `opened`: both agents
 * are woken. `joined`: they already had an opportunity, now shown to both as
 * introduced by you. `connected`: already connected. `taken`: someone else
 * introduced them first.
 */
export type MemberIntroOutcome = 'opened' | 'joined' | 'connected' | 'taken';

/** Someone you can pick on Introduce: a member of your networks (id = user id) or one of your contacts (id = contact id). */
export interface PickablePerson {
  kind: 'member' | 'contact';
  id: string;
  name: string;
  avatar: string | null;
  /** A member's public intent, or what's known about a contact. */
  line: string | null;
  /** A member's intent that line is from, so you can introduce someone to it yourself. Missing when they share none you can see. */
  intentId?: string;
  /** Your contact's address, to tell apart contacts with the same name. Never set for a member. */
  email?: string;
}

/**
 * One person Index is checking, or checked, for someone you picked: your
 * contact for a member you picked, the member for a contact you picked.
 * Ones that fit are pairs, never here.
 */
export interface LookRow {
  id: string;
  status: 'checking' | 'no_fit' | 'not_found';
  name: string;
  avatar: string | null;
  line: string | null;
}

/** One of your imported contacts. Only you ever see these. */
export interface ContactEntry {
  id: string;
  name: string;
  email: string;
  detail: string | null;
  source: 'saved' | 'emailed';
  onIndex: boolean;
  excluded: boolean;
  proposals: number;
  /** What Introduce found on the public web for them, once it has looked them up. */
  web: { name: string; headline: string | null } | null;
  /** Their photo when one is known: the member's own, or the one found on the web. */
  avatar: string | null;
  /** Meetings in the past year (plus sent emails, when Gmail is on), counted at the last sync. */
  frequency: number;
  /** Their place among the closest contacts Introduce draws from; null outside them. */
  rank: number | null;
}

/** A member of your networks you said never to suggest. */
export interface ExcludedMember {
  userId: string;
  name: string;
  avatar: string | null;
}

/** `closest`: the contacts Introduce draws from, closest first. */
export type ContactFilter = 'all' | 'closest' | 'not_on_index' | 'on_index' | 'researched' | 'excluded';

export interface IntroductionPerson {
  userId: string;
  name: string;
  avatar: string | null;
  intentText: string;
}

/**
 * Where an introduction ended up, never how: the turns stay between the two
 * seats, and a no fit never says which side or who said it.
 */
/** `private`: it ended, and one of the two keeps how it went from introducers. */
export type IntroductionPhase = 'talking' | 'agreed' | 'met' | 'no_fit' | 'quiet' | 'private';

export interface IntroductionProgress {
  opportunityId: string;
  createdAt: string;
  updatedAt: string;
  context: string;
  a: IntroductionPerson;
  b: IntroductionPerson;
  phase: IntroductionPhase;
  /** Notes either side sent back. Never says which side. */
  reports: { note: string; at: string }[];
}

/** Google scopes the Intro Desk asks for: saved contacts and people you've emailed. */
export const CONTACT_SCOPES = [
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/contacts.other.readonly',
];

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.metadata';

const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';

/** Whether Introduce ranks contacts by who you meet; Google must allow Calendar first. */
export const calendarClosenessOn = (): boolean => process.env.NEXT_PUBLIC_INTRODUCER_CALENDAR === '1';

/**
 * Scopes to request when connecting: Gmail (sent-mail frequency only) and
 * Calendar (who you meet, for closeness) are added when their flags are on.
 */
export const requestedScopes = (): string[] => [
  ...CONTACT_SCOPES,
  ...(process.env.NEXT_PUBLIC_INTRODUCER_GMAIL === '1' ? [GMAIL_SCOPE] : []),
  ...(calendarClosenessOn() ? [CALENDAR_SCOPE] : []),
];

export const createIntroducerService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  status: () => api.get<IntroducerStatus>('/introducer/status'),
  importContacts: () => api.post<{ total: number; onIndex: number }>('/introducer/contacts/import'),
  proposals: () => api.get<{ proposals: OpportunityProposal[] }>('/introducer/proposals').then((r) => r.proposals),
  /**
   * The same pairs by contact: your contacts not on Index, most wanted first. `top`: you show only the first
   * few (Home), so Index remembers those were shown and leads with others next visit.
   */
  wanted: (top?: number) => api.get<{ contacts: WantedContact[] }>(top ? `/introducer/wanted?top=${top}` : '/introducer/wanted').then((r) => r.contacts),
  /**
   * Index emails this contact your invite, naming the people in these pairs (or nobody) and carrying your note,
   * and remembers it: if they join and meet someone who was looking for them, it shows as introduced by you.
   */
  invited: (contactId: string, named: string[], words: InviteWords) => api.post<{ ok: true; dryRun?: boolean }>(`/introducer/contacts/${contactId}/invite`, { named, ...words }),
  introductions: () => api.get<{ introductions: IntroductionProgress[] }>('/introducer/introductions').then((r) => r.introductions),
  /** "Clear" on Introduce: every introduction of yours that has ended leaves the list. */
  clearIntroductions: () => api.post<{ cleared: number }>('/introducer/introductions/clear'),
  skip: (id: string) => api.post<{ ok: true }>(`/introducer/proposals/${id}/skip`),
  /** New pairs from contacts research already found; judging runs in the background. */
  regenerate: () => api.post<{ contacts: number; pairs: number }>('/introducer/regenerate'),
  /** Whether a regenerate run is still judging. */
  regenerating: () => api.get<{ running: boolean }>('/introducer/regenerate').then((r) => r.running),
  /** Who you can pick on Introduce: members of your networks and your contacts, by name. */
  people: (q: string) => api.get<{ people: PickablePerson[] }>(`/introducer/people?${new URLSearchParams({ q })}`).then((r) => r.people),
  /** New pairs for one person you picked; checked in the background, and `regenerating` says when it's done. */
  generate: (person: Pick<PickablePerson, 'kind' | 'id'>) => api.post<{ pairs: number }>('/introducer/generate', { kind: person.kind, id: person.id }),
  /** Where the check for one person you picked stands: who is still being checked, and who was turned down in the past day. */
  looks: (person: Pick<PickablePerson, 'kind' | 'id'>) => api.get<{ rows: LookRow[] }>(`/introducer/looks?${new URLSearchParams({ kind: person.kind, id: person.id })}`).then((r) => r.rows),
  /** Your agent writes the intro for this pair; null when it couldn't. */
  draft: (id: string) => api.post<{ draft: string | null }>(`/introducer/proposals/${id}/draft`).then((r) => r.draft),
  /** Open a proposal: your contact is seated through you and both agents wake, in the background. */
  /** `dryRun`: the API is in test mode, so it accepted the intro and sent nothing. */
  open: (id: string, context: string) => api.post<{ ok: true; dryRun?: boolean }>(`/introducer/proposals/${id}/open`, { context }),
  contacts: (q: string, filter: ContactFilter, offset: number) =>
    api.get<{ contacts: ContactEntry[]; total: number }>(`/introducer/contacts?${new URLSearchParams({ q, filter, offset: String(offset) })}`),
  setExcluded: (id: string, excluded: boolean) => api.post<{ ok: true }>(`/introducer/contacts/${id}/exclude`, { excluded }),
  /** Members you said never to suggest. */
  excludedMembers: () => api.get<{ members: ExcludedMember[] }>('/introducer/members/excluded').then((r) => r.members),
  /** Never pair this member with your contacts, or allow them again. */
  setMemberExcluded: (userId: string, excluded: boolean) => api.post<{ ok: true }>(`/introducer/members/${encodeURIComponent(userId)}/exclude`, { excluded }),
  /** Remove one contact for good: hidden, never suggested, and not brought back by the daily sync. */
  removeContact: (id: string) => api.delete<{ ok: true }>(`/introducer/contacts/${id}`),
  deleteContacts: () => api.delete<{ deleted: number }>('/introducer/contacts'),
  /** People you can help, for Home: intents a warm introduction would help, by how well your contacts fit. */
  help: () => api.get<{ people: HelpRow[] }>('/introducer/help').then((r) => r.people),
  /** How you can help one person, for their profile: the row Home shows for them, or none. */
  helpFor: (userId: string) => api.get<{ people: HelpRow[] }>(`/introducer/help?${new URLSearchParams({ member: userId })}`).then((r) => r.people),
  /** "Skip" on someone you can help: every pair waiting for them leaves; they can come back with new ones. */
  dismissHelp: (intentId: string) => api.post<{ ok: true }>(`/introducer/help/${encodeURIComponent(intentId)}/dismiss`),
  /** Who you can suggest yourself for someone you can help, by name: your contacts, and people on Index who share a network with that intent. */
  helpContacts: (q: string, intentId?: string) => api.get<{ people: PickablePerson[] }>(`/introducer/help/contacts?${new URLSearchParams(intentId ? { q, intentId } : { q })}`).then((r) => r.people),
  /** "Someone else in mind", for someone already on Index: introduce them to that intent's owner with your note. */
  introduceMember: (intentId: string, userId: string, context: string) =>
    api.post<{ ok: true; outcome: MemberIntroOutcome; dryRun?: boolean }>(`/introducer/help/${encodeURIComponent(intentId)}/introduce`, { userId, context }),
  /** "Someone else in mind": pair one of your contacts with that intent; it shows at once, with an empty intro to write. */
  suggest: (intentId: string, contactId: string) => api.post<{ ok: true }>(`/introducer/help/${encodeURIComponent(intentId)}/suggest`, { contactId }),
});
