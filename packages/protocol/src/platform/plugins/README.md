# Plugin manifests

The integrations catalog is defined in code in `manifests.ts`. It is not a
database table. Each entry is keyed by slug (`google-calendar`, `calendly`,
`cal-com`). `mcp` is a reserved API-only slug for existing MCP calendar
connections and is not listed in the public catalog.

## Adding a plugin

1. Add the slug to `PLUGIN_SLUGS`.
2. Add a `PLUGIN_MANIFESTS` entry with `slug`, `name`, `publisher`,
   `description`, `icon` (monogram), `version`, optional `tags`, and
   `connectors` (`id`, `kind`, `scopes`).
3. Rebuild `@indexnetwork/protocol` (`bun run build` in `packages/protocol`).
   `predev` already does this.
4. To show the plugin in only some environments, list its slug in
   `ENABLED_PLUGINS` (comma-separated catalog slugs). When the variable is
   unset, empty, `*`, or `all`, every registered catalog plugin is shown.
   Unknown slugs are rejected at API startup. Removing a slug hides the
   plugin from the catalog without a migration.
5. A plugin is *connectable* only when its provider credentials are
   configured on the API (today: `GOOGLE_CALENDAR_CLIENT_ID` and
   `GOOGLE_CALENDAR_CLIENT_SECRET` for Google Calendar). Until then it can
   still appear in the catalog; the UI should not imply a broken connect
   flow. Calendly and Cal.com stay demo-only in this branch.

Stored `plugin_slug` and `connector_id` values are plain text, validated
against this catalog in code, the same way `user_socials.label` is.

## Dev Test Calendar

`dev-test-calendar` is a development-only plugin with a local no-op connect
flow. It is connectable in development so add, connect, enable/disable, edit,
and remove can be exercised without an external OAuth client. In production
(or a hosted deployment) it is hidden unless `ENABLED_PLUGINS` explicitly
lists `dev-test-calendar`. The UI labels it "Dev only". Connecting creates a
real `user_plugins` / `user_plugin_connections` row with account
`dev-test@index.local` and a placeholder credential. The adapter returns
deterministic weekday busy blocks on demand and does not persist availability.
