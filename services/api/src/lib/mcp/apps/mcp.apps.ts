import { createHash } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/server';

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
 * In ChatGPT the Index app only opens fullscreen: in the right panel beside the
 * chat, or its left sidebar. Other hosts keep it inline in the chat (Grok
 * grants fullscreen to one app at a time and puts the rest back inline).
 */
const displayModes = (chatgpt: boolean) => chatgpt
  ? { availableDisplayModes: ['fullscreen'], preferredDisplayMode: 'fullscreen' }
  : { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline' };

/**
 * List one ui:// resource per widget view.
 *
 * `ui.domain` is host-specific: ChatGPT reads it as the app's domain, Claude
 * validates it against `<sha256(connector url)[:32]>.claudemcpcontent.com` and
 * blocks the app on anything else (Grok showed the app blocked with it too). So only
 * ChatGPT's client gets it; every other host gets none and uses its default
 * sandbox. `openai/widgetDomain` (ChatGPT's alias, read by no other host)
 * carries the same domain to ChatGPT on every request.
 */
export function registerWidgetResources(server: McpServer, chatgpt: boolean): void {
  const ui = {
    prefersBorder: false,
    ...(chatgpt && { domain: WEB_APP_URL }),
    csp: { connectDomains: [], resourceDomains: resourceDomains() },
  };
  for (const view of WIDGET_VIEWS) {
    const uri = widgetUri(view);
    const _meta = { ui, 'openai/widgetDomain': WEB_APP_URL, 'openai/ui': displayModes(chatgpt) };
    server.registerResource(
      `index-${view}`,
      uri,
      { title: `Index ${view}`, mimeType: MCP_APP_MIME_TYPE, _meta },
      async () => ({ contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: widgetHtml(view), _meta }] }),
    );
  }
}
