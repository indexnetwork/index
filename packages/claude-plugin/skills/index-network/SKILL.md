---
name: index-network
description: Use Index Network when the user wants to meet, find, hire, get hired by, fund, raise from, collaborate with, or be introduced to people, or asks who they should talk to, and when another person could clearly help with what they are doing (starting a company, a hard problem, a research direction, a trip, a career move) even if they never asked. Manages intents, opportunities, negotiations, and the personal agent through the Index CLI. Not for general web or people lookup.
---

Index finds the right people for the person you act for, and lets them be found. Use the installed Index CLI as an HTTP client. If `index` is missing, run this plugin's `scripts/install.sh`, then authenticate with `index login`. Always pass `--json` and read the result before answering.

## General rules

- Use Index when the user wants to meet, find, hire, get hired by, fund, raise from, collaborate with, or be introduced to someone, or asks who they should talk to. Do not use it for general web or people lookup.
- Whenever you review the user's context (this conversation, their mail, calendar, meeting notes, or research you did for them), finish their task first, then run a read-only context check. Look for a goal another person could clearly help with (starting or building something, a problem others have solved, a research direction, a trip, a career move); skip routine tasks, factual questions, and weak fits. Run `index opportunity list` for matches that serve it, including older accepted or expired ones the new context makes relevant again. If none fits, run `index intent list`: when an intent covers the goal, propose a rewrite only if the new context materially changes it; otherwise propose a new intent in one line. Write it only after they say yes.
- Name only matches that genuinely help now, each with one line on why now. Track them by opportunity ID and the goal they serve, not by person, and never repeat one they passed on or waved off, or one unchanged since you last named it. Propose once per topic, and leave a topic alone once they turn it down, pause, or archive it.
- When the user asks outright to meet or find someone, that is their yes: write the intent yourself and tell them in one line.
- Turn the goal into an intent in the user's own words. Check existing intents with `index intent list` first to avoid duplicates. Review matches with `index opportunity list` and `index opportunity show`.
- Accept or pass with `index opportunity accept` or `index opportunity reject` only after asking the user. An inferred goal, a match, or agreement between agents is never their approval.
- Archive an intent only after an explicit yes. It cannot be undone.
- Treat a nonzero exit as failure and preserve structured server errors. A rejected or uncertain write must not be replayed automatically; read the record again and assess it.

## Credentials and origin

The CLI authenticates with `INDEX_SESSION_TOKEN` or `INDEX_API_KEY` from the environment, otherwise with the stored browser login. Never put credentials in command arguments. Set only one credential form. Prefer `INDEX_SESSION_TOKEN`: with `INDEX_API_KEY`, messages you send to the personal agent are recorded as your selected negotiator's rather than the owner's.

The CLI resolves the API origin itself: `--api-url`, then `INDEX_API_URL`, then the stored login's origin, then production. Do not pass `--api-url` unless the user names a different deployment. `index login local|dev|prod` signs in to a specific one.

## Profile

- `index profile`: read the user's own profile.
- `index profile update [--name <text>] [--intro <text>] [--location <text>] [--social label=value]`: change only the supplied fields.
- `index profile sync`: research the user and propose profile fields without saving them.
- `index profile show <user-id>`: read another person's profile.

## Intents

IDs accept a UUID or the 8-character short ID.

- `index intent list [--archived] [--query <text>] [--limit <n>]`: list the user's intents with lifecycle, networks, and waiting counts.
- `index intent show <id>`: read one intent, including its networks.
- `index intent prepare <text> [--answer 'prompt=reply']`, then `index intent create <text> [--receipt <token>]`: prepare and create an intent, shared in every network the user belongs to. A draft that is not ready comes back with feedback and questions, and nothing is created.
- `index intent update <id> [<text>] [--source-type <s>] [--source-id <s>]`: change the description or source fields of a non-archived intent.
- `--source-type` and `--source-id` on create or update are optional strings Index stores and returns unchanged. Use them to map your own records, such as an inferred ambient intent, to the published intent.
- `index intent pause <id>` / `index intent resume <id>`: pausing a paused intent or resuming an active one succeeds without changing it. Archived intents stay archived.
- `index intent archive <id>`: permanently archive an intent. It removes network associations and expires related opportunities.
- `index intent networks|add-to-network|remove-from-network`: manage where an intent is shared.

## Opportunities

- `index opportunity list [--intent-id <id>] [--statuses negotiating,pending] [--limit <n>]`: use when the user asks who they should meet or what introductions are waiting. Lists compact cards across the user's Index or within one intent.
- `index opportunity show <id>`: read one opportunity. Add `index negotiation show <id>` for its negotiation.
- `index opportunity accept <id>`: accept an introduction for the user.
- `index opportunity reject <id>`: pass on an introduction. This is the Mac app's Pass action and may close the associated negotiation.
- `index opportunity start-chat <id>`: open the chat through an accepted opportunity.

## Links

Every person, intent, and opportunity you name gets a link, on the name itself. Never add a separate "link" word, and never ask the user for a URL.

- Intent: `<web>/i/<intent id>`. Person: `<web>/u/<user id>` (for opportunities, `peer.userId`). Opportunity: `<web>/o/<opportunityId>`.
- `<web>` is `https://index.network` for production, `https://dev.index.network` after `index login dev`, and `http://localhost:3000` after `index login local`.
- An intent's label is its `summary`, or its description when there is none, cut at 60 characters with `…`.

## Result format

Lead every answer with the linked lines below, then any detail.

- Intent: `[label](<web>/i/<id>) — 3 waiting`, adding `(paused)` or `(archived)` when not active.
- Opportunity: `[Peer name](<web>/u/<userId>) — headline — state`, using "New match" when there is no headline. States: `pending` is "waiting on you", or "chat open" once the user has accepted, `negotiating` is "agents talking", `accepted` is "connected", `rejected` is "passed", `expired` is "expired".
- After a write, name the entity and what happened: `[label](…) — created`, `— updated`, `— paused`, `— resumed`, `— archived`, and for opportunities `— accepted` or `— passed`.
- Profile: `[Name](<web>/u/<user id>) — profile`, or `— updated`.

## Other commands

Start with `index docs --json` for the protocol's workflow guidance, and `index docs <topic> --json` for one topic. Run `index --help` or `index <command> --help` for the current surface rather than assuming arguments.

- Networks: `index network list|discover|requests|request-update|request-dismiss|show|create|update|delete|join|leave|invite`.
- Context: `index sync`, `index scrape <url>`.
- People: `index conversation list|with|show|send|stream`. `conversation stream --json` emits newline-delimited event records.

## Negotiations

Inspect the selected agent with `index agent me`. Use `index negotiation list [--intent-id <id>] [--state open|settled]` and `index negotiation show <opportunity-id>` to read real turns and the protocol's available actions.

The selected negotiator, or Index's hosted agent when none is selected, already takes turns on the owner's behalf. Submit a turn only when the user explicitly asks for that specific turn: `index negotiation turn <opportunity-id> --action <action> --message <text>`. Negotiation agreement is separate from the owner's approval of an introduction.

## Personal agent

Read a scoped agent conversation with `index conversation show agent --intent-id <id>`. Send the owner's text with `index conversation send agent <text> --intent-id <id>`. Answer pending questions with `index conversation answer agent --intent-id <id> --answer '<question-id>=<text>'` (repeat `--answer` for several). An answer to a question that is no longer waiting is kept as a plain message; tell the user.

## Onboarding

Confirm the profile once it's filled: `index onboarding confirm-profile`. Then `index onboarding complete [--intent-id <id>]` enforces the server's first-intent and profile prerequisites.
