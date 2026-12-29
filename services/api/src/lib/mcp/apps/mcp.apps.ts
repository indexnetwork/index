import { createHash } from 'node:crypto';

import { ResourceNotFoundError, ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';

import { WIDGET_VIEWS, widgetHtml, type WidgetView } from './widgets.generated';

/**
 * Index's UI as MCP Apps widgets (ChatGPT, Grok and other MCP Apps hosts).
 *
 * Off unless MCP_APPS_ENABLED=true (on in dev and production). With it off the
 * server lists no ui:// resources, no tool carries `_meta.ui`, and results
 * have no structuredContent: byte for byte what hosts got before.
 *
 * The widgets live in packages/mcp-apps; `bun run build` there regenerates
 * widgets.generated.ts.
 */
export function mcpAppsEnabled(): boolean {
  return process.env.MCP_APPS_ENABLED === 'true';
}

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const WEB_APP_URL = (process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '');

/**
 * Hosts cache an app by its ui:// address (Grok kept running the old build
 * after a deploy), so the address carries a hash of the build: a new build
 * is a new address and new results load it.
 */
const BUILD = createHash('sha256').update(WIDGET_VIEWS.map((view) => widgetHtml(view)).join('\n')).digest('hex').slice(0, 10);

export const widgetUri = (view: WidgetView) => `ui://index/${view}-${BUILD}.html`;

/**
 * Which tools show the Index app. Every one shows the same app in ChatGPT's
 * right panel, opened on the place its result is about (a match, an intent,
 * the profile, or home). Tools not listed stay text-only.
 */
export const TOOL_WIDGETS: Readonly<Record<string, WidgetView>> = Object.fromEntries([
  'list_opportunities', 'get_opportunity', 'accept_opportunity', 'reject_opportunity',
  'list_negotiations', 'get_negotiation', 'get_intent_conversation',
  'list_intents', 'get_intent', 'create_intent', 'update_intent', 'pause_intent', 'resume_intent',
  'get_my_profile', 'update_my_profile', 'get_chat', 'send_chat_message', 'open_index',
].map((tool) => [tool, 'home' as WidgetView]));

/**
 * `open_index` is also the Index app in ChatGPT's left sidebar (global: the
 * host calls it with `{}`, and chatgpt.com/plugins/<id>/app/open_index?path=
 * links open it on a place). On desktop, index.network match and intent links
 * open in it too (deepLink: the host passes `{ url }`). No side panel
 * entrypoint: tool results already open in the right panel. The standard
 * field is `_meta.ui.entrypoints`; ChatGPT reads `_meta["openai/ui"].entrypoints`.
 */
const ENTRYPOINTS = [
  { type: 'global' },
  { type: 'thread' },
  { type: 'deepLink', patterns: [`${WEB_APP_URL}/o/*`, `${WEB_APP_URL}/i/*`, `${WEB_APP_URL}/u/*`] },
];

function toolMeta(name: string): Record<string, unknown> | null {
  const view = TOOL_WIDGETS[name];
  if (!view) return null;
  const resourceUri = widgetUri(view);
  if (name !== 'open_index') return { ui: { resourceUri } };
  return { ui: { resourceUri }, 'openai/ui': { entrypoints: ENTRYPOINTS } };
}

/** Avatars are the only outside resources a widget loads; everything else is inline. */
function resourceDomains(): string[] {
  const extra = (process.env.MCP_APPS_RESOURCE_DOMAINS ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  return [...new Set([WEB_APP_URL, 'https://lh3.googleusercontent.com', 'https://avatars.githubusercontent.com', ...extra])];
}

/**
 * What the model reads under a result the owner already sees as a card or in
 * the app. Hidden from the owner (audience assistant), so the reply stays a
 * line or two instead of a second copy of the card in text.
 */
const WIDGET_NOTE = 'The owner sees this result in the Index app open beside the chat. Do not list or repeat the people, items or counts in it; reply in one or two short lines, only about anything that needs them.';

type ToolResult = { isError?: boolean; content?: unknown[] };

/**
 * Attach each widget to its tool as the tools are registered: wraps
 * `registerTool` so mcp.tools.ts stays unaware of the UI. Call before any
 * tool is registered.
 */
export function attachWidgetsToTools(server: McpServer): void {
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: Record<string, unknown>, cb: (...args: unknown[]) => Promise<ToolResult>) => {
    const meta = toolMeta(name);
    if (!meta) return (original as (n: string, c: unknown, h: unknown) => unknown)(name, config, cb);
    const next = { ...config, _meta: { ...(config._meta as Record<string, unknown> | undefined), ...meta } };
    const withNote = async (...args: unknown[]) => {
      const result = await cb(...args);
      if (result.isError) return result;
      const note = { type: 'text', text: WIDGET_NOTE, annotations: { audience: ['assistant'] } };
      return { ...result, content: [...(result.content ?? []), note] };
    };
    return (original as (n: string, c: unknown, h: unknown) => unknown)(name, next, withNote);
  }) as McpServer['registerTool'];
}

/**
 * The Index app only opens fullscreen: in ChatGPT's right panel beside the
 * chat, or its left sidebar.
 */
const DISPLAY_MODES = { availableDisplayModes: ['fullscreen'], preferredDisplayMode: 'fullscreen' };

/**
 * List one ui:// resource per widget view, for ChatGPT's client only (the
 * caller checks). `ui.domain` is the app's domain to ChatGPT; other hosts read
 * it differently (Claude blocks the app on anything but its own sandbox
 * domain), which is one reason they get no app at all.
 */
export function registerWidgetResources(server: McpServer): void {
  const ui = {
    prefersBorder: false,
    domain: WEB_APP_URL,
    csp: { connectDomains: [], resourceDomains: resourceDomains() },
  };
  const _meta = { ui, 'openai/widgetDomain': WEB_APP_URL, 'openai/ui': DISPLAY_MODES };
  for (const view of WIDGET_VIEWS) {
    const uri = widgetUri(view);
    server.registerResource(
      `index-${view}`,
      uri,
      { title: `Index ${view}`, mimeType: MCP_APP_MIME_TYPE, _meta },
      async () => ({ contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: widgetHtml(view), _meta }] }),
    );
  }
  // ChatGPT pins a published app's tool metadata, so its left sidebar keeps
  // asking for the address it was published with (`home.html`, or an older
  // build's hash). Any such address gets the current build, never "not found".
  server.registerResource(
    'index-app-earlier-address',
    new ResourceTemplate('ui://index/{file}', { list: undefined }),
    { title: 'Index', mimeType: MCP_APP_MIME_TYPE, _meta },
    async (uri, { file }) => {
      const view = WIDGET_VIEWS.find((v) => new RegExp(`^${v}(-[0-9a-f]+)?\\.html$`).test(String(file)));
      if (!view) throw new ResourceNotFoundError(uri.href);
      return { contents: [{ uri: uri.href, mimeType: MCP_APP_MIME_TYPE, text: widgetHtml(view), _meta }] };
    },
  );
}

/**
 * Outside ChatGPT, answer as before the Index app: text only. Drops
 * `structuredContent`, which those hosts may hand the model in place of the
 * text and its index.network links. Call before any tool is registered.
 */
export function stripStructuredContent(server: McpServer): void {
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, cb: (...args: unknown[]) => Promise<ToolResult>) => {
    const textOnly = async (...args: unknown[]) => {
      const result = await cb(...args);
      if (!result || typeof result !== 'object' || !('structuredContent' in result)) return result;
      const { structuredContent: _dropped, ...rest } = result as ToolResult & { structuredContent?: unknown };
      return rest;
    };
    return (original as (n: string, c: unknown, h: unknown) => unknown)(name, config, textOnly);
  }) as McpServer['registerTool'];
}
