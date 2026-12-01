/**
 * Local Dev Test Calendar MCP (authorization required).
 * Default: http://127.0.0.1:3920/mcp
 *
 * Start with: scripts/dev-calendar-mcp.sh
 * or: bun scripts/dev-mock-calendar-mcp.ts
 */
import { startDevTestCalendarMcp } from "../services/api/src/lib/availability/dev-test-mcp-server";

const server = startDevTestCalendarMcp();
console.log(`Dev Test Calendar MCP listening on ${server.mcpUrl}`);
console.log(`Authorization: ${server.origin}/authorize (dynamic registration, PKCE)`);
