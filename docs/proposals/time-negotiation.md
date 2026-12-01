# Privacy-preserving agent-to-agent time negotiation

This is a work-in-progress design discussion, not a decision. It proposes a privacy-preserving way for agents to negotiate a meeting time after an Index opportunity has been accepted. The proposed direction is marked as such, with tradeoffs left open for discussion.

This document follows the same five-part structure as the supporting [FigJam board](https://www.figma.com/board/L6q83cu7qJjJSnON0hST5t): context, core workflows, data model, systems diagram, and API. UI for Integrations is in a supporting [Figma file](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=33-2): [desktop settings](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=33-2), [mobile](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=39-2), and a [nomenclature diagram](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=44-2).

Implementation of Integrations is tracked in [CHAP-967](https://linear.app/chapters/issue/CHAP-967/index-integrations-plugins-connectors-and-connections), with four layer cards: [data model](https://linear.app/chapters/issue/CHAP-980/integrations-data-model) (CHAP-980), [API](https://linear.app/chapters/issue/CHAP-981/integrations-api) (CHAP-981), [UI](https://linear.app/chapters/issue/CHAP-982/integrations-ui) (CHAP-982), and [OAuth](https://linear.app/chapters/issue/CHAP-983/integrations-oauth) (CHAP-983).

## 1. Context

Index already covers intents, discovery, agent-to-agent negotiation of fit, and a double opt-in opportunity. When both humans accept, the protocol has answered *whether* these two people should talk. What happens next, today, is logistics in a chat — usually a booking link.

That is a seam, not a failure. The current negotiator is explicit that fit negotiation is not supposed to arrange anything. From `packages/agent/src/negotiate.ts`:

> Nothing is being arranged: scheduling beyond rough availability, locations more precise than a required city or district, prices, addresses and project specifics are for the two of them once they are talking.

The protocol prompt is consistent with that. From `packages/protocol/src/protocol/protocol.prompt.ts`:

> An intent describes a goal, not qualifications, resources, availability, or authority.

The gap is therefore narrow and well-bounded: after both people have committed to an opportunity, how do they reach an agreed time without turning Index into a calendar product, without dumping calendars into the intent graph, and without forcing everyone onto one booking tool?

The [Primitive Map](https://indexnetwork.github.io/primitives/) (source: [indexnetwork/primitives](https://github.com/indexnetwork/primitives)) is a useful vocabulary here. It treats calendars, like CRMs and messaging apps, as products shaped by historical software boundaries, not as fundamental coordination primitives. There is no Availability primitive on the map, and this proposal does not invent one. Time negotiation composes existing primitives:

- An **Opportunity** is already there: matched mutual intents, with **Consent** when both humans commit.
- **Workflow 1** (connect availability) uses **Delegation** and **Consent**. The calendar itself is a source of facts, not a primitive.
- **Workflow 2** (optional preferences) uses **Preference**, plus limits on Delegation.
- **Workflow 3** (confirm a time) produces an **Agreement** and each side's **Commitment**.
- **Workflow 4** and **Workflow 5** are **Negotiation** of time, under Delegation. Workflow 4 keeps Index furthest from the calendar.

Index should remain the intent graph and the opportunity graph. Scheduling is a later Negotiation that leads to an Agreement, not a reason to start storing calendars.

```mermaid
flowchart LR
  subgraph today ["Index already does this: whether two people should meet"]
    Intent --> Discovery --> FitNegotiation["Negotiation of fit"] --> Opportunity --> DoubleOptIn["Both humans commit"]
  end
  DoubleOptIn --> TimeNegotiation["Time negotiation: when they meet"]
```

## 2. Core workflows

Five workflows, in order. Workflows 3, 4, and 5 end at "Confirm a time" unless the path is fully automatic.

### Workflow 1 — Connect availability

A profile-level setup under **Integrations** (Settings › access), separate from intents. An intent describes a goal, not availability. The user adds a plugin, then connects an account on one of that plugin's connectors. Naming is in section 3.

Connectors declare a **capabilities** array. A connector can hold several capabilities, starting with `availability`. A plugin's capabilities are the union of its connectors'. Google Calendar's free/busy connector has `availability`. Calendly and Cal.com connectors have `availability` and `booking_link`. Suggesting times picks enabled connections by capability, not by a hard-coded plugin list. Routes can filter by one or more capabilities (`?capability=availability,booking_link`, matching any by default).

Future custom MCP servers (no add flow yet) declare capabilities in `custom_manifest`. Each capability maps to a tool that satisfies an Index-defined contract, validated when the server is added.

Only connection config is stored, never availability data. Availability is fetched live just to suggest times.

The primitives here are Delegation (limited authority to read the person's time) and Consent (what level of detail is shared). Calendars are the source of facts, not primitives.

### Workflow 2 — Availability preferences (optional)

Standing rules that can exist with or without a connection: hours, days, meeting length, buffers, in-person vs remote, and how much autonomy the negotiator has. The primitives are Preference, plus limits on Delegation.

### Workflow 3 — Time Confirmation

UI label: "Confirm a time." On the accepted opportunity, Index shows a short list of times. Each person can pick one, suggest others, or decline. When both confirm, that produces an Agreement plus each side's Commitment. Workflow 4 and Workflow 5 end here unless the path is fully automatic.

A full calendar should not be sent to Index or to the other party. A reasonable starting point is that each side shares only a small candidate set of slots; only the intersection is shown. The human still confirms before any provider writes an event.

### Workflow 4 — Personal agent negotiates

The owner's agent (Grok Bot, Hermes, Dot, and others) takes turns over MCP and checks the calendar its own way. Index only relays the turns and records the outcome. This is Negotiation under Delegation. Index sees the least.

Not everyone has a personal agent, and those agents do not share a runtime. Confirmation can still be shown in Index so the UX stays recognizable.

### Workflow 5 — Index negotiates

Index's negotiator uses Workflow 1 and Workflow 2, and reuses the existing propose / counter / accept / decline pattern on `negotiation_turns`. This is the default when there is no personal agent.

This is where the **in-model vs separate-layer** choice matters most:

- **In-model:** add a scheduling phase on the existing negotiation. Reuse `negotiation_turns` with a structured slot payload.
- **Separate layer:** the accepted opportunity hands off to a scheduling session. Fit tables stay fit-only. The scheduling layer holds `scheduling_sessions` and `slot_proposals`. Index stores a session pointer plus the confirmed Agreement.

**Proposed direction:** architect the separate layer, and reuse the turn pattern there. Prefer Workflow 4 when both people have a personal agent. Use Workflow 5 (a thin negotiator plus provider adapters) when someone does not. Do not put availability windows onto `intents`. The tradeoffs are in section 3 and remain open for discussion.

A separate layer is looser coupling, a better fit for not becoming a calendar product, and easier to federate: a self-hosted Index can invoke local providers, and Index need not see raw calendars. The cost is a new session and a handoff contract, and the UX has to be designed across Index and providers. Extending the existing model reuses the turn log, the hosted negotiator, and the opportunity inbox, but calendar-like data would sit next to intents in the same Postgres, which is harder to federate and a weaker privacy boundary.

### Notifications

Paths used across the workflows:

- To the human — email today, then in-app or push (Workflows 1–5, especially Workflow 3).
- Index to the agent — a webhook or callback URL, or the agent polling over MCP (Workflow 4).
- Agent-to-agent turns (Workflow 4).
- Human to agent (Workflows 3 and 4).
- Timeouts and reminders when one side goes quiet (Workflows 3, 4, and 5).

### Exceptions and scope

In scope as cross-cutting exceptions: reschedule or cancel after confirmation, and the case where one side is unresponsive.

Out of scope for a first version: **group scheduling**. A separate scheduling layer is meant to leave room for it later, without stretching the bilateral fit-negotiation log.

## 3. Data model

Current tables and fields are from `services/api/src/schemas/database.schema.ts` and `services/api/src/schemas/conversation.schema.ts`. There are no calendar or availability tables today, which is consistent with the comments in `negotiate.ts` and `protocol.prompt.ts`.

`opportunities` has no foreign key to intents. The matched intents live on `negotiations.initiator_intent_id` and `negotiations.responder_intent_id`. `conversation_participants.participant_id` and `messages.sender_id` are not formal foreign keys in the schema. Some user-auth and intent-embedding columns are omitted here.

### Integrations and naming

The hierarchy below was agreed on November 30, 2026. Visual references: the [nomenclature diagram](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=44-2), [Integrations settings](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=33-2) for desktop, and [mobile](https://www.figma.com/design/yFKB5dk9KgS4OWuD2k1DSC?node-id=39-2).

- **Integrations.** The settings section (Settings › access) and the page that hold everything Index can connect to.
- **Plugin.** What you add. The first plugins are Google Calendar, Calendly, and Cal.com, plus a development-only Dev Test Calendar. Each Google product is its own plugin. A "by Google" publisher label can group them in the UI. Gmail or Google Contacts would be separate plugins later, not connectors under a Google plugin.
- **Connector.** A service a plugin offers. Connectors declare a capabilities array (a connector can hold several, starting with `availability`). Google Calendar has one connector for now: free/busy availability. A plugin can have many connectors. A plugin's capabilities are the union across its connectors.
- **Connection.** A user's signed-in account on a connector, for example you@gmail.com with availability on. One connection per Google account. A connector can have many connections (two Google accounts, for example).

Actions: **add plugins**, **connect**, and **remove plugin** (which removes the plugin and its connections).

This matches emerging industry usage: Claude and Grok use "connectors"; Cursor and OpenAI use "plugins." MCP servers are the technical layer under connectors. Skills and tools may ride in plugins later; they are not shown in the UI yet.

```mermaid
flowchart TD
  Integrations --> Plugin
  Plugin --> Connector
  Connector --> Connection
```

Worked example: the user adds the Google Calendar plugin, connects its free/busy availability connector as you@gmail.com, and can add a second connection for another Google account. Calendly and Cal.com are separate plugins, with connectors that advertise `availability` and `booking_link`.

### Plugin catalog (in code, not a table)

There is no plugins catalog table. Each plugin is a code manifest keyed by slug: `google-calendar`, `calendly`, `cal-com`, and a dev-only `dev-test-calendar`. An `ENABLED_PLUGINS` env allowlist controls which manifests are shown. Unset, empty, `*`, or `all` means every registered catalog slug. Dev-only plugins are hidden in production unless they are explicitly listed.

A manifest carries slug, name, publisher, description, icon, version, tags, and connectors. Each connector has an id, a `kind` (`readable_calendar` | `booking_link`), scopes, and a `capabilities` array (starting with `availability`; `booking_link` is also used for scheduling links). Only connection config is stored in the tables below, never availability data.

Future custom MCP plugins are not catalog slugs. They would use generated slugs such as `mcp-a1b2c3`, with `user_plugins.source = 'custom'` and capabilities declared in `custom_manifest`. There is no add flow for those yet. Each declared capability would map to a tool that satisfies an Index-defined contract, validated when the server is added.

### Existing tables (relevant subset)

- `users` — `id` (PK); `email`, `name`, `timezone`, `intro`, `location`, `created_at`
- `intents` — `id` (PK); `user_id` (FK → `users.id`); `payload`, `summary`, `status`, `source_type`, `is_private`, `archived_at`
- `opportunities` — `id` (PK); `status`, `confidence`, `actors`, `detection`, `interpretation`, `context`, `metadata`, `expires_at`, `created_at`, `updated_at`
- `opportunity_events` — `id` (PK); `opportunity_id` (FK → `opportunities.id`); `type`; `actor_user_id` (FK → `users.id`); `at`, `data`
- `negotiations` — `id` (PK); `pair_key`; `opportunity_id` (FK → `opportunities.id`); `initiator_user_id`, `responder_user_id`, `awaiting_user_id` (FK → `users.id`); `initiator_intent_id`, `responder_intent_id` (FK → `intents.id`); `outcome`, `settled_at`, `created_at`, `updated_at`
- `negotiation_turns` — `id` (PK); `negotiation_id` (FK → `negotiations.id`); `turn_index`; `seat_user_id` (FK → `users.id`); `action`, `message`, `client_turn_id`, `created_at`
- `agents` — `id` (PK); `owner_id` (FK → `users.id`); `name`, `type`, `status`, `runtime_kind`, `handle_negotiations`, `notify_on_opportunity`
- `agent_sessions` — composite PK `user_id` + `intent_id` (both also FKs → `users.id` and `intents.id`); `conversation_id` (FK → `conversations.id`); `state`, `revision`, `lease_token`, `lease_expires_at`
- `conversations` — `id` (PK); `dm_pair`, `last_message_at`, `created_at`, `updated_at`
- `conversation_participants` — composite PK `conversation_id` + `participant_id`; `conversation_id` (FK → `conversations.id`); `participant_type`, `joined_at`, `hidden_at`, `last_read_at`
- `conversation_sessions` — `id` (PK); `conversation_id` (FK → `conversations.id`); `started_at`, `last_message_at`, `created_at`
- `messages` — `id` (PK); `conversation_id` (FK → `conversations.id`); `session_id` (FK → `conversation_sessions.id`); `sender_id`, `role`, `parts`, `metadata`, `extensions`, `created_at`
- `conversation_metadata` — `conversation_id` is PK and FK → `conversations.id`; `metadata`, `created_at`, `updated_at`

### Proposed tables

`availability_connections` is gone. The two Integrations tables replace it. Credentials are encrypted at rest with AES-256-GCM (`CALENDAR_TOKEN_ENCRYPTION_KEY`). Index conventions still apply: text UUID `id`, `user_id` FK to `users` with cascade, timestamps.

- `user_plugins` — which plugins the user has added, for Workflow 1. `id` (PK); `user_id` (FK → `users.id`); `plugin_slug`; `source` (`catalog` | `custom`, default `catalog`); `custom_manifest` (jsonb, for future custom MCP servers); `settings` (jsonb); `enabled` (boolean, default `true`); `added_at`; `updated_at`. Unique on (`user_id`, `plugin_slug`). Catalog slugs are validated against the registry. Disabled plugins keep their connections and are not used for suggesting times.
- `user_plugin_connections` — one signed-in account on a connector, for Workflow 1. `id` (PK); `user_id` (FK → `users.id`); `user_plugin_id` (FK → `user_plugins.id`, so removing a plugin removes its connections); `connector_id`; `provider_account_id` / `account_email`; encrypted credentials; `scopes`; `settings` (jsonb, e.g. availability on); `status` (`pending` | `active` | `needs_reauth` | `revoked`); `created_at`; `updated_at`. Unique on (`user_id`, `connector_id`, `provider_account_id`).
- `availability_preferences` — standing rules for Workflow 2 (proposed, not in the Integrations migration). `id` (PK); `user_id` (FK → `users.id`); `hours`, `days`, `meeting_length`, `buffer`, `location_mode`, `autonomy`, `created_at`, `updated_at`
- `time_confirmations` — Workflow 3 "Confirm a time" (proposed). `id` (PK); `opportunity_id` (FK → `opportunities.id`); `slots`; `status` (`pending` | `confirmed` | `declined` | `expired`); `confirmed_start`, `confirmed_end`, `timezone`, `confirmed_by`, `created_at`, `updated_at`

```mermaid
erDiagram
  users ||--o{ user_plugins : adds
  users ||--o{ user_plugin_connections : owns
  user_plugins ||--o{ user_plugin_connections : has

  user_plugins {
    text id PK
    text user_id FK
    text plugin_slug
    text source
    jsonb custom_manifest
    jsonb settings
    boolean enabled
    timestamptz added_at
    timestamptz updated_at
  }

  user_plugin_connections {
    text id PK
    text user_id FK
    text user_plugin_id FK
    text connector_id
    text provider_account_id
    text account_email
    text credentials
    jsonb scopes
    jsonb settings
    text status
    timestamptz created_at
    timestamptz updated_at
  }
```

### Workflow 5 storage options

- **In-model:** reuse `negotiation_turns` (`propose`, `counter`, `accept`, `decline`) with a structured slot payload.
- **Separate layer (proposed direction):** `scheduling_sessions` and `slot_proposals`; fit tables stay fit-only. Index stores a session pointer plus the confirmed Agreement.

## 4. Systems diagram

The systems view on the FigJam board places a scheduling layer next to Index's existing API host, agent runtimes, and data stores. Provider adapters sit at the edge. They are how Workflow 1 and Workflow 5 talk to calendars and booking tools, without those products becoming Index primitives. The scheduling layer reads availability on demand from enabled connections that advertise the needed capability, and never stores it.

```mermaid
flowchart TD
  UI["Web settings UI<br/>Settings / Access: Integrations<br/>Catalog at /settings/integrations"]
  CB["Callback page<br/>/integrations/callback"]
  API["API routes<br/>/api/users/me/plugins<br/>/api/integrations/plugins"]
  MCP["MCP tools"]
  SVC[Integrations service]
  REG["Plugin registry<br/>Code manifests + ENABLED_PLUGINS"]
  ADAPT["Provider adapters"]
  PROV[Provider APIs]
  DB[("user_plugins<br/>user_plugin_connections")]
  ENC["Token encryption<br/>AES-256-GCM"]
  SCHED["Scheduling layer<br/>Picks connections by capability"]

  UI --> API
  MCP --> API
  API --> SVC
  SVC --> REG
  SVC --> ADAPT
  SVC --> DB
  SVC --> ENC
  ADAPT --> PROV
  SCHED --> ADAPT
  SCHED --> DB
  API --> CB
  CB -->|"Return to integrations"| UI
```

**Rollout.** The first mergeable checkpoint shows Google Calendar, Calendly, and Cal.com in the catalog, greyed out (not connectable) until OAuth exists, plus a connectable `dev-test-calendar` plugin for local development (hidden in production unless explicitly listed in `ENABLED_PLUGINS`). Provider OAuth for Google Calendar, Calendly, and Cal.com, the callback page, and the return-to-integrations button are a later pass ([CHAP-983](https://linear.app/chapters/issue/CHAP-983/integrations-oauth)). Other adapters (for example ICS / CalDAV) can fit the same model later.

A conceptual adapter interface, not built:

- `listCandidateSlots({ window, duration, constraints })`
- `proposeSlot` / `respondToSlot`
- `commitSlot` — only after both humans confirm
- `cancelSlot`

Index should not pick a winner among providers or ship its own calendar product.

The scheduling layer is shown in two variants, matching section 2: a scheduling phase on the existing model, or a separate scheduling layer with a handoff. Session pointer and Agreement write back to Index in the separate-layer case. Clients (web app, personal agents over MCP), notifications (email today), and hosted or external agents (including `@indexnetwork/agent`) stay in their current roles.

## 5. API

REST controllers live under `services/api/src/controllers/`, with prefix `/api` (`GLOBAL_PREFIX` in `services/api/src/main.ts`). MCP tools live in `services/api/src/lib/mcp/mcp.tools.ts`.

### Current REST (existing Index)

From `opportunity.controller.ts` (`/api/opportunities`): `GET /`, `POST /`, `POST /pair`, `POST /:id/link-action`, `GET /:id`, `PATCH /:id/status`, `POST /:id/start-chat`, `POST /:id/events`, `GET /:id/negotiation`, `POST /:id/negotiation/resume`, `POST /:id/negotiation/turns`.

From `negotiation.controller.ts`: `GET /api/negotiations`.

From `intent.controller.ts`: `POST` and `GET /api/intents/:id/opportunities`, `PATCH /api/intents/:id/opportunities/:opportunityId/status`, `POST /api/intents/:id/opportunities/:opportunityId/start-chat`.

From `conversation.controller.ts`: conversation and message routes, including DMs. From `events.controller.ts`: `GET /api/events/log`, `GET /api/events`.

### Current MCP (existing Index)

`get_my_profile`, `update_my_profile`, `enrich_my_profile`, `list_intents`, `get_intent`, `create_intent`, `update_intent`, `pause_intent`, `resume_intent`, `archive_intent`, `join_network`, `list_opportunities`, `get_opportunity`, `list_negotiations`, `get_negotiation`, `get_intent_conversation`, `principal_send_message`, plus `accept_opportunity` and `reject_opportunity`.

Relevant to opportunities, negotiation, and chat after a match. Profile and intent tools are also registered in the same file.

### Integrations REST

Route names below are the current surface on the Integrations work. Some of this is mid-rename; where a route is not final, it is marked proposed.

**Catalog**

- `GET /api/integrations/plugins?q=&capability=&match=any|all` — available plugins from the registry, filtered by `ENABLED_PLUGINS`. `q` filters by name, publisher, description, and tags. `capability` may be repeated or comma-separated; unknown values are rejected. `match` defaults to `any`. Each plugin includes `connectable` and, when it is not, `reason: oauth_unavailable`.

**Added plugins**

- `GET /api/users/me/plugins?capability=&match=` — the current user's added plugins, with the same capability filter
- `POST /api/users/me/plugins` `{ slug }` — add a catalog plugin
- `PATCH /api/users/me/plugins/:slug` `{ enabled }` — enable or disable
- `DELETE /api/users/me/plugins/:slug` — remove the plugin and, by cascade, its connections
- `POST /api/users/me/plugins/:slug/connections` — start a connect flow. In the first checkpoint this succeeds for `dev-test-calendar` and returns not-available for the greyed-out catalog plugins.

**Connections**

- `GET /api/users/me/plugins/connections` — the current user's connections
- `PATCH /api/users/me/plugins/connections/:id` `{ availability?, name? }` — update connection settings
- `DELETE /api/users/me/plugins/connections/:id` — disconnect one account
- `POST /api/users/me/plugins/connections/:id/test` — probe a connection (dev / diagnostics)

**OAuth (later pass; not the first checkpoint)**

- Proposed: `GET /api/integrations/:slug/callback` exchanges the authorization code, stores encrypted credentials, and redirects to `/integrations/callback?plugin=:slug&status=success|denied|expired|error`. The callback page and a return-to-integrations button are part of the UI layer.
- Proposed: `POST /api/users/me/plugins/connections/:id/reauth` starts re-authorization when `status` is `needs_reauth`.
- Google Calendar currently still has `/api/availability/google/status`, `/start`, and `/callback` on the Integrations branch. Those names are not treated as final; the callback should move to the per-slug integrations callback above.
- Env vars, once that pass lands: `GOOGLE_CALENDAR_CLIENT_ID` / `GOOGLE_CALENDAR_CLIENT_SECRET` (scope `https://www.googleapis.com/auth/calendar.freebusy`); `CALENDLY_CLIENT_ID` / `CALENDLY_CLIENT_SECRET`; `CALCOM_CLIENT_ID` / `CALCOM_CLIENT_SECRET`. A plugin is connectable only when its flow is implemented and its credentials are configured.

**MCP**

- Current: `list_connections`, `disconnect_connection`, `get_my_availability`. `connect_calendar` is gone. Availability is read on demand and is not stored.
- Proposed, to match the REST surface: `list_plugins`, `add_plugin`, `update_plugin`, `remove_plugin`, `connect`, `update_connection`.

### Confirm a time (Workflow 3) — proposed

- REST: `GET /api/opportunities/:id/times`, `POST /api/opportunities/:id/confirm`, `POST /api/opportunities/:id/suggest`, `POST /api/opportunities/:id/decline`
- MCP: `list_proposed_times`, `confirm_time`, `suggest_times`, `decline_times`

### Negotiation (Workflow 4–5) — proposed

- Workflow 4 MCP: `propose_times`, `respond`, `confirm`. REST: `POST /api/agents/me/callback` (webhook URL).
- Workflow 5 reuses `POST /api/opportunities/:id/negotiation/turns`. In-model: slot payload on those turns. Separate layer: `POST /api/opportunities/:id/schedule`, plus `/propose`, `/respond`, `/confirm`.
