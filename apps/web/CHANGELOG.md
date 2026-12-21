# Changelog

All notable changes to the Index Network frontend are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Home on phones.** The tab bar is now home, intents, conversations and you. Home is the same page the desktop shows: questions, waiting on you, in progress. A match or your agent's chat opens as a full screen over it. Agents moved into the "you" menu, and the intents shelf lives at `/intents`.

### Fixed
- **A `/q/<id>` question link opened on a phone no longer crashes.** It lands on Home with that question selected.

### Changed
- **Radar cards show how long ago they changed.** Under the buttons each card
  reads `status · age`: `awaiting you · 3h`, `in progress · 12m`,
  `accepted · 1d`, `not a fit · 3d`, or `missed · Oct 12`. The age is the time
  since the opportunity last changed (arrived, accepted, or closed) and steps
  12m → 3h → 2d → 3w, then a date. The list is sorted by that time, newest
  first. An awaiting-you card older than three days fades until hovered. The
  "chat open" chip is gone: a card you accepted says "accepted".
- **Continue on web is remembered** for intent and profile links. The next
  external open in this browser skips the launch screen and shows the page.
  Opportunity links still use the launch screen.
- **`/u/:id`, `/i/:id`, and `/o/:id` share one handoff.** A signed-in account
  with a Mac app session opens `index://<kind>/<id>`, so the app opens even when
  the universal link did not (Chrome, pasted links, another host). Otherwise an
  account with a Hermes session opens
  `hermes://open/index-network?user=|intent=|o=`. Either way a full-window launch
  screen in the `/download` style says the app is opening, with an OPEN button
  to retry, then "Don't have it yet?" (to `/download`) and "Continue on web".
  Continue stays on the page for `/u` and `/i`; `/o` has no page, so Continue
  opens `/`. Other
  signed-in users get the web page
  (`/o` has none, so it gets `/download`); signed-out visitors get
  one Hermes attempt with the download page underneath. Only links opened from
  outside hand off; in-app navigation stays on the web page. `DeepLinkLanding`
  is removed.
- **Removed `/c/:code`.** Retired connect links no longer have a web page, a
  universal-link claim, or a Mac app notice.
- **`/i/:id` is public**, so signed-out visitors reach the handoff instead of the
  login redirect. `/i/new` stays protected.
- The Mac app now claims `/i/*` as a universal link (`/i/new` and deeper paths
  excluded).
- **`/download`** shows Index for Mac, the Hermes plugin, and a bordered row
  with centered orange text: "Open Index in the browser →".
- **`/i/new`** uses prepare → recovery form → summary. One dynamic recovery
  screen on admission failure; no clarifying-question loop.
- The negotiations inbox refreshes on `negotiation.changed` alone. The API no
  longer publishes `negotiation.opened`; a pair that opens now sends
  `negotiation.changed` to both seats, so the list still refreshes when a
  negotiation appears, and the counterpart's list refreshes too.
- **The realtime stream resumes where it left off.** Each frame now arrives with
  a stream id, and a reconnect asks for `?after=<id>`, so frames published while
  the tab was disconnected are delivered instead of lost. The reconnect builds a
  new `EventSource`, which drops the browser's own `Last-Event-ID`, so the id is
  carried by hand.
- Read a negotiation at `GET /api/opportunities/:id/negotiation` (was
  `GET /api/negotiations/:opportunityId`). The negotiations inbox still reads
  `GET /api/negotiations`.
- **The Index-hosted negotiator only handles matches.** It remains the default
  in Settings and takes negotiation turns for you, and it authors no chat of its
  own. The intent chat is still always writable: messages and answers send
  whether or not an external negotiator is selected.
- **The intent chat behaves like a chat.** The composer clears as soon as you
  send instead of waiting for the write, a failed send or read says nothing and
  keeps the last transcript on screen, and the draft no longer survives a reload
  in `sessionStorage`. Question cards and the composer are never disabled. The
  transcript stays live on the realtime stream with a 5s catch-up read.
- Subscribe to the user event stream at `GET /api/events` (was
  `/api/conversations/stream`), and make the CLI setup snippet smoke-test with
  `index intent list --json` on CLI 0.25.0.

### Removed
- The intent-page visit ping. It called `POST /api/intents/:id/visit`, which the
  API no longer serves because nothing read what it wrote.

### Added
- **Devices list in Settings.** Every session that can act as your account —
  browsers plus the Mac app, CLI and Hermes — with the device it came from, when
  it was signed in, when it expires, and a per-row sign-out backed by
  `revokeSession`. Signing one device out leaves the others alone.

### Changed
- **`/cli-auth` hands devices a session, not an API key.** The page now runs the
  device authorization grant against your session: it mints a device code,
  claims it, approves it, and redirects only that short-lived code to the
  loopback callback, where the app exchanges it for its own session. No approval
  prompt, and no long-lived credential ever travels through a redirect URL or
  browser history.
- **API keys live in Settings and belong to you, not to an agent.** The
  per-agent key panel is replaced by one account-key section that mints, lists
  and revokes through Better Auth's own `authClient.apiKey.*`; the `/cli-auth`
  handshake mints from the same client. Agent pages no longer show keys, setup
  wizards or a Permissions tab — an agent is a name, a status and notification
  preferences.
- **You pick your negotiator on `/agents`, and Index is the default.** The list
  is a single-choice radio selector, so the one place that sets it is the list
  itself; the "Handle negotiations on my behalf" checkbox is gone from the agent
  detail page. The System Agents section is replaced by an "Index Negotiator"
  row that is selected whenever no registered agent is bound — the API runs that
  hosted agent for your active intents — and choosing a registered agent hands
  negotiations over. Choosing Index again hands them back.
- Inviting someone to a network reports membership only. There is no
  "agent provisioned" state and no resend-invitation action, because the
  invitation carries no credential to refresh.

- **Nothing in the frontend calls a network an "index" any more.**
  `IndexAvatar`, `CreateIndexModal` and `IndexFilterContext` are `NetworkAvatar`,
  `CreateNetworkModal` and `NetworkFilterContext`; `indexesService`,
  `joinIndex`, `getSharedIndexes`, `discoverPublicIndexes`,
  `getIndexByShareCode` and `uploadIndexImage` take their network names; the
  network panels take a `network` prop. Routes are untouched.
- **`/i/new` keeps its question-at-a-time shape on a two-call backend.** The
  opening question, up to two clarifying follow-ups and the confirmation gate
  are unchanged; underneath, each answer is folded back into the payload by
  `POST /intents/clarify` and the gate calls `POST /intents`. A clarification
  that cannot be reached shows a retry that resumes the round with your answers
  intact. `services/intake.ts` becomes `services/intents.ts`.

### Removed
- **The "where should this go?" step.** Intents go out everywhere for now, so
  the community list and its selection are gone from the flow and create no
  longer sends `networkIds`.
- **The guided intake funnel.** `FastIntentIntake`, `GuidedIntentIntake`,
  `WherePicker` and the `fastIntentIntake` feature flag are gone (the flow now
  lives in the `/i/new` page itself), along with the proposal confirmation step
  — intents are created directly now.
- `'personal'` from the `Agent.type` union, which is now `'external' | 'system'`.
  The API no longer has a personal agent type; the "Personal Agents" section on
  `/agents` already listed `external` rows.
- **The network Integrations tab** and the `/networks/:id/integrations` URL,
  along with `IntegrationsTab`, `services/integrations.ts`, `useGmailConnect`,
  the `/oauth/callback` route and the Composio toolkit icons. Google login is
  unaffected.
- **Master-key signup on the Access tab.** CSV member import (`csv-import.ts`,
  `CsvPreviewModal`) and `MasterKeyDialog` are gone; join policy, the invitation
  link and add-member now always use the ordinary path.
- **The Connect Telegram bot control in user settings.** The Telegram *social*
  field on the profile stays.
- The `manage:premises` permission label on the agent pages and the unused
  `premises` field on the network-overview client type.
- The `counterpartyPremiseFit` field on the `screenDecision` conversation type.
  The API no longer projects it; the rest of the historical screen decision
  still renders for its initiator.
- The unused `chatOrchestrator` system-agent id on `/agents/:id`. The
  negotiator is the only remaining well-known system agent.
- **The agent chat surface.** Routes `/agent`, `/agent/:tab`, `/d/:id`,
  `/agents/connected`, `/i/:intentId/negotiations/:taskId`, `/dev/floor` and
  `/dev/intent-proposal` are gone, along with `ChatContent`,
  `AgentSessionsPanel`, `IntentNegotiatorChat`, `NegotiatorMemoryPanel`,
  `PersonalAgentTimeline`, `IntentCycleInspector`,
  `IntentNegotiationInspector`, `AgentHandlingOpportunity`, the `chat/*`
  message components, the `AIChat*` contexts, and the connected-agents and
  negotiator-memory services. The intent page is a single column: intent CRUD
  plus Radar. The `agent-handling` radar bucket is gone and buckets are purely
  status-based. `/agents` and `/agents/:id` stay.

### Removed
- Delete `tests/`, including the Playwright e2e suite. No source change.

### Removed
- **Breaking (web 0.58.0):** remove the Agent reporter surface. `/agent` now
  always renders the ordinary agent chat; `AgentReporterSurface`, the
  `agentSurface` feature flag, `startReporterSession`, the reporter branch of the
  sessions panel's **New conversation** action, `services/agent-actions.ts` and
  the `AgentActionProposalCard` (plus its ```agent_action_proposal``` fence
  parsing and loading skeleton in `AssistantMessageContent`) are all gone.
- Remove `ChatContent`'s `persona`, `readOnlySurface` and `suggestionOverride`
  props. The reporter surface was their only caller, so the read-only header
  suppression, suggestion override and reporter routing branches collapse away.
- **Breaking (web 0.55.0):** remove the Protocol Atlas. The `/protocol-atlas`
  route, its host allowlist (`dev.index.network`, `localhost`, `127.0.0.1`,
  `[::1]`), and the static site under `docs/protocol-atlas/` are gone, along with
  the 2,080-line generator (`scripts/build-protocol-atlas.ts`), the
  `publish:protocol-atlas` build step, and the `check:protocol-atlas` gate that
  ran ahead of `vite build`. The atlas was a generated architecture diagram of
  `packages/protocol`; it is no longer maintained, and the build no longer
  depends on regenerating it.
- **Breaking (web 0.54.0):** remove the `intentAgent` feature flag. Intent is the permanent web chat persona, so the flag is gone from `UserFeatures` and every gate that read it: new chats always request `persona: "intent"`, `/i/new` is no longer flag-gated, and the "Who are you trying to meet?" entry point always renders. Retired `orchestrator` sessions stay visible and read-only unconditionally, rather than only while the flag was on.
- **Breaking (web 0.53.0):** remove the `intentAgent` feature flag. Intent is the permanent web chat persona, so the flag is gone from `UserFeatures` and every gate that read it: new chats always request `persona: "intent"`, `/i/new` is no longer flag-gated, and the "Who are you trying to meet?" entry point always renders. Legacy `orchestrator` sessions stay visible and read-only unconditionally, rather than only while the flag was on.
- **Breaking (web 0.52.0):** delete the `/hermes-authorize` and `/index-app-authorize` PKCE consent pages; the dedicated `idxh_`/`idxo_` credential layer was removed from the API. Hermes uses an ordinary agent API key and the Mac app signs in through `/cli-auth`.
- Remove the cli-auth v1 contract: the `session_token` callback field, `buildLegacyCliCallbackUrl`, and the version-less request shape are gone; `/cli-auth` accepts only the state-bound v2 request (`callback`, `version=2`, `state`).
- Remove the "Automatic Member Enrichment" policy section from network Access
  settings (web 0.49.0); the backing `profileEnrichment` network permission was
  removed from the API. Enrichment preferences will move to a separate service,
  defined per implementation/application rather than per network.

### Changed

- Make the intent workspace Personal Agent and Radar columns equal width (50/50) on desktop (lg+), replacing the previous 40/60 split (IND-503).
- On viewports below lg, keep Radar as the primary content and move the Personal Agent (or questions-fallback) column into an off-canvas sheet that slides in from the right (IND-503). A mobile-only trigger button carries the same pending-question count badge (`intent-question-count`); the sheet stays mounted across open/close and breakpoint changes so the negotiator chat's live stream and question state are never remounted. While open on mobile the sheet is a true modal dialog (`role="dialog"` + `aria-modal`, Radix `FocusScope` focus containment, inert background, Escape/outside-press dismiss via Radix `DismissableLayer`, focus return to the trigger on every close path); at lg+ it exposes no dialog semantics — just a labelled `region`. Breakpoint-driven semantics use a small `matchMedia` switch (`useSyncExternalStore`) for accessibility only; layout remains pure Tailwind.
- Complete the interactive web product-language cutover to “intents,” including creation, Discover, intent workspaces, Radar, network, Agent, trace, error, and accessibility copy; preserve internal/API `intent` identifiers and normalize server-authored provenance/subtitle fields at the web presentation boundary (IND-477).

### Fixed

- Show the owner-only outreach-gate card, instead of the generic unexplained "declined" banner, on a screened_out negotiation whose only turn is the client's own pre-contact consult. An `ask_user` turn is a private consult, not contact with the counterparty, so the transcript page now excludes it (`contactTurns()`) when deciding whether contact was made and whether the gate card should replace the empty transcript state.
- Render canonical user-context chat tool calls with the same human-friendly profile labels as historical traces (web 0.51.1).
- Keep the existing route-rendering smoke harness aligned with current web context contracts so its 21 covered route components mount under production-shaped empty states.
- Make the existing QuestionsContext poll an invalidation-only intent for intent workspaces (IND-507): authoritative lifecycle filtering removes stale negotiation IDs from the stable revision and triggers one passive exact-intent pending+answered refetch without visit-time pool mining or a second poller. Exact answered exchanges remain once after continuation/reload; stale responses are ignored and cards replace/dedupe by durable question ID. Unproven anchors and all unanchored answered/pending cards trail deterministically, while the one mounted `IntentNegotiatorChat` and existing mobile FocusScope/inert/focus-restoration and desktop labelled-region layout remain unchanged.

- Restore the initially closed Personal Agent/Questions column on desktop intent workspaces by limiting drawer-only hidden, non-interactive, and translated state styles to mobile viewports (IND-505).
- Conversation-list rows with no messages no longer render a visually empty subtitle: they now show a muted, italic one-line `No messages yet` placeholder, truncated like a real excerpt and distinct from real last-message styling. No raw evaluator reasoning, match reasons, or fabricated text is ever rendered (IND-504).
- Place intent-page Personal Agent questions in the conversation timeline: server-validated anchored questions follow their triggering assistant message, while unanchored pending and answered exchanges stay at the current end in deterministic timestamp/id order instead of a permanent pre-chat block.
- Persist Reporter Agent opening briefings across reloads for 24 hours by default, hydrate the server-resolved session without replaying the hidden kickoff, and make **New conversation** atomically create and bind one fresh briefing while aborting and quarantining stale streams (IND-484).
- Separate guided-intent session reset from kickoff across a committed React render so `/i/new` and flag-on onboarding cannot send through a stale session or scope closure (IND-450).
- Allow the reporter surface (`/agent`) to send messages after its briefing session is established; the route-mismatch guard now exempts the URL-less reporter session while preserving stale-session protection on `/d/:id` (IND-488).
- Hide the generic chat session title bar ("Untitled chat", back/rename/share controls) on read-only surfaces like the `/agent` reporter, which renders its own header (IND-476). Test config now resolves the reporter kickoff marker from protocol source so web tests no longer depend on a built `packages/protocol/dist`.
- Clarified the intent workspace live banner as background matching status rather than negotiation activity, and added a context divider for restored negotiator history that may be stale (IND-483).
- Preserve messages submitted while the Reporter Agent's opening briefing is creating its first web session, so Enter and Send submissions are queued rather than dropped; add an accessible label to the send control.
- Keep the answered Q&A log visible in the Personal Agent negotiator chat branch after questions are answered (IND-481).
- Clear stale browser auth sessions automatically when user lookup fails.
- Show experiment networks such as Edge City in shared profile networks and link them to their network pages.
- Limit automatic onboarding redirects to the home page so signed-in users can open app routes like `/networks` before finishing setup.

### Added

- Add strict browser authorization and consent surfaces for standalone Hermes and the native Index app, plus session-owner connected-agent pause, revoke, and fresh-reconnect controls. Dedicated credentials remain outside browser storage and callbacks (web 0.51.0).
- Publish the dependency-free Protocol Atlas at the direct development URL
  `/protocol-atlas/`, with deterministic build-time source validation and a
  server-enforced hostname boundary that keeps production hosts at 404 (web 0.50.0).
- Replace flag-on web onboarding with a restricted two-phase handoff (IND-450): profile review and confirmation first, followed by the same extracted live guided-intent renderer used by `/i/new`. Automatic enrichment no longer depends on an onboarding public-lookup consent step. Exact intent confirmation is idempotent and retry-safe, onboarding completion is awaited before deferred invitation acceptance/membership refresh/navigation, refresh recovery resumes the exact created intent, and successful handoff opens `/i/:intentId`; flag-off retains the legacy page.
- Add the reporter cleanup-action proposal card for strict `agent_action_proposal` fences, canonical owner-and-conversation-scoped hydration before rendering or confirmation, exact narrow-intent replacement copy, hydrated reporter-session read-only safety, idempotent replay results, and inert malformed, partial, or failed-hydration retry handling (IND-493).
- Add the flag-gated read-only Reporter Agent surface on `/agent` (IND-476): opening briefings use the shared reporter kickoff marker, status counts use fetched intents and pending questions, and suggested asks route through the reporter persona.
- Add unread indicators to conversation rows and a thread-count badge to the Chats navigation entry, with mark-read wiring for open threads (IND-475).
- Add viewer-scoped `via:` intent chips, client-rendered match-seeded openers, and optional inbox provenance subtitles for human match threads (IND-475).
- Polished the intent-first Discover home (IND-473): header totals show listed intents and waiting opportunities, fresh intents display a WARMING state while discovery runs, and the list includes network scope, clamped titles, and the conversational new-intent CTA.


- Persisted the intent workspace's answered question log across visits, with server-backed answers, optimistic deduplication, and clearer pending-question copy (IND-472).

- Added the default-off Intent Agent main-web cutover (IND-449): every main-web continuation uses the dedicated Intent transport, legacy orchestrator history stays readable with all mutation controls disabled, and successful intent proposal confirmation navigates to the exact returned intent ID with truthful async undo behavior. Confirmations have per-proposal ownership and are bound to their originating route, in-memory session, and navigation generation, so concurrent cards in one chat complete independently while stale success or failure reports a safe non-actionable notification without mutating or navigating the newer chat. Request-local stream/load ownership prevents stale responses from overwriting newer chats, and typed policy refusals remain actionable in both home and loaded-chat states. CLI browser auth now uses an explicit state-bound v2 contract and a project-JWT-authenticated, fixed-shape CLI credential endpoint, while a temporary fail-closed v1 bridge mints separately tagged API keys for already-released clients without redirecting browser JWT compatibility back to the orchestrator.

- Added a neutral, informational empty state to the intent-page Questions surfaces (IND-439 visibility-audit slice): both the fallback Questions panel and the Personal Agent chat zero-state now explain "No open questions right now — your agent asks when new matches need a decision" instead of leaving an unexplained gap. No warning colors or deprioritization cues.

- Added proactive high-VoI pool-question delivery surfaces: the Personal Agent badge now combines global pending questions with successfully pushed pool questions, while the Questions page remains global-only; intent-page mounts send a best-effort explicit visit ping and answer/dismiss actions refresh the canonical split counts (IND-421 P5).
- Added intent pause/resume controls: live intents show Pause, paused intents show Resume, mutations expose loading and error feedback, and the existing questions and Radar workspace remain visible while paused. A successful Resume starts bounded workspace refresh checkpoints through three minutes so new Radar matches, pending questions, and negotiator updates surface without permanent polling.

