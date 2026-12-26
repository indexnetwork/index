import type { McpServer } from '@modelcontextprotocol/server';

import { WIDGET_VIEWS, widgetHtml, type WidgetView } from './widgets.generated';

/**
 * Index's UI as MCP Apps widgets (ChatGPT, Grok and other MCP Apps hosts).
 *
 * Off unless MCP_APPS_ENABLED=true, and kept off in production. With it off the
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

export const widgetUri = (view: WidgetView) => `ui://index/${view}.html`;

/** Which widget renders each tool's result. Tools not listed stay text-only. */
export const TOOL_WIDGETS: Readonly<Record<string, WidgetView>> = {
  list_opportunities: 'opportunities',
  get_opportunity: 'opportunities',
  accept_opportunity: 'opportunities',
  reject_opportunity: 'opportunities',
  list_negotiations: 'negotiation',
  get_negotiation: 'negotiation',
  get_intent_conversation: 'questions',
  list_intents: 'intents',
  get_intent: 'intents',
  get_my_profile: 'profile',
  update_my_profile: 'profile',
  open_index: 'home',
};

/**
 * `open_index` is what ChatGPT's sidebar (global) and side panel (thread)
 * open: the host calls it with `{}`. The standard field is `_meta.ui.entrypoints`;
 * ChatGPT reads `_meta["openai/ui"].entrypoints`.
 */
const ENTRYPOINTS = [{ type: 'global' }, { type: 'thread' }];

function toolMeta(name: string): Record<string, unknown> | null {
  const view = TOOL_WIDGETS[name];
  if (!view) return null;
  const resourceUri = widgetUri(view);
  if (name !== 'open_index') return { ui: { resourceUri } };
  return { ui: { resourceUri, entrypoints: ENTRYPOINTS }, 'openai/ui': { entrypoints: ENTRYPOINTS } };
}

/** Avatars are the only outside resources a widget loads; everything else is inline. */
function resourceDomains(): string[] {
  const extra = (process.env.MCP_APPS_RESOURCE_DOMAINS ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  return [...new Set([WEB_APP_URL, 'https://lh3.googleusercontent.com', 'https://avatars.githubusercontent.com', ...extra])];
}

/**
 * Attach each widget to its tool as the tools are registered: wraps
 * `registerTool` so mcp.tools.ts stays unaware of the UI. Call before any
 * tool is registered.
 */
export function attachWidgetsToTools(server: McpServer): void {
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: Record<string, unknown>, cb: unknown) => {
    const meta = toolMeta(name);
    const next = meta ? { ...config, _meta: { ...(config._meta as Record<string, unknown> | undefined), ...meta } } : config;
    return (original as (n: string, c: unknown, h: unknown) => unknown)(name, next, cb);
  }) as McpServer['registerTool'];
}

/**
 * The Index app (home) opens only beside the chat, fullscreen; every other
 * widget is a card in the chat and never moves. A card opens a person or an
 * intent in the app by asking the model to call open_index.
 */
function displayModes(view: WidgetView) {
  const mode = view === 'home' ? 'fullscreen' : 'inline';
  return { availableDisplayModes: [mode], preferredDisplayMode: mode };
}

/** List one ui:// resource per widget view. */
export function registerWidgetResources(server: McpServer): void {
  const ui = {
    prefersBorder: false,
    domain: WEB_APP_URL,
    csp: { connectDomains: [], resourceDomains: resourceDomains() },
  };
  for (const view of WIDGET_VIEWS) {
    const uri = widgetUri(view);
    const _meta = { ui, 'openai/ui': displayModes(view) };
    server.registerResource(
      `index-${view}`,
      uri,
      { title: `Index ${view}`, mimeType: MCP_APP_MIME_TYPE, _meta },
      async () => ({ contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: widgetHtml(view), _meta }] }),
    );
  }
}
