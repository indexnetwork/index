/**
 * Zero-credential mock calendar MCP over Streamable HTTP.
 * Default: http://127.0.0.1:3920/mcp
 *
 * Tools: list_events, free_busy. Returns fake slots only.
 */
const PORT = Number(process.env.MOCK_CALENDAR_MCP_PORT || 3920);
const HOST = process.env.MOCK_CALENDAR_MCP_HOST || "127.0.0.1";
const PATH = "/mcp";

type Rpc = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown> };

function chicagoDate(dayOffset: number, hour: number, minute = 0): string {
  const now = new Date();
  const local = new Date(now.getTime() + dayOffset * 86400000);
  const y = local.getFullYear();
  const m = String(local.getMonth() + 1).padStart(2, "0");
  const d = String(local.getDate()).padStart(2, "0");
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  // Fixed offset for the demo; America/Chicago is UTC-6 in late November.
  return `${y}-${m}-${d}T${hh}:${mm}:00-06:00`;
}

function windowBounds(params: Record<string, unknown> = {}) {
  const start = String(params.start ?? params.timeMin ?? chicagoDate(0, 9));
  const end = String(params.end ?? params.timeMax ?? chicagoDate(7, 18));
  return { start, end };
}

function freeBusy(params: Record<string, unknown>) {
  const { start, end } = windowBounds(params);
  return {
    timezone: "America/Chicago",
    start,
    end,
    busy: [
      { start: chicagoDate(0, 13), end: chicagoDate(0, 14), comment: "busy (title withheld)" },
      { start: chicagoDate(1, 10), end: chicagoDate(1, 11, 30), comment: "busy (title withheld)" },
      { start: chicagoDate(2, 15), end: chicagoDate(2, 16), comment: "busy (title withheld)" },
    ],
    free: [
      { start: chicagoDate(0, 9), end: chicagoDate(0, 12) },
      { start: chicagoDate(0, 14, 30), end: chicagoDate(0, 17) },
      { start: chicagoDate(1, 13), end: chicagoDate(1, 17) },
      { start: chicagoDate(3, 9), end: chicagoDate(3, 17) },
    ],
    consentScope: "read_freebusy",
  };
}

function listEvents(params: Record<string, unknown>) {
  const { start, end } = windowBounds(params);
  return {
    timezone: "America/Chicago",
    start,
    end,
    events: [
      { start: chicagoDate(0, 13), end: chicagoDate(0, 14), title: "Busy", detail: "title withheld under read_freebusy" },
      { start: chicagoDate(1, 10), end: chicagoDate(1, 11, 30), title: "Busy", detail: "title withheld under read_freebusy" },
      { start: chicagoDate(2, 15), end: chicagoDate(2, 16), title: "Busy", detail: "title withheld under read_freebusy" },
    ],
    consentScope: "read_freebusy",
  };
}

const tools = [
  {
    name: "free_busy",
    description: "Return busy and free intervals in a window. No event titles or attendees.",
    inputSchema: {
      type: "object",
      properties: {
        start: { type: "string", description: "Window start, ISO 8601" },
        end: { type: "string", description: "Window end, ISO 8601" },
      },
    },
  },
  {
    name: "list_events",
    description: "List busy blocks in a window. Titles are withheld.",
    inputSchema: {
      type: "object",
      properties: {
        start: { type: "string", description: "Window start, ISO 8601" },
        end: { type: "string", description: "Window end, ISO 8601" },
      },
    },
  },
];

function ok(id: number | string | undefined, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function err(id: number | string | undefined, message: string, code = -32000) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function handle(message: Rpc): unknown | null {
  const method = message.method ?? "";
  if (method === "initialize") {
    return ok(message.id, {
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "index-mock-calendar", version: "0.1.0" },
    });
  }
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }
  if (method === "tools/list") {
    return ok(message.id, { tools });
  }
  if (method === "tools/call") {
    const name = String(message.params?.name ?? "");
    const args = (message.params?.arguments as Record<string, unknown> | undefined) ?? {};
    if (name === "free_busy") {
      return ok(message.id, { content: [{ type: "text", text: JSON.stringify(freeBusy(args), null, 2) }] });
    }
    if (name === "list_events") {
      return ok(message.id, { content: [{ type: "text", text: JSON.stringify(listEvents(args), null, 2) }] });
    }
    return err(message.id, `Unknown tool: ${name}`);
  }
  if (method === "ping") return ok(message.id, {});
  return err(message.id, `Unknown method: ${method}`, -32601);
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(data === null ? null : JSON.stringify(data), {
    status: data === null ? 204 : status,
    headers: { "Content-Type": "application/json", "Mcp-Session-Id": "mock-calendar", ...extra },
  });
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
    }
    if (url.pathname !== PATH && url.pathname !== "/" && url.pathname !== "/mcp/") {
      return json({ error: "not found" }, 404);
    }
    if (req.method === "GET") {
      return new Response("index mock calendar MCP. POST JSON-RPC to /mcp.", { headers: { "Content-Type": "text/plain" } });
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    let message: Rpc;
    try {
      message = await req.json() as Rpc;
    } catch {
      return json(err(null, "Invalid JSON"), 400);
    }
    const reply = handle(message);
    if (reply === null) return new Response(null, { status: 202, headers: { "Mcp-Session-Id": "mock-calendar" } });
    return json(reply);
  },
});

console.log(`Mock calendar MCP listening on http://${server.hostname}:${server.port}${PATH}`);
