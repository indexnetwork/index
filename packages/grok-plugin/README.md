# Index Network — Grok Bot Plugin

The Grok Bot plugin package for Index. It connects Grok Bot to the Index MCP server at `https://protocol.index.network/mcp` over OAuth and bundles an `index-brief` skill.

Ask your Bot: "Turn on my Index brief." The skill creates two Grok routines: a webhook-triggered "Index events" routine that wakes immediately (with bursts grouped) for new matches, waiting agent questions, and introduction news via `subscribe_events`, and an 08:00 "Index morning brief" routine for overnight activity and agent notes. Accepting or passing an introduction stays your decision. The brief does not make the Bot your negotiator; to have it negotiate for you, ask it to, and it follows `get_negotiator_setup` (see [Negotiate for you](https://docs.index.network/use/grok-bot#negotiate-for-you)). `~/.index/brief.json` remembers what was already shown. `paste.md` is the same setup as one block to paste into a fresh Bot.

Each routine run spends Grok Bot usage. A run posts nothing when nothing changed. The hosted morning email still goes to owners who have not turned it off.

## Publish

Grok Bot installs third-party plugins from [xai-org/plugin-marketplace](https://github.com/xai-org/plugin-marketplace). Mirror this folder to a public repo, then open a PR adding a remote entry to `.grok-plugin/marketplace.json` pinned to the mirror's commit SHA, and regenerate the index with `python3 scripts/generate-plugin-index.py`.

See [docs.index.network/use/grok-bot](https://docs.index.network/use/grok-bot).
