/**
 * DRAFT schema for outbound user webhooks.
 *
 * Not imported by `database.schema.ts` and not listed in `drizzle.config.ts`,
 * so `drizzle-kit generate` will not emit a migration from this file. The API
 * type-check still compiles it. Promotion into `database.schema.ts` plus a
 * numbered migration is a follow-up; do not apply these tables until then.
 */
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm/relations';
import { sql } from 'drizzle-orm/sql';

import { users } from './database.schema';

function prefixedId(prefix: string): () => string {
  return () => `${prefix}${crypto.randomUUID()}`;
}

export const webhookEndpointStatuses = ['pending_verification', 'active', 'paused', 'disabled'] as const;
export type WebhookEndpointStatus = (typeof webhookEndpointStatuses)[number];

export const webhookEndpointPauseReasons = ['manual', 'auto_failures'] as const;
export type WebhookEndpointPauseReason = (typeof webhookEndpointPauseReasons)[number];

/** Whether Index generated the signing secret or the user pasted one. */
export const webhookEndpointSecretSources = ['generated', 'provided'] as const;
export type WebhookEndpointSecretSource = (typeof webhookEndpointSecretSources)[number];

export const webhookDeliveryStatuses = ['pending', 'succeeded', 'failed', 'exhausted', 'cancelled'] as const;
export type WebhookDeliveryStatus = (typeof webhookDeliveryStatuses)[number];

/**
 * A user-owned HTTPS callback. Soft-deleted via `deleted_at`.
 *
 * `event_types` is an explicit list (patterns such as `intent.*` allowed).
 * There is no `*` default. Created as `pending_verification` until the
 * challenge handshake succeeds (`verified_at`). `secret_source` is
 * `generated` (Index minted `whsec_…`) or `provided` (user pasted one).
 */
export const webhookEndpoints = pgTable('webhook_endpoints', {
  id: text('id').primaryKey().$defaultFn(prefixedId('we_')),
  userId: text('user_id').notNull().references(() => users.id),
  createdBy: text('created_by').notNull().references(() => users.id),
  url: text('url').notNull(),
  description: text('description'),
  eventTypes: text('event_types').array().notNull(),
  secretEncrypted: text('secret_encrypted').notNull(),
  secretSource: text('secret_source').$type<WebhookEndpointSecretSource>().notNull().default('generated'),
  previousSecretEncrypted: text('previous_secret_encrypted'),
  previousSecretExpiresAt: timestamp('previous_secret_expires_at', { withTimezone: true }),
  status: text('status').$type<WebhookEndpointStatus>().notNull().default('pending_verification'),
  pauseReason: text('pause_reason').$type<WebhookEndpointPauseReason>(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('webhook_endpoints_user_id_idx').on(table.userId),
  check('webhook_endpoints_id_prefix', sql`starts_with(${table.id}, 'we_')`),
  check('webhook_endpoints_url_nonblank', sql`char_length(btrim(${table.url})) > 0`),
  check('webhook_endpoints_event_types_nonempty', sql`cardinality(${table.eventTypes}) >= 1`),
  check(
    'webhook_endpoints_status',
    sql`${table.status} in ('pending_verification', 'active', 'paused', 'disabled')`,
  ),
  check(
    'webhook_endpoints_pause_reason',
    sql`(
      (${table.status} = 'paused' AND ${table.pauseReason} in ('manual', 'auto_failures'))
      OR (${table.status} <> 'paused' AND ${table.pauseReason} is null)
    )`,
  ),
  check(
    'webhook_endpoints_secret_source',
    sql`${table.secretSource} in ('generated', 'provided')`,
  ),
  check('webhook_endpoints_failures_nonnegative', sql`${table.consecutiveFailures} >= 0`),
]);

/**
 * Canonical event, stored once. `id` is sent as the `webhook-id` header;
 * replay keeps the same id. `type` is free-form until a catalog exists.
 * `source_key` is the insert-time idempotency key (for example a Redis
 * stream entry id).
 */
export const webhookEvents = pgTable('webhook_events', {
  id: text('id').primaryKey().$defaultFn(prefixedId('evt_')),
  userId: text('user_id').notNull().references(() => users.id),
  type: text('type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  sourceKey: text('source_key').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('webhook_events_source_key_idx').on(table.sourceKey),
  index('webhook_events_user_id_created_at_idx').on(table.userId, table.createdAt),
  check('webhook_events_id_prefix', sql`starts_with(${table.id}, 'evt_')`),
]);

/**
 * One delivery per (event, endpoint). The worker claims `pending` rows
 * whose `next_attempt_at` is due.
 */
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: text('id').primaryKey().$defaultFn(prefixedId('whd_')),
  eventId: text('event_id').notNull().references(() => webhookEvents.id),
  endpointId: text('endpoint_id').notNull().references(() => webhookEndpoints.id),
  status: text('status').$type<WebhookDeliveryStatus>().notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastResponseStatus: integer('last_response_status'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('webhook_deliveries_event_endpoint_idx').on(table.eventId, table.endpointId),
  index('webhook_deliveries_status_next_attempt_at_idx').on(table.status, table.nextAttemptAt),
  index('webhook_deliveries_endpoint_id_created_at_idx').on(table.endpointId, table.createdAt),
  check('webhook_deliveries_id_prefix', sql`starts_with(${table.id}, 'whd_')`),
  check(
    'webhook_deliveries_status',
    sql`${table.status} in ('pending', 'succeeded', 'failed', 'exhausted', 'cancelled')`,
  ),
  check('webhook_deliveries_attempt_count_nonnegative', sql`${table.attemptCount} >= 0`),
]);

/**
 * HTTP attempt log for a delivery. Unique `(delivery_id, attempt_number)`.
 * Prunable independently of events and deliveries.
 */
export const webhookDeliveryAttempts = pgTable('webhook_delivery_attempts', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  deliveryId: text('delivery_id').notNull().references(() => webhookDeliveries.id, { onDelete: 'cascade' }),
  attemptNumber: integer('attempt_number').notNull(),
  responseStatus: integer('response_status'),
  responseBodySnippet: text('response_body_snippet'),
  error: text('error'),
  durationMs: integer('duration_ms'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('webhook_delivery_attempts_delivery_attempt_idx').on(
    table.deliveryId,
    table.attemptNumber,
  ),
  check('webhook_delivery_attempts_attempt_number_positive', sql`${table.attemptNumber} >= 1`),
]);

export const webhookEndpointsRelations = relations(webhookEndpoints, ({ one, many }) => ({
  user: one(users, {
    fields: [webhookEndpoints.userId],
    references: [users.id],
    relationName: 'webhook_endpoints_user',
  }),
  createdByUser: one(users, {
    fields: [webhookEndpoints.createdBy],
    references: [users.id],
    relationName: 'webhook_endpoints_created_by',
  }),
  deliveries: many(webhookDeliveries),
}));

export const webhookEventsRelations = relations(webhookEvents, ({ one, many }) => ({
  user: one(users, {
    fields: [webhookEvents.userId],
    references: [users.id],
  }),
  deliveries: many(webhookDeliveries),
}));

export const webhookDeliveriesRelations = relations(webhookDeliveries, ({ one, many }) => ({
  event: one(webhookEvents, {
    fields: [webhookDeliveries.eventId],
    references: [webhookEvents.id],
  }),
  endpoint: one(webhookEndpoints, {
    fields: [webhookDeliveries.endpointId],
    references: [webhookEndpoints.id],
  }),
  attempts: many(webhookDeliveryAttempts),
}));

export const webhookDeliveryAttemptsRelations = relations(webhookDeliveryAttempts, ({ one }) => ({
  delivery: one(webhookDeliveries, {
    fields: [webhookDeliveryAttempts.deliveryId],
    references: [webhookDeliveries.id],
  }),
}));

export type WebhookEndpoint = typeof webhookEndpoints.$inferSelect;
export type NewWebhookEndpoint = typeof webhookEndpoints.$inferInsert;
export type WebhookEvent = typeof webhookEvents.$inferSelect;
export type NewWebhookEvent = typeof webhookEvents.$inferInsert;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type NewWebhookDelivery = typeof webhookDeliveries.$inferInsert;
export type WebhookDeliveryAttempt = typeof webhookDeliveryAttempts.$inferSelect;
export type NewWebhookDeliveryAttempt = typeof webhookDeliveryAttempts.$inferInsert;
