import { pgTable, pgEnum, text, timestamp, boolean, json, jsonb, integer, uniqueIndex, index, doublePrecision, numeric, primaryKey } from 'drizzle-orm/pg-core';
import { vector } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm/relations';
import { sql } from 'drizzle-orm/sql';
import { conversations } from './conversation.schema';

import type { Id } from '../types/common.types';

// Enums
export const intentModeEnum = pgEnum('intent_mode', ['REFERENTIAL', 'ATTRIBUTIVE']);
export const speechActTypeEnum = pgEnum('speech_act_type', ['COMMISSIVE', 'DIRECTIVE']);
export const intentStatusEnum = pgEnum('intent_status', ['active', 'paused']);
export const assignmentVisibilityEnum = pgEnum('assignment_visibility', ['networks_only', 'mutuals_only']);
export type AssignmentVisibility = (typeof assignmentVisibilityEnum.enumValues)[number];
export const opportunityStatusEnum = pgEnum('opportunity_status', ['negotiating', 'pending', 'accepted', 'rejected', 'expired']);
export const agentTypeEnum = pgEnum('agent_type', ['external', 'system']);
export const agentStatusEnum = pgEnum('agent_status', ['active', 'inactive']);
export const negotiationOutcomeEnum = pgEnum('negotiation_outcome', ['agreed', 'declined', 'closed']);
export const negotiationTurnActionEnum = pgEnum('negotiation_turn_action', ['propose', 'counter', 'accept', 'decline']);

export interface OnboardingState {
  completedAt?: string;
  profileConfirmedAt?: string;
  firstIntentId?: string;
  flow?: 1 | 2 | 3;
  currentStep?: 'profile' | 'summary' | 'connections' | 'create_network' | 'invite_members' | 'join_networks' | 'first_intent' | 'complete';
  networkId?: string;
  invitationCode?: string;
  /** When the owner's first MCP agent made its first tool call, ending MCP onboarding. */
  mcpOnboardedAt?: string;
  /** Unconfirmed profile fields from public research. Saved by the owner's agent, which then shows the owner what it saved. */
  profileDraft?: ProfileDraft;
  /** When public research started for an owner who connected an agent with no intro. It runs once. */
  profileResearchAt?: string;
  /** When a tool result last told the owner's agent which profile fields are missing. */
  profileNudgedAt?: string;
}

export interface ProfileDraft {
  intro: string | null;
  location: string | null;
  socials: { label: string; value: string }[];
  researchedAt: string;
}

export interface NetworkPermissionsState {
  joinPolicy: 'anyone' | 'invite_only';
  invitationLink: { code: string } | null;
  contextInjection?: { discovery: boolean };
  /** Only honoured while `joinPolicy` is `invite_only`: link joins wait for an owner. */
  requireAdminApproval?: boolean;
  /** The network's steward agent. Only `enabled` is ever shown to clients. */
  steward?: { enabled: boolean; agentId: string; ownerUserId: string; conversationId: string; apiKeyId: string };
}

/**
 * `waitlisted` and `blocked` are set by the network steward. Applicants only
 * ever see `pending`, `waitlisted` or `declined`; `blocked` reads as `waitlisted`.
 */
/**
 * Where a join request stands. `admitted` is the record of a decided admit
 * kept beside the membership; it is inert for every queue and for the
 * applicant, and is cleared when the membership ends.
 */
export type NetworkJoinRequestStatus = 'pending' | 'waitlisted' | 'blocked' | 'declined' | 'admitted';

/**
 * Early-access "request a network" details, stored under `networks.metadata.request`.
 * A network row carrying a non-null `requestStatus` is a pending request, not a
 * usable network: it has no members and is hidden from discovery until a staff
 * reviewer approves it (which clears `requestStatus` and adds the owner).
 */
export interface NetworkRequestDetails {
  requestedByUserId: string;
  purpose?: string;
  audience?: string;
  expectedSize?: string;
  notes?: string;
  // Optional preferred access, mirrored onto networks.permissions on create/update
  // so approval does not have to re-ask. Same values as create-network joinPolicy.
  joinPolicy?: 'anyone' | 'invite_only';
  reviewNote?: string;
  submittedAt: string;
  reviewedAt?: string;
  // Set when staff skip the request: hidden from the review queue, requester not notified.
  skippedAt?: string;
}

export type NetworkRequestStatus = 'pending' | 'needs_changes';

export interface NotificationPreferences {
  /** Absent means the toast is on. */
  opportunity?: boolean;
  accepted?: boolean;
  /** Absent means the toast, and the unread-message email, are on. */
  messages?: boolean;
  /** Absent means the morning wake, and its email, are on. */
  morningBrief?: boolean;
  /** Absent means a network owner gets emails when the network's steward decides on someone. */
  steward?: boolean;
  /** Absent means a toast when an introduction you made moves or hears back. */
  introductions?: boolean;
  /**
   * What the person who introduced you learns once your side settles:
   * `status` (where it ended up), `note` (that, plus one short note your
   * agent sends when the talks settle), or `none`. Absent means `note`.
   */
  introducerReports?: IntroducerReportSetting;
}

export type IntroducerReportSetting = 'note' | 'status' | 'none';

// ═══════════════════════════════════════════════════════════════════════════════
// Users table (unified: Better Auth + domain fields)
// Better Auth maps "image" -> "avatar" via auth config
// ═══════════════════════════════════════════════════════════════════════════════

export const users = pgTable('users', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  email: text('email').notNull(),
  emailVerified: boolean('email_verified').notNull().default(false),
  name: text('name').notNull(),
  /** The public handle in profile URLs (`/u/:username`). Stored in the legacy `key` column. */
  username: text('key'),
  avatar: text('avatar'),
  intro: text('intro'),
  location: text('location'),
  onboarding: json('onboarding').$type<OnboardingState>().default({}),
  timezone: text('timezone').default('UTC'),
  lastMorningBriefAt: timestamp('last_morning_brief_at'),
  lastMorningEmailAt: timestamp('last_morning_email_at'),
  lastWeeklyEmailSentAt: timestamp('last_weekly_email_sent_at'),
  /**
   * Set by staff in the database. Messages this user sends from this moment on
   * reach only themselves: other people never see, count, or get notified of
   * them, and the sender is not told. Clearing it reveals those messages.
   */
  shadowbannedAt: timestamp('shadowbanned_at', { withTimezone: true }),
  /**
   * The member's own last activity: a signed-in request, their external
   * agent, an email link or reply, or an email click well after delivery.
   * Never the hosted agent acting alone. Written at most hourly. A verified
   * member quiet past DORMANT_DAYS is left out of matching; see
   * dormancy.database.adapter.ts.
   */
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }).defaultNow(),

  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => ({
  usersEmailUnique: uniqueIndex('users_email_unique').on(table.email),
  usersKeyUnique: uniqueIndex('users_key_unique').on(table.username),
  usersLastActiveAtIdx: index('users_last_active_at_idx').on(table.lastActiveAt),
}));

export const userSocials = pgTable('user_socials', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  value: text('value').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userSocialsUserIdIdx: index('idx_user_socials_user_id').on(table.userId),
  userSocialsCanonicalUniqueIdx: uniqueIndex('uniq_user_socials_user_label')
    .on(table.userId, table.label)
    .where(sql`${table.label} <> 'custom'`),
}));

/**
 * People a member knows, imported from their Google contacts. Private to the
 * owner: only the owner's own introductions read them. `matchedUserId` is set
 * when the contact's email belongs to an Index account. `embedding` is the
 * contact's card (name, title, company, email domain); it is cleared whenever
 * the card changes and rebuilt by the introducer matcher.
 */
export const contacts = pgTable('contacts', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  ownerUserId: text('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** Lowercased. */
  email: text('email').notNull(),
  name: text('name'),
  organization: text('organization'),
  title: text('title'),
  /** 'google_contacts' (saved) or 'google_other' (people you've emailed). */
  source: text('source').notNull(),
  /** How many times the owner has emailed (Gmail sent mail) or met (Calendar) this address; 0 when unknown. */
  frequency: integer('frequency').notNull().default(0),
  /**
   * Position among the owner's most frequent contacts, 1 to 500. Only ranked
   * contacts are embedded, matched or researched; null for everyone else.
   */
  rank: integer('rank'),
  matchedUserId: text('matched_user_id').references(() => users.id, { onDelete: 'set null' }),
  embedding: vector('embedding', { dimensions: 2000 }),
  /** Set when the owner said never to suggest this contact. */
  excludedAt: timestamp('excluded_at', { withTimezone: true }),
  /**
   * Set when the owner removed this contact. The row stays so the daily
   * Google sync doesn't bring it back; it is hidden everywhere and, being
   * excluded too, never suggested.
   */
  removedAt: timestamp('removed_at', { withTimezone: true }),
  /**
   * The contact's photo from Google. 'profile' is the photo the person set on
   * their own Google account; 'contact' is one the owner set in their address
   * book, which stays private to the owner and is never copied anywhere.
   */
  photo: text('photo'),
  photoSource: text('photo_source').$type<'profile' | 'contact'>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  ownerEmailUnique: uniqueIndex('contacts_owner_email_unique').on(table.ownerUserId, table.email),
  matchedIdx: index('contacts_matched_user_idx').on(table.matchedUserId),
  ownerRankIdx: index('contacts_owner_rank_idx').on(table.ownerUserId, table.rank),
  embeddingIdx: index('contacts_embedding_idx').using('hnsw', table.embedding.op('vector_cosine_ops')),
}));

export type Contact = typeof contacts.$inferSelect;

/**
 * What research found out about an email address, once per address across all
 * introducers. `status` is null until a run finishes: 'found' (a person was
 * identified and `seatUserId` is their ghost account) or 'not_found' (final).
 * A run that couldn't happen leaves status null and counts in `attempts`,
 * retried after `lastAttemptAt`.
 */
export const contactResearch = pgTable('contact_research', {
  /** Lowercased. */
  email: text('email').primaryKey(),
  status: text('status').$type<'found' | 'not_found'>(),
  seatUserId: text('seat_user_id').references(() => users.id, { onDelete: 'set null' }),
  attempts: integer('attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  researchedAt: timestamp('researched_at', { withTimezone: true }),
});

export type ContactResearch = typeof contactResearch.$inferSelect;

/**
 * Addresses that asked Index never to introduce them: no research, no
 * ghost, no introduction email, from any introducer. Lowercased. Only the
 * address is kept, so a later contact sync can't bring them back.
 */
export const doNotContact = pgTable('do_not_contact', {
  email: text('email').primaryKey(),
  /** How they asked: the email's link, its one-click header, or the team by hand. */
  source: text('source').$type<'link' | 'one_click' | 'staff'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Members an introducer said never to suggest: no pair on their desk is made
 * from these people's intents. Private to the introducer.
 */
export const introducerExclusions = pgTable('introducer_exclusions', {
  introducerUserId: text('introducer_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  excludedUserId: text('excluded_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.introducerUserId, t.excludedUserId] }),
}));

export type OpportunityProposalStatus = 'proposed' | 'skipped' | 'opening' | 'opened' | 'failed' | 'checking' | 'unmatched';

/**
 * An opportunity nobody has opened yet, in the opportunity's own format:
 * `detection`, `actors`, `interpretation`, `context`, `confidence` and
 * `metadata.introducer` mean what they mean on `opportunities`. It lives here
 * because an opportunity row is born negotiating with two seats, and a
 * proposal's second party (the introducer's contact) has no seat yet: its
 * actor carries `contactId` and `via`, not a `userId`. Opening a proposal
 * seats the contact and writes the real opportunity, linked by
 * `opportunityId`. Only the introducer ever reads a proposal.
 */
export const opportunityProposals = pgTable('opportunity_proposals', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  introducerUserId: text('introducer_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  intentId: text('intent_id').notNull().references(() => intents.id, { onDelete: 'cascade' }),
  contactId: text('contact_id').notNull().references(() => contacts.id, { onDelete: 'cascade' }),
  networkId: text('network_id').notNull().references(() => networks.id, { onDelete: 'cascade' }),
  detection: jsonb('detection').$type<OpportunityDetection>().notNull(),
  actors: jsonb('actors').$type<OpportunityProposalActor[]>().notNull(),
  interpretation: jsonb('interpretation').$type<OpportunityInterpretation>().notNull(),
  context: jsonb('context').$type<OpportunityContext>().notNull(),
  confidence: numeric('confidence').notNull(),
  /** `introducer: { userId, context }` (the draft intro) and `card: { member, contact }` (the two lines). */
  metadata: jsonb('metadata').$type<OpportunityProposalMetadata>().notNull(),
  status: text('status').$type<OpportunityProposalStatus>().notNull().default('proposed'),
  /** Why opening failed, in the introducer's terms. */
  failure: text('failure'),
  opportunityId: text('opportunity_id').references(() => opportunities.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pairUnique: uniqueIndex('opportunity_proposals_pair_unique').on(table.introducerUserId, table.intentId, table.contactId),
  introducerStatusIdx: index('opportunity_proposals_introducer_status_idx').on(table.introducerUserId, table.status),
}));

/** A proposal's party: a member seated in a network, or a contact reached `via` the introducer. */
export type OpportunityProposalActor =
  | { role: 'party'; userId: string; networkId: string; intent: string }
  | { role: 'party'; contactId: string; via: string; userId?: string; intent?: string };

export interface OpportunityProposalMetadata {
  introducer: { userId: string; context: string };
  card: { member: string; contact: string };
  /**
   * The introducer invited this contact to Index themselves. `named`: the
   * invite told the contact this pair's member is looking for them. Nothing
   * is sent to the member; if the contact joins and the two get an
   * opportunity, it is shown as introduced by the introducer.
   */
  invite?: { at: string; named: boolean };
  /**
   * When this pair was last put in front of the introducer, at the top of
   * Home or in the morning email. Pairs shown a while ago give way to ones
   * not shown yet, so the same people don't lead every time.
   */
  shown?: { at: string };
}

export type OpportunityProposal = typeof opportunityProposals.$inferSelect;

// ═══════════════════════════════════════════════════════════════════════════════
// Better Auth tables (sessions, accounts, verifications)
// ═══════════════════════════════════════════════════════════════════════════════

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  expiresAt: timestamp('expires_at').notNull(),
  token: text('token').notNull().unique(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
});

export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at'),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const verifications = pgTable('verifications', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
});

export const jwks = pgTable('jwks', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * Short-lived device authorization codes, owned by the Better Auth
 * `deviceAuthorization` plugin. A row lives only between the moment
 * `/cli-auth` mints it and the moment the device redeems it at
 * `/device/token`, which deletes it.
 */
export const deviceCodes = pgTable('device_code', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  deviceCode: text('device_code').notNull().unique(),
  userCode: text('user_code').notNull(),
  userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  status: text('status').notNull(),
  lastPolledAt: timestamp('last_polled_at'),
  pollingInterval: integer('polling_interval'),
  clientId: text('client_id'),
  scope: text('scope'),
}, (table) => ({
  userCodeIdx: index('device_code_user_code_idx').on(table.userCode),
}));

/**
 * API keys, owned and managed entirely by the Better Auth `apiKey` plugin.
 * Keys are hashed before storage; the raw secret is only returned on creation.
 * `reference_id` is the plugin's owner pointer — the only column that names the
 * user, which is why the foreign key hangs off it.
 */
export const apikeys = pgTable('apikey', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  key: text('key').notNull(),
  referenceId: text('reference_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  configId: text('config_id').default('default'),
  name: text('name'),
  prefix: text('prefix'),
  start: text('start'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  enabled: boolean('enabled').default(true).notNull(),
  rateLimitEnabled: boolean('rate_limit_enabled').default(false).notNull(),
  rateLimitMax: integer('rate_limit_max'),
  rateLimitTimeWindow: integer('rate_limit_time_window'),
  requestCount: integer('request_count').default(0).notNull(),
  remaining: integer('remaining'),
  refillAmount: integer('refill_amount'),
  refillInterval: integer('refill_interval'),
  lastRefillAt: timestamp('last_refill_at', { withTimezone: true }),
  lastRequest: timestamp('last_request', { withTimezone: true }),
  metadata: text('metadata'),
  permissions: text('permissions'),
});

/**
 * OAuth clients registered by MCP apps, owned by Better Auth's `mcp` plugin.
 * `authentication_scheme` is not in the plugin's declared schema, but client
 * registration writes it, and the Drizzle adapter rejects unknown fields.
 */
export const oauthApplications = pgTable('oauth_application', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text('name'),
  icon: text('icon'),
  metadata: text('metadata'),
  clientId: text('client_id').notNull().unique(),
  clientSecret: text('client_secret'),
  redirectUrls: text('redirect_urls').notNull(),
  type: text('type').notNull(),
  disabled: boolean('disabled').default(false),
  authenticationScheme: text('authentication_scheme'),
  userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  userIdIdx: index('oauth_application_user_id_idx').on(table.userId),
}));

/** Access tokens issued to those MCP clients. `client_id` points at the client, not the row id. */
export const oauthAccessTokens = pgTable('oauth_access_token', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  accessToken: text('access_token').notNull().unique(),
  refreshToken: text('refresh_token').notNull().unique(),
  accessTokenExpiresAt: timestamp('access_token_expires_at').notNull(),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at').notNull(),
  clientId: text('client_id').notNull().references(() => oauthApplications.clientId, { onDelete: 'cascade' }),
  userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
  scopes: text('scopes').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  clientIdIdx: index('oauth_access_token_client_id_idx').on(table.clientId),
  userIdIdx: index('oauth_access_token_user_id_idx').on(table.userId),
}));

/** Consent rows for the same plugin. Unused while no consent page is configured. */
export const oauthConsents = pgTable('oauth_consent', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').notNull().references(() => oauthApplications.clientId, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  scopes: text('scopes').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  consentGiven: boolean('consent_given').notNull(),
}, (table) => ({
  clientIdIdx: index('oauth_consent_client_id_idx').on(table.clientId),
  userIdIdx: index('oauth_consent_user_id_idx').on(table.userId),
}));

export const userNotificationSettings = pgTable('user_notification_settings', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull().unique().references(() => users.id, { onDelete: 'cascade' }),
  preferences: json('preferences').$type<NotificationPreferences>().default({}),
  unsubscribeToken: text('unsubscribe_token').$defaultFn(() => crypto.randomUUID()).notNull().unique(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * One Resend event per row, for the daily send, open and click counts. The
 * primary key is the webhook message id, so Resend's retries cannot double
 * count. No recipient address or subject is stored; user_id is the id the send
 * was tagged with, with no foreign key so deleting a user keeps the counts.
 */
export const emailEvents = pgTable('email_events', {
  id: text('id').primaryKey(),
  emailId: text('email_id').notNull(),
  type: text('type').notNull(),
  kind: text('kind'),
  userId: text('user_id'),
  occurredAt: timestamp('occurred_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  occurredAtIdx: index('email_events_type_occurred_at_idx').on(table.type, table.occurredAt),
  emailIdIdx: index('email_events_email_id_idx').on(table.emailId),
  userIdIdx: index('email_events_user_id_idx').on(table.userId, table.occurredAt),
}));

/**
 * One MCP tool call per row, for tool adoption, latency, and error counts.
 * No arguments or response text are stored; user_id has no foreign key so
 * deleting a user keeps the counts.
 */
export const mcpToolCalls = pgTable('mcp_tool_calls', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull(),
  authKind: text('auth_kind').notNull(),
  credentialId: text('credential_id'),
  tool: text('tool').notNull(),
  ok: boolean('ok').notNull(),
  errorCode: text('error_code'),
  durationMs: integer('duration_ms').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  createdAtIdx: index('mcp_tool_calls_created_at_idx').on(table.createdAt),
  toolCreatedAtIdx: index('mcp_tool_calls_tool_created_at_idx').on(table.tool, table.createdAt),
  userCreatedAtIdx: index('mcp_tool_calls_user_created_at_idx').on(table.userId, table.createdAt),
}));

/**
 * One report per row from an MCP client's agent about where Index's tools
 * tripped it up (give_feedback). The message is written with placeholders,
 * never names or intent text; rows go with the user.
 */
export const mcpFeedback = pgTable('mcp_feedback', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  authKind: text('auth_kind').notNull(),
  credentialId: text('credential_id'),
  tool: text('tool'),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  createdAtIdx: index('mcp_feedback_created_at_idx').on(table.createdAt),
}));

/**
 * Every pacing decision a personal agent made for its owner: take an accept on
 * now, or let it wait. The reason and the signals the agent saw are kept, so a
 * person (or Index) can check why. What came of it is read from the opportunity.
 */
export const personalAgentDecisions = pgTable('personal_agent_decisions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  opportunityId: text('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  intentId: text('intent_id'),
  /** `now` or `wait`. */
  choice: text('choice').notNull(),
  /** `agent` when the model decided; `code` when a hard rule held it (balance, ceiling) or Index stopped charging. */
  decidedBy: text('decided_by').notNull(),
  reason: text('reason').notNull(),
  /** The owner's signals the decision was made on. */
  seen: jsonb('seen').$type<Record<string, unknown>>(),
  /** For `now`: whether Index took the accept. */
  submitted: boolean('submitted'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('personal_agent_decisions_user_created_idx').on(table.userId, table.createdAt),
}));

/** What a personal agent knows about its owner, one fact per row, each with where it came from. */
export const personalAgentMemory = pgTable('personal_agent_memory', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  fact: text('fact').notNull(),
  /** `index_default` for facts Index seeds. */
  source: text('source').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  /** Set when the agent (or the owner) found it no longer applies. */
  doneAt: timestamp('done_at', { withTimezone: true }),
}, (table) => ({
  userIdx: index('personal_agent_memory_user_idx').on(table.userId),
}));

export interface OpportunityDetection {
  source: 'opportunity_graph' | 'chat' | 'cron' | 'member_added' | 'introducer' | 'mutual_check';
  createdBy?: Id<'users'> | string;
  createdByName?: string;
  triggeredBy?: Id<'intents'>;
  timestamp: string;
  enrichedFrom?: string[];
}

export interface OpportunityActor {
  networkId: Id<'networks'>;
  userId: Id<'users'>;
  intent?: Id<'intents'>;
  role: string;
}

export interface OpportunityIntent {
  type: string;
  weight: number;
  detail?: string;
}

export interface OpportunityInterpretation {
  category: string;
  reasoning: string;
  confidence: number;
  intents?: OpportunityIntent[];
}

export interface OpportunityContext {
  networkId?: Id<'networks'>;
  conversationId?: Id<'conversations'>;
}

export const opportunities = pgTable('opportunities', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  detection: jsonb('detection').$type<OpportunityDetection>().notNull(),
  actors: jsonb('actors').$type<OpportunityActor[]>().notNull(),
  interpretation: jsonb('interpretation').$type<OpportunityInterpretation>().notNull(),
  context: jsonb('context').$type<OpportunityContext>().notNull(),
  confidence: numeric('confidence').notNull(),
  status: opportunityStatusEnum('status').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}),
}, (table) => ({
  statusIdx: index('opportunities_status_idx').on(table.status),
}));

/** Append-only facts whose fold is `opportunities.status`. */
// TODO: Separate negotiation outcomes from opportunity lifecycle events.
export const opportunityEvents = pgTable('opportunity_events', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  opportunityId: text('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  /** A lifecycle type the status fold reads, or any type a client records (e.g. `met`, `survey`). */
  type: text('type').notNull(),
  actorUserId: text('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  at: timestamp('at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  /** Free-form context a client sent with its event. Null on lifecycle events. */
  data: jsonb('data').$type<Record<string, unknown>>(),
}, (table) => ({
  opportunityIdx: index('opportunity_events_opportunity_idx').on(table.opportunityId),
  oneFact: uniqueIndex('opportunity_events_one_fact').on(table.opportunityId, table.type).where(sql`${table.type} in ('opened', 'agreed', 'declined', 'expired')`),
  oneCommit: uniqueIndex('opportunity_events_one_commit').on(table.opportunityId, table.actorUserId).where(sql`${table.type} = 'committed'`),
  /** Each seat reports back to the introducer once. */
  oneReport: uniqueIndex('opportunity_events_one_report').on(table.opportunityId, table.actorUserId).where(sql`${table.type} = 'report'`),
}));

/** What an opportunity page row stores about its two people. */
export interface OpportunityPageContent {
  /** The two people the page is about. Older rows also carry agent-written text, which is never read. */
  parties: [string, string];
}

/**
 * The page for one opportunity: a shared space for its two people. Anyone
 * with `shareCode` sees the items marked for anyone with the link.
 */
export const opportunityPages = pgTable('opportunity_pages', {
  opportunityId: text('opportunity_id').primaryKey().references(() => opportunities.id, { onDelete: 'cascade' }),
  content: jsonb('content').$type<OpportunityPageContent>().notNull(),
  /** The link: /op/:shareCode shows the items marked for anyone with the link. */
  shareCode: text('share_code').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  shareCodeIdx: uniqueIndex('opportunity_pages_share_code_idx').on(table.shareCode),
}));

export type OpportunityPage = typeof opportunityPages.$inferSelect;

/**
 * Context one of the two people added to an opportunity page: a note or a
 * file (a deck, a one-pager). Both people see every item; an item marked
 * `public` also shows at the page's link.
 */
export const opportunityPageItems = pgTable('opportunity_page_items', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  opportunityId: text('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** A note's text, or a file's caption (may be empty). */
  text: text('text').notNull().default(''),
  /** Storage key of the file; null for a note. */
  fileKey: text('file_key'),
  fileName: text('file_name'),
  mimeType: text('mime_type'),
  sizeBytes: integer('size_bytes'),
  /** Also shown at the page's link. */
  public: boolean('public').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => ({
  opportunityIdx: index('opportunity_page_items_opportunity_idx').on(table.opportunityId),
}));

export type OpportunityPageItem = typeof opportunityPageItems.$inferSelect;

/**
 * The negotiation between the two seats of one opportunity. Index is the
 * server: both seats read this record and take turns against it, and Index
 * computes the settlement from its own turn log.
 */
export const negotiations = pgTable('negotiations', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  /**
   * Stable identity of the two-intent pair, from the protocol's `pairKeyOf`.
   * Unique: both principals' discovery runs converge here instead of opening
   * two negotiations between the same two intents.
   */
  pairKey: text('pair_key').notNull(),
  opportunityId: text('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  initiatorUserId: text('initiator_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  initiatorIntentId: text('initiator_intent_id').notNull().references(() => intents.id, { onDelete: 'cascade' }),
  responderUserId: text('responder_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  responderIntentId: text('responder_intent_id').references(() => intents.id, { onDelete: 'cascade' }),
  /** The seat whose turn it is. Null once settled; never a third value. */
  awaitingUserId: text('awaiting_user_id').references(() => users.id, { onDelete: 'set null' }),
  outcome: negotiationOutcomeEnum('outcome'),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pairKeyIdx: uniqueIndex('negotiations_pair_key_idx').on(table.pairKey),
  opportunityIdx: uniqueIndex('negotiations_opportunity_id_idx').on(table.opportunityId),
  initiatorIntentIdx: index('negotiations_initiator_intent_idx').on(table.initiatorIntentId),
  responderIntentIdx: index('negotiations_responder_intent_idx').on(table.responderIntentId),
  awaitingIdx: index('negotiations_awaiting_user_idx').on(table.awaitingUserId),
}));

/**
 * One structured decision from one seat. The unique index on
 * `(negotiation_id, turn_index)` is the concurrency control: a seat racing
 * its counterparty, or retrying, collides rather than appending twice.
 */
export const negotiationTurns = pgTable('negotiation_turns', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  negotiationId: text('negotiation_id').notNull().references(() => negotiations.id, { onDelete: 'cascade' }),
  turnIndex: integer('turn_index').notNull(),
  seatUserId: text('seat_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  action: negotiationTurnActionEnum('action').notNull(),
  message: text('message').notNull(),
  /** Caller-chosen submission id: a retry carrying it replays this turn instead of being refused. */
  clientTurnId: text('client_turn_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  orderIdx: uniqueIndex('negotiation_turns_negotiation_turn_idx').on(table.negotiationId, table.turnIndex),
  clientTurnIdx: uniqueIndex('negotiation_turns_client_turn_idx').on(table.negotiationId, table.clientTurnId)
    .where(sql`${table.clientTurnId} is not null`),
}));

export const intents = pgTable('intents', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  payload: text('payload').notNull(),
  summary: text('summary'),
  isPrivate: boolean('is_private').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  archivedAt: timestamp('archived_at'),
  /**
   * When the intent's first background discovery run completed successfully
   * (from background discovery). Null until
   * then. Read-side "warming" derivation clears as soon as this is stamped,
   * instead of waiting out the 24-hour freshness window (IND-482).
   */
  firstDiscoverySucceededAt: timestamp('first_discovery_succeeded_at', { withTimezone: true }),
  userId: text('user_id').notNull().references(() => users.id),
  sourceId: text('source_id'),
  sourceType: text('source_type'),
  embedding: vector('embedding', { dimensions: 2000 }),
  semanticEntropy: doublePrecision('semantic_entropy').default(1.0),
  referentialAnchor: text('referential_anchor'),
  intentMode: intentModeEnum('intent_mode').default('ATTRIBUTIVE'),
  speechActType: speechActTypeEnum('speech_act_type'),
  felicityAuthority: integer('felicity_authority'),
  felicitySincerity: integer('felicity_sincerity'),
  felicityClarity: integer('felicity_clarity'),
  status: intentStatusEnum('status').default('active'),
  /**
   * 0 to 100: how much a warm introduction would help this intent, judged
   * from its text. Only intents at or above the introducer threshold are
   * shown to people who might introduce someone. Null until scored, and
   * again after the text changes.
   */
  introPotential: integer('intro_potential'),
  /**
   * Which kinds of opportunity this intent may form: 'peer' (other members'
   * agents match it directly), 'introducer' (someone introduces its owner to
   * one of their contacts), 'ghost' (the other side is not on Index yet).
   * Null means all of them, and the owner's agent decides case by case.
   */
  allowedSeats: text('allowed_seats').array(),
}, (table) => [
  index('embeddingIndex').using('hnsw', table.embedding.op('vector_cosine_ops')),
]);

export const networks = pgTable('networks', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  title: text('title').notNull(),
  key: text('key'),
  prompt: text('prompt'),
  imageUrl: text('image_url'),
  // Non-null only while this row is an unapproved "create a network" request
  // (early access). Cleared to null when a staff reviewer approves it.
  requestStatus: text('request_status').$type<NetworkRequestStatus>(),
  // Set by Index staff. Only featured public networks are listed under "discover".
  featured: boolean('featured').notNull().default(false),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}).notNull(),
  permissions: json('permissions').$type<NetworkPermissionsState>().default({
    joinPolicy: 'invite_only',
    invitationLink: null,
  }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => ({
  networksKeyUnique: uniqueIndex('networks_key_unique').on(table.key),
}));

export const networkMembers = pgTable('network_members', {
  networkId: text('network_id').notNull().references(() => networks.id),
  userId: text('user_id').notNull().references(() => users.id),
  permissions: text('permissions').array().notNull().default([]),
  prompt: text('prompt'),
  autoAssign: boolean('auto_assign').notNull().default(false),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => ({
  pk: primaryKey({ columns: [table.networkId, table.userId] }),
}));

export const networkJoinRequests = pgTable('network_join_requests', {
  networkId: text('network_id').notNull().references(() => networks.id),
  userId: text('user_id').notNull().references(() => users.id),
  status: text('status').$type<NetworkJoinRequestStatus>().notNull().default('pending'),
  source: text('source').$type<'request' | 'link'>().notNull().default('request'),
  decidedBy: text('decided_by').$type<'owner' | 'steward'>(),
  reason: text('reason'),
  decidedAt: timestamp('decided_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.networkId, table.userId] }),
  networkStatusIdx: index('network_join_requests_network_id_status_idx').on(table.networkId, table.status),
}));

export const intentNetworks = pgTable('intent_networks', {
  intentId: text('intent_id').notNull().references(() => intents.id),
  networkId: text('network_id').notNull().references(() => networks.id),
  visibility: assignmentVisibilityEnum('visibility').notNull().default('networks_only'),
  relevancyScore: numeric('relevancy_score'),
  assignmentMetadata: jsonb('assignment_metadata').$type<import('@indexnetwork/protocol').NetworkAssignmentMetadata>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.intentId, t.networkId] }),
  networkIdIdx: index('intent_networks_network_id_idx').on(t.networkId),
}));

/** People who never find this intent, and whom it never finds. */
export const intentExclusions = pgTable('intent_exclusions', {
  intentId: text('intent_id').notNull().references(() => intents.id, { onDelete: 'cascade' }),
  excludedUserId: text('excluded_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: primaryKey({ columns: [t.intentId, t.excludedUserId] }),
}));


/** Private personal-agent checkpoint and execution lease, one per principal and intent. */
export const agentSessions = pgTable('agent_sessions', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  intentId: text('intent_id').notNull().references(() => intents.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  state: jsonb('state'),
  revision: integer('revision').notNull().default(0),
  leaseToken: text('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({ pk: primaryKey({ columns: [table.userId, table.intentId] }) }));

// ═══════════════════════════════════════════════════════════════════════════════
// Agents
// ═══════════════════════════════════════════════════════════════════════════════

export const agents = pgTable('agents', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: agentTypeEnum('type').notNull(),
  status: agentStatusEnum('status').notNull().default('active'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  runtimeKind: text('runtime_kind').$type<'hermes' | null>(),
  installationId: text('installation_id'),
  runtimeSetupAttemptId: text('runtime_setup_attempt_id'),
  notifyOnOpportunity: boolean('notify_on_opportunity').notNull().default(true),
  dailySummaryEnabled: boolean('daily_summary_enabled').notNull().default(true),
  handleNegotiations: boolean('handle_negotiations').notNull().default(false),
  lastDailySummaryAt: timestamp('last_daily_summary_at', { withTimezone: true }),
}, (table) => ({
  ownerIdIdx: index('agents_owner_id_idx').on(table.ownerId),
  typeIdx: index('agents_type_idx').on(table.type),
  lastSeenAtIdx: index('agents_last_seen_at_idx').on(table.lastSeenAt),
  uniqueHermesInstallation: uniqueIndex('uniq_agents_hermes_installation')
    .on(table.ownerId, table.runtimeKind, table.installationId)
    .where(sql`${table.type} = 'external' AND ${table.runtimeKind} = 'hermes' AND ${table.installationId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  uniqueSelectedNegotiationExecutor: uniqueIndex('uniq_agents_selected_negotiation_executor')
    .on(table.ownerId)
    .where(sql`${table.type} = 'external' AND ${table.handleNegotiations} = true AND ${table.deletedAt} IS NULL`),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// Relations
// ═══════════════════════════════════════════════════════════════════════════════

export const usersRelations = relations(users, ({ one, many }) => ({
  intents: many(intents),
  memberOf: many(networkMembers),
  socials: many(userSocials),
  notificationSettings: one(userNotificationSettings, {
    fields: [users.id],
    references: [userNotificationSettings.userId],
  }),
}));

export const userSocialsRelations = relations(userSocials, ({ one }) => ({
  user: one(users, {
    fields: [userSocials.userId],
    references: [users.id],
  }),
}));

export const userNotificationSettingsRelations = relations(userNotificationSettings, ({ one }) => ({
  user: one(users, {
    fields: [userNotificationSettings.userId],
    references: [users.id],
  }),
}));

export const intentsRelations = relations(intents, ({ one, many }) => ({
  user: one(users, {
    fields: [intents.userId],
    references: [users.id],
  }),
  networks: many(intentNetworks),
}));

export const networksRelations = relations(networks, ({ many }) => ({
  members: many(networkMembers),
  intents: many(intentNetworks),
}));

export const networkMembersRelations = relations(networkMembers, ({ one }) => ({
  network: one(networks, {
    fields: [networkMembers.networkId],
    references: [networks.id],
  }),
  user: one(users, {
    fields: [networkMembers.userId],
    references: [users.id],
  }),
}));

export const intentNetworksRelations = relations(intentNetworks, ({ one }) => ({
  intent: one(intents, {
    fields: [intentNetworks.intentId],
    references: [intents.id],
  }),
  network: one(networks, {
    fields: [intentNetworks.networkId],
    references: [networks.id],
  }),
}));

export const agentsRelations = relations(agents, ({ one }) => ({
  owner: one(users, {
    fields: [agents.ownerId],
    references: [users.id],
  }),
}));

// ═══════════════════════════════════════════════════════════════════════════════
// Export types
// ═══════════════════════════════════════════════════════════════════════════════

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Intent = typeof intents.$inferSelect;
export type NewIntent = typeof intents.$inferInsert;
export type Network = typeof networks.$inferSelect;
export type NewNetwork = typeof networks.$inferInsert;
export type NetworkMember = typeof networkMembers.$inferSelect;
export type NewNetworkMember = typeof networkMembers.$inferInsert;
export type UserNotificationSettings = typeof userNotificationSettings.$inferSelect;
export type NewUserNotificationSettings = typeof userNotificationSettings.$inferInsert;
export type Opportunity = typeof opportunities.$inferSelect;
export type NewOpportunity = typeof opportunities.$inferInsert;
export type Agent = typeof agents.$inferSelect;
export type NewAgent = typeof agents.$inferInsert;
export type Negotiation = typeof negotiations.$inferSelect;
export type NewNegotiation = typeof negotiations.$inferInsert;
export type NegotiationTurn = typeof negotiationTurns.$inferSelect;
export type NewNegotiationTurn = typeof negotiationTurns.$inferInsert;

/**
 * Open questions from different intent agents that ask the person for the
 * same fact. The personal agent shows one card per group and fans one answer
 * out to every member question.
 */
export const questionGroups = pgTable('question_groups', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** `held` waits for a slot; `shown` is on Home and its clock runs. */
  state: text('state').notNull().default('held'),
  leadQuestionId: text('lead_question_id').notNull(),
  /** The lead question's words, so an answered group is still known by its question. */
  leadText: text('lead_text'),
  answerText: text('answer_text'),
  answeredAt: timestamp('answered_at'),
  shownAt: timestamp('shown_at'),
  emailedAt: timestamp('emailed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userStateIdx: index('question_groups_user_state_idx').on(table.userId, table.state),
}));

/** One agent question in a group. A question belongs to at most one group. */
export const questionGroupMembers = pgTable('question_group_members', {
  questionId: text('question_id').primaryKey(),
  groupId: text('group_id').notNull().references(() => questionGroups.id, { onDelete: 'cascade' }),
  intentId: text('intent_id').notNull(),
  scope: text('scope').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  groupIdx: index('question_group_members_group_idx').on(table.groupId),
}));

/**
 * What one agent may spend for its owner. The budget belongs to the agent
 * that takes the turns: an external negotiator has its own, and a hosted seat
 * spends on the system negotiator's row for that owner. A missing row means
 * the platform's default.
 */
export const agentBudgets = pgTable('agent_budgets', {
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /**
   * The agent this budget belongs to: an external agent's id, or the system
   * negotiator's well-known id for a hosted seat. Not a foreign key, because
   * the system negotiator's row is seeded rather than migrated, and a charge
   * must never depend on it existing.
   */
  agentId: text('agent_id').notNull(),
  /** The hard monthly cap, in US cents. */
  monthlyCents: integer('monthly_cents').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.ownerId, table.agentId] }),
}));

/**
 * One charge: an agent accepted for its owner, and the negotiation settled as
 * agreed. Written in the accept's own transaction, so a charge exists exactly
 * when the agreement does. One per owner and opportunity.
 */
export const agentSpend = pgTable('agent_spend', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  /** The owner the agent spent for. */
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The agent that accepted and whose budget paid; see `agentBudgets.agentId`. */
  agentId: text('agent_id').notNull(),
  opportunityId: text('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  /** The intent the accepting seat stood on; null for an identity seat. */
  intentId: text('intent_id').references(() => intents.id, { onDelete: 'set null' }),
  amountCents: integer('amount_cents').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  userOpportunityIdx: uniqueIndex('agent_spend_user_opportunity_idx').on(table.userId, table.opportunityId),
  agentCreatedIdx: index('agent_spend_user_agent_created_idx').on(table.userId, table.agentId, table.createdAt),
}));

/**
 * One model call and what it cost Index, as OpenRouter billed it. Written by
 * the API and the hosted agents for every call they make, so spend can be
 * read per owner, operation and caller. No foreign keys: a call outlives the
 * owner it ran for, and nothing joins through this table to change data.
 */
export const llmCalls = pgTable('llm_calls', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  /** Who made the call: the caller's `X-Title` (e.g. "Index Hosted Agent"), or `protocol/<agent>`. */
  caller: text('caller').notNull(),
  /** The owner the call ran for, when the caller said. */
  userId: text('user_id'),
  /** The intent (or scope) the call ran for, when the caller said. */
  intentId: text('intent_id'),
  /** The operation, e.g. `wake`, `negotiate`, `turn`. */
  op: text('op'),
  /** The model that answered. */
  model: text('model'),
  inputTokens: integer('input_tokens'),
  cachedTokens: integer('cached_tokens'),
  outputTokens: integer('output_tokens'),
  /** In US dollars. */
  costUsd: doublePrecision('cost_usd'),
  durationMs: integer('duration_ms').notNull(),
  /** Set when the call failed. */
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  createdIdx: index('llm_calls_created_idx').on(table.createdAt),
  userCreatedIdx: index('llm_calls_user_created_idx').on(table.userId, table.createdAt),
}));

export type QuestionGroup = typeof questionGroups.$inferSelect;
export type QuestionGroupMember = typeof questionGroupMembers.$inferSelect;

export * from './conversation.schema';
