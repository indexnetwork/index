---
title: "Outbound user webhooks"
type: design
tags: [webhooks, events, agents, delivery]
created: 2026-12-02
updated: 2026-12-02
status: draft
---

# Outbound user webhooks

> **Proposal.** This document and the companion draft Drizzle schema are for agreeing on the data model before anything ships. There is no migration, worker, API, or UI in this change.

## Motivation

Agents and services increasingly have their own URL endpoints. Instead of polling on a schedule, they act the moment an event reaches them.

Outbound webhooks let an Index user point Index events at their own agent, or at any service they run. That turns Index into a source of real-time signals for other agents and opens the door to agent-to-agent (A2A) communication.

The receiving end will often be someone's agent.

## Problem

Index already emits domain events, but nothing lets a user receive them durably at a URL they control.

- Events are published to a per-user Redis stream (`services/api/src/lib/user-events.ts`) that SSE and MCP consume.
- MCP `events/subscribe` can POST a subset of those events to a callback URL, but the subscription lives in Redis, expires with the stream (about 7 days), and is tied to an MCP credential.
- There is no user-managed endpoint, no delivery log, no replay, and no secret rotation. An agent that wants Index events today has to poll the REST API or hold an open SSE or MCP connection.

## Desired outcomes

- A user can register HTTPS endpoints and choose which event types each one receives.
- Every event is signed, so receivers can verify it came from Index.
- Each event is stored once and fanned out to every matching endpoint.
- Failed deliveries retry with backoff, and every attempt is visible in a delivery log.
- Users can replay any delivery, and receivers can dedupe on a stable event id.
- Secrets can be rotated without breaking receivers that are mid-switch.
- An endpoint that keeps failing pauses itself until the user fixes and resumes it.

## Core workflows / user stories

As a user, I can:

1. **Create an endpoint** by entering an HTTPS URL and picking the event types it should receive (an explicit list; patterns such as `intent.*` are allowed, and there is no `*` default). I can paste in my agent's existing signing secret, or let Index generate one and see it once. The endpoint starts as `pending_verification` and does not receive domain events yet.
2. **Validate the endpoint.** Index sends a challenge to the URL, and the endpoint only starts receiving events once my receiver echoes it back. If my receiver can't echo, a `2xx` response to the signed test event is enough. I can retry validation without recreating the endpoint.
3. **Send a test event** whenever I want and see the status code, response, and latency in the delivery log.
4. **Receive events** as signed JSON POSTs the moment they happen. The body is a pointer (what happened, plus ids); I fetch full details through the API or MCP.
5. **Manage my endpoints:** list and view them (secrets are never returned), edit the URL, description, or event types, pause and resume them, and remove them. Changing the URL sends the endpoint back through validation. Manual pause (`pause_reason = manual`) is distinct from auto-pause (`pause_reason = auto_failures`). Soft-delete sets `deleted_at`, cancels pending deliveries, and keeps the log.
6. **Inspect the delivery log** for each endpoint, including attempts, response codes, and errors.
7. **Replay a delivery** after fixing my receiver. The replay carries the same event id, so my receiver can dedupe it.
8. **Rotate the signing secret.** I can let Index issue a new one (shown once) or paste in a new secret. The old one keeps working for a short overlap window.
9. **Recover from an auto-pause.** If my endpoint fails repeatedly, Index pauses it and tells me why. Once it's fixed, I resume it.

## Assumptions

- **Event types are not decided yet.** The model is event-agnostic. `type` is free-form text, and a catalog in code will validate it later.
- **Endpoints are owned by users in v1.** See the ownership note under Data model.
- **Delivery is at-least-once.** Receivers dedupe on the `webhook-id` header.
- **Events come from the existing per-user Redis stream.** No emit sites change.
- **MCP `events/subscribe` stays as it is.** It retries briefly (1s, then 5s) but keeps no log and has no replay, and its subscriptions expire. This is the durable, user-managed counterpart, not a replacement.
- **Paused endpoints skip events.** New events aren't queued while an endpoint is paused, so resuming doesn't flood the receiver with a backlog. Deliveries that were already `pending` are not POSTed while paused and continue when the endpoint resumes.

## Design principles

The receiving end will often be someone's agent, so the design follows three rules:

- **Event deliveries are thin.** Each delivery tells the agent what happened and where to look, without the full record. See the example below.
- **Every delivery can be verified.** Each request is signed, so the receiver can prove it came from Index and wasn't changed. See the example below.
- **You decide which agents get your events.** The agent owns its URL, but you own the subscription. See the example below.

### What a thin delivery looks like

A thin delivery works like a doorbell, not a package. Say Index finds the user a match. Their agent receives roughly this:

```json
{
  "type": "opportunity.new",
  "data": {
    "opportunityId": "opp_123",
    "intentId": "int_456",
    "url": "https://index.network/o/opp_123"
  }
}
```

It doesn't include the other person's profile, the reason for the match, or the chat. If the agent wants those, it calls Index (for example `get_opportunity` over MCP) with that id and its own access. This has three benefits:

- **It's always current.** If the match changes between when the event fires and when the agent reads it, the agent still sees the latest version, not a stale copy.
- **Less private data floats around.** Webhook payloads get logged and retried, and sometimes land at the wrong URL. If they only carry ids, a leaked payload reveals almost nothing.
- **Access is still checked.** The details only come back through Index, which checks the agent's permissions every time.

The tradeoff is one extra call per event. Index's MCP events already work this way.

### What verifying a delivery looks like

When a user adds an endpoint, they paste in the agent's signing secret, or Index generates one (for example `whsec_…`) and shows it once. Only Index and the user's agent know it. Every delivery then arrives with three headers, following the [Standard Webhooks](https://www.standardwebhooks.com/) spec:

```http
POST /hooks/index HTTP/1.1
content-type: application/json
webhook-id: evt_8f2c…
webhook-timestamp: 1764647400
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=
```

The signature is an HMAC-SHA256 of the id, timestamp, and body, made with the secret. The agent recomputes it with its copy of the secret and checks that it matches. Most languages already have a library for this:

```ts
import { Webhook } from "standardwebhooks";

const wh = new Webhook(process.env.INDEX_WEBHOOK_SECRET);
const event = wh.verify(rawBody, headers); // throws if the signature or timestamp is bad
```

This protects against three things:

- **Fakes.** Anyone can POST to a public URL, but without the secret they can't produce a valid signature, so the agent ignores them.
- **Tampering.** If even one character of the body changes in transit, the signature no longer matches.
- **Replays.** The timestamp is signed too, so an old request that gets captured and resent is rejected as stale.

When the user rotates the secret, Index signs with both the old and new secrets for a short overlap. An agent that hasn't switched yet keeps working.

### What controlling a subscription looks like

Say your agent runs as a Grok Bot routine. The routine already has its own URL and signing secret. You add it to your Index account:

```http
POST /api/webhook-endpoints
{
  "url": "https://api2.cursor.sh/automations/webhook/<routine-id>",
  "eventTypes": ["opportunity.new"],
  "secret": "<the routine's signing secret>"
}
```

- **Only you can subscribe an agent.** Adding, changing, or removing a subscription needs a signed-in session. An API key can read your subscriptions, but it can't add one, so a leaked key can't send your events somewhere else.
- **You bring the secret, or Index makes one.** If the agent already has a signing secret, as a Grok Bot routine does, you paste it in and Index signs with it. If you leave it out, Index generates one and shows it to you once. Either way it's stored encrypted and never shown again.
- **Index checks the URL before sending real events.** It sends a signed test event first. A receiver that echoes the challenge back is confirmed right away. A receiver that can't echo, like a Grok Bot routine, is confirmed by any `2xx`.
- **You choose what it hears.** It only gets the event types you picked, and you can change them at any time.
- **You can turn it off.** Pausing stops new deliveries. Removing it cancels anything still queued and keeps the delivery log.
- **Moving it means checking it again.** A new URL goes back through the test event before anything real is sent there.

This is the difference from MCP `events/subscribe`, where a connected agent signs itself up with its own callback, and the subscription expires after a few days.

## Data model

Four tables. The draft lives in `services/api/src/schemas/webhooks.draft.schema.ts`.

```text
webhook_endpoints                         -- a user's URL that receives events
  id                          text  PK    -- 'we_…'
  user_id                     text  FK users, not null      -- owner
  created_by                  text  FK users, not null      -- who set it up
  url                         text  not null                -- HTTPS, non-blank
  description                 text
  event_types                 text[] not null               -- ≥ 1, e.g. {'intent.created','opportunity.*'}
  secret_encrypted            text  not null                -- encrypted at rest
  secret_source               text  not null                -- 'generated' | 'provided'
  previous_secret_encrypted   text                          -- valid during rotation
  previous_secret_expires_at  timestamptz
  status                      text  not null default 'pending_verification'
                                    -- pending_verification | active | paused | disabled
  pause_reason                text  -- manual | auto_failures (only when paused)
  verified_at                 timestamptz                   -- last successful handshake
  consecutive_failures        int   not null default 0
  created_at, updated_at      timestamptz
  deleted_at                  timestamptz                   -- soft delete

webhook_events                            -- one row per thing that happened
  id                          text  PK    -- 'evt_…', sent as the webhook-id header
  user_id                     text  FK users, not null
  type                        text  not null                -- free-form until a catalog exists
  payload                     jsonb not null                -- pointer-style
  source_key                  text  not null unique         -- dedupe key, e.g. Redis stream entry id
  occurred_at, created_at     timestamptz

webhook_deliveries                        -- one event going to one endpoint
  id                          text  PK    -- 'whd_…'
  event_id                    text  FK webhook_events
  endpoint_id                 text  FK webhook_endpoints
  status                      text  not null default 'pending'
                                    -- pending | succeeded | failed | exhausted | cancelled
  attempt_count               int   not null default 0
  next_attempt_at             timestamptz                   -- when the worker should try next
  last_attempt_at             timestamptz
  last_response_status        int
  last_error                  text
  created_at, updated_at      timestamptz
  unique (event_id, endpoint_id)

webhook_delivery_attempts                 -- every HTTP try (the delivery log)
  id                          text  PK                      -- unprefixed UUID
  delivery_id                 text  FK webhook_deliveries (on delete cascade)
  attempt_number              int   not null                -- ≥ 1
  response_status             int
  response_body_snippet       text                          -- truncated to ~2 KB
  error                       text
  duration_ms                 int
  created_at                  timestamptz
  unique (delivery_id, attempt_number)
```

```mermaid
erDiagram
  users ||--o{ webhook_endpoints : owns
  users ||--o{ webhook_events : owns
  webhook_events ||--o{ webhook_deliveries : "fans out to"
  webhook_endpoints ||--o{ webhook_deliveries : receives
  webhook_deliveries ||--o{ webhook_delivery_attempts : logs
```

Indexes: `webhook_endpoints (user_id)`; `webhook_events (user_id, created_at)`; `webhook_deliveries (status, next_attempt_at)` for the worker scan; `webhook_deliveries (endpoint_id, created_at)` for an endpoint's log.

**Why it's shaped this way**

- **Events and deliveries are separate.** An event is stored once, and each matching endpoint gets its own delivery row with its own retry state.
- **Idempotency lives in the database.** The unique `source_key` and unique `(event_id, endpoint_id)` make it safe to reprocess the stream.
- **Attempts are their own table.** That gives a full delivery log that can be pruned on a retention schedule without losing a delivery's current state.
- **Statuses are `text` plus a `CHECK`, not `pgEnum`,** so adding a value later doesn't need `ALTER TYPE`. Prefix CHECKs use `starts_with(id, 'we_')` (and the same for `evt_` / `whd_`) because `_` is a LIKE wildcard. `pause_reason` is `manual` or `auto_failures` only when `status = paused`, otherwise null. `secret_source` is `generated` or `provided`.
- **The schema can't create drift.** The draft file isn't imported by `database.schema.ts` or listed in `drizzle.config.ts`, so `drizzle-kit generate` ignores it, but `tsc` still type-checks it.

### Ownership: `user_id` vs `owner_type` / `owner_id`

Endpoints and events are owned through a real `user_id` foreign key rather than a polymorphic `owner_type` / `owner_id` pair.

- **It matches Index today.** Auth is user-scoped, and domain events are already published per user.
- **Real foreign keys keep integrity.** A polymorphic pair can't have a foreign key, so the database can't guarantee the owner exists.
- **It avoids speculative complexity.** A polymorphic owner adds an owner-type branch to every query, for owner types that don't exist yet.
- **There's a clean path to network ownership.** If network-owned webhooks come later, we add a nullable `network_id` foreign key, relax `user_id`, and add `CHECK (num_nonnulls(user_id, network_id) = 1)`.
- **`created_by` is tracked from day one,** so we always know who set up an endpoint, even after ownership broadens.

## API

`/api/webhooks` is already taken by the inbound Resend webhook, so management lives under **`/api/webhook-endpoints`**. None of these routes ship in this PR.

Anything that creates, changes, or reveals a destination or secret requires a signed-in session (`SessionOnlyGuard`), so a leaked API key can't point a user's events at an attacker's URL. Reads also accept an API key.

**Endpoints**

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/webhook-endpoints` | List my endpoints. Secrets are never returned. |
| `POST` | `/api/webhook-endpoints` | Create an endpoint. Takes an optional `secret`; if it's left out, Index generates one and returns it once. Starts validation. |
| `GET` | `/api/webhook-endpoints/:id` | Get one endpoint. |
| `PATCH` | `/api/webhook-endpoints/:id` | Edit the URL, description, or event types. A new URL triggers revalidation. |
| `DELETE` | `/api/webhook-endpoints/:id` | Remove an endpoint (soft delete). Cancels pending deliveries and keeps the log. |

**Lifecycle**

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/webhook-endpoints/:id/verify` | Retry the validation handshake. |
| `POST` | `/api/webhook-endpoints/:id/test` | Send a signed sample event and record the result in the log. |
| `POST` | `/api/webhook-endpoints/:id/pause` | Pause the endpoint (`pause_reason = manual`). |
| `POST` | `/api/webhook-endpoints/:id/resume` | Resume after a manual pause or an auto-pause. |
| `POST` | `/api/webhook-endpoints/:id/rotate` | Issue a new secret, or accept a pasted one. The old one stays valid until it expires. |

**Deliveries**

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/webhook-endpoints/:id/deliveries` | The delivery log for an endpoint. |
| `GET` | `/api/webhook-endpoints/:id/deliveries/:deliveryId` | One delivery with all its attempts. |
| `POST` | `/api/webhook-endpoints/:id/deliveries/:deliveryId/replay` | Send it again with the same event id. |

## System design

```mermaid
flowchart LR
  subgraph API["services/api"]
    E["Domain code<br/>(intents, opportunities, …)"] -->|publish after commit| S[("Redis stream<br/>events:user:{id}")]
    M["Management API<br/>/api/webhook-endpoints"]
  end

  S --> SSE["SSE / MCP dispatcher<br/>(unchanged)"]
  S -->|consumer group| F["Fan-out consumer"]

  F -->|"one transaction:<br/>insert event + deliveries<br/>for active endpoints"| DB[("Postgres<br/>webhook_* tables")]
  M <--> DB

  W["Delivery worker<br/>FOR UPDATE SKIP LOCKED"] -->|claim due deliveries| DB
  W -->|"signed POST<br/>(Standard Webhooks)"| R["User's endpoint<br/>(agent or service)"]
  R -->|2xx / error| W
  W -->|"write attempt,<br/>schedule retry or auto-pause"| DB
```

1. **Emit.** Domain code keeps publishing to the per-user Redis stream exactly as it does today.
2. **Fan out.** A new consumer group reads the stream. In one transaction, it inserts the event (keyed on the stream entry id) and one delivery per active, matching endpoint (`deleted_at` is null). Then it acks the entry. `pending_verification`, `paused`, and `disabled` are skipped, not queued.
3. **Deliver.** A worker claims due deliveries with `FOR UPDATE SKIP LOCKED`, so several replicas can run safely. It signs each request and POSTs it. It does not POST while the endpoint is paused; already-`pending` rows wait and continue on resume.
4. **Record.** Every attempt is written to the log. A success resets the endpoint's failure count. A failure schedules a retry with exponential backoff and jitter, and once retries run out the delivery is marked `exhausted`.
5. **Protect.** Repeated consecutive failures auto-pause the endpoint (`pause_reason = auto_failures`). The SSRF check (`assertPublicHttpsUrl`) runs before every request, and redirects aren't followed. Soft-delete sets `deleted_at` and marks remaining `pending` deliveries `cancelled`.

**Other details**

- **Payload envelope.** The POST body is JSON: `type` plus a pointer-style `data` object (ids and enough copy to act, not a dump of the source record). The durable event id goes in the `webhook-id` header, not as a new id per attempt. Catalog mapping from stream frames to webhook types is later work.
- **Signing.** HMAC-SHA256 over `id.timestamp.body`, sent in `webhook-id`, `webhook-timestamp`, and `webhook-signature` headers, reusing `signWebhook` / `postWebhook` in `lib/webhook.ts`. During rotation, both secrets sign each request. Secrets are `whsec_` material (generated or pasted), stored encrypted. `secret_source` records which.
- **Validation.** This is the same challenge handshake MCP `events/subscribe` already uses (`lib/mcp/mcp.events.ts` `verifyCallback`): a signed `{ type: "verification", challenge }` POST, and the receiver echoes `{ challenge }`. The echo is preferred, but a `2xx` to the signed test event also counts, for receivers that can't echo (such as a Grok Bot routine). It runs on create, on URL change, and on demand. It is not written as a domain delivery.
- **Retry schedule (draft).** Start near the MCP dispatcher's brief delays (1s, then 5s), then exponential backoff with jitter until the delivery is `exhausted`. Exact steps, cap, and the consecutive-failure count that auto-pauses are still open.
- **Retention.** Stored events outlive the roughly 7-day Redis stream, so replay keeps working. Attempt rows can be pruned on a schedule.

MCP `events/subscribe` is unchanged. Stream frame names and webhook `event_types` need not be 1:1; the future catalog maps them.

## Open questions

- Which stream events become the first public webhook types, and whether event type patterns should be prefix-only (`intent.*`) or a small glob.
- Where the secret encryption key lives, and how long the rotation overlap window should be.
- The exact retry schedule, the auto-pause threshold, and how long to keep attempt rows.
- Whether the worker runs in an existing process or gets its own.
- Whether endpoints are managed only from settings, or also through MCP.
- Whether a `2xx`-only check is strong enough, or should be limited to known agent hosts.
- Whether MCP `events/subscribe` should later move onto `webhook_endpoints`, so there's one delivery pipeline.

## Next PRs

1. **Migration.** Move the tables into `database.schema.ts` and add the numbered SQL migration.
2. **Delivery pipeline.** The fan-out consumer and delivery worker, with retries and auto-pause.
3. **Management API.** The routes above.
4. **Settings UI.** Webhooks under Settings.
