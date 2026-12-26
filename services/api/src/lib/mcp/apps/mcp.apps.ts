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
 * `open_index` is the Index app in ChatGPT's sidebar, and nowhere else: no
 * side panel beside a conversation. It stays visible to the model (ChatGPT
 * won't render a widget for a tool marked visibility app); its description
 * keeps the model off it. Two ways in:
 * - global: the sidebar entry; the host calls it with `{}`. Cards deep-link
 *   into it (chatgpt.com/plugins/<id>/app/open_index?path=/o/<id>).
 * - deepLink: on ChatGPT desktop an index.network match or intent link opens
 *   in the app; the host passes `{ url }`.
 * The standard field is `_meta.ui.entrypoints`; ChatGPT reads
 * `_meta["openai/ui"].entrypoints`.
 */
const ENTRYPOINTS = [
  { type: 'global' },
  { type: 'deepLink', patterns: [`${WEB_APP_URL}/o/*`, `${WEB_APP_URL}/i/*`] },
];

function toolMeta(name: string): Record<string, unknown> | null {
  const view = TOOL_WIDGETS[name];
  if (!view) return null;
  const resourceUri = widgetUri(view);
  if (name !== 'open_index') return { ui: { resourceUri } };
  return { ui: { resourceUri }, 'openai/ui': { entrypoints: ENTRYPOINTS } };
}

/**
 * The page a host gets: the bundle plus where Index web lives (data-web) and,
 * once set, the published ChatGPT plugin id cards deep-link through
 * (data-plugin, MCP_APPS_PLUGIN_ID). Without it, cards open Index web.
 */
function pageFor(view: WidgetView): string {
  const plugin = (process.env.MCP_APPS_PLUGIN_ID ?? '').trim().replace(/[^\w.@-]/g, '');
  return widgetHtml(view).replace('<body ', `<body data-web="${WEB_APP_URL}"${plugin ? ` data-plugin="${plugin}"` : ''} `);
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
function widgetNote(name: string): string {
  return name === 'open_index'
    ? 'The Index app is open beside the chat and shows all of this. Do not list or summarise it; reply in one short line.'
    : 'The owner sees this result as an Index card above your reply. Do not list or repeat the people, items or counts in it; reply in one or two short lines, only about anything that needs them.';
}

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
      const note = { type: 'text', text: widgetNote(name), annotations: { audience: ['assistant'] } };
      return { ...result, content: [...(result.content ?? []), note] };
    };
    return (original as (n: string, c: unknown, h: unknown) => unknown)(name, next, withNote);
  }) as McpServer['registerTool'];
}

/**
 * The Index app (home) is fullscreen, in the sidebar; every other widget is a
 * card in the chat and never moves.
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
      async () => ({ contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: pageFor(view), _meta }] }),
    );
  }
}
