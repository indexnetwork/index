#!/usr/bin/env bash
# Start the local Dev Test Calendar MCP used by the integrations connect flow.
#
# Usage:
#   scripts/dev-calendar-mcp.sh              # auth-required dev test calendar
#   scripts/dev-calendar-mcp.sh mock         # same
#   scripts/dev-calendar-mcp.sh google       # real Google Calendar MCP (needs OAuth client)
#
# Dev test (OAuth + MCP):  http://127.0.0.1:3920/mcp
# Google (bridged): http://127.0.0.1:3921/mcp
#
# Google mode needs:
#   GOOGLE_CLIENT_ID
#   GOOGLE_CLIENT_SECRET
# from a Google Cloud OAuth 2.0 *Desktop* or *Web* client with the
# Calendar API enabled and scope https://www.googleapis.com/auth/calendar.readonly
# (free/busy only is https://www.googleapis.com/auth/calendar.freebusy).
# The first run opens a browser to grant access; tokens are stored under
# ~/.index/google-calendar-mcp/ when the package supports it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-mock}"
MOCK_PORT="${MOCK_CALENDAR_MCP_PORT:-3920}"
GOOGLE_PORT="${GOOGLE_CALENDAR_MCP_PORT:-3921}"

if [[ "$MODE" == "mock" ]]; then
  if lsof -nP -iTCP:"$MOCK_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Dev Test Calendar MCP already listening on http://127.0.0.1:${MOCK_PORT}/mcp"
    exit 0
  fi
  echo "Starting Dev Test Calendar MCP on http://127.0.0.1:${MOCK_PORT}/mcp"
  echo "Authorization required (protected resource metadata, DCR, PKCE, consent)."
  exec bun "$ROOT/scripts/dev-mock-calendar-mcp.ts"
fi

if [[ "$MODE" != "google" ]]; then
  echo "Unknown mode: $MODE (use mock or google)" >&2
  exit 1
fi

if [[ -z "${GOOGLE_CLIENT_ID:-}" || -z "${GOOGLE_CLIENT_SECRET:-}" ]]; then
  echo "Google Calendar MCP needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the environment." >&2
  echo "Create an OAuth client in Google Cloud (Calendar API enabled)." >&2
  echo "Then connect it in the Index UI as:" >&2
  echo "  URL:      http://127.0.0.1:${GOOGLE_PORT}/mcp" >&2
  echo "  provider: google" >&2
  echo "  scope:    read free/busy only" >&2
  exit 1
fi

if lsof -nP -iTCP:"$GOOGLE_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Google Calendar MCP already listening on http://127.0.0.1:${GOOGLE_PORT}/mcp"
  exit 0
fi

# stdio server + Streamable HTTP bridge. @cocal/google-calendar-mcp talks to
# Google with the OAuth client env vars; supergateway exposes Streamable HTTP.
export GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
export GOOGLE_OAUTH_CLIENT_ID="${GOOGLE_OAUTH_CLIENT_ID:-$GOOGLE_CLIENT_ID}"
export GOOGLE_OAUTH_CLIENT_SECRET="${GOOGLE_OAUTH_CLIENT_SECRET:-$GOOGLE_CLIENT_SECRET}"

echo "Starting Google Calendar MCP bridge on http://127.0.0.1:${GOOGLE_PORT}/mcp"
echo "A browser window may open for Google consent on first run."
exec npx -y supergateway \
  --port "$GOOGLE_PORT" \
  --outputTransport streamable-http \
  --stateful \
  --stdio "npx -y @cocal/google-calendar-mcp"
