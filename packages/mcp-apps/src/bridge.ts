/**
 * The one connection to the host, over the standard MCP Apps bridge
 * (`@modelcontextprotocol/ext-apps`): ui/initialize, tools/call, ui/message,
 * ui/update-model-context, ui/request-display-mode. No `window.openai`.
 */
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiDisplayMode, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { useEffect, useState } from 'preact/hooks';

type Json = Record<string, unknown>;
type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: Json; isError?: boolean };

export const app = new App({ name: 'index', version: '0.1.0' }, {}, { autoResize: true });

let context: McpUiHostContext = {};
let result: Json | null = null;
let input: Json | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

function applyContext(next: McpUiHostContext) {
  context = { ...context, ...next };
  const deep = (next as Json)['openai/deepLink'] as { url?: string } | undefined;
  if (deep?.url) link = pathOf(deep.url);
  if (next.theme) applyDocumentTheme(next.theme);
  if (next.styles?.variables) applyHostStyleVariables(next.styles.variables);
  if (next.styles?.css?.fonts) applyHostFonts(next.styles.css.fonts);
  emit();
}

/**
 * Index tools answer with a markdown summary and then the JSON payload in one
 * text block (see mcp.results.ts); with MCP Apps on they also carry
 * structuredContent. Read structuredContent first, else the JSON in the text.
 */
export function payloadOf(value: ToolResult | null | undefined): Json | null {
  if (!value) return null;
  if (value.structuredContent && typeof value.structuredContent === 'object') return value.structuredContent;
  const text = value.content?.find((item) => item.type === 'text')?.text ?? '';
  const start = text.indexOf('{"success"');
  if (start < 0) return null;
  for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
    try { return JSON.parse(text.slice(start, end + 1)) as Json; } catch { /* keep shrinking */ }
  }
  return null;
}

app.onhostcontextchanged = (next) => applyContext(next);
app.ontoolinput = (params) => { input = (params.arguments ?? null) as Json | null; emit(); };
app.ontoolresult = (params) => { result = payloadOf(params as ToolResult); emit(); };
app.onteardown = async () => ({});

/*
 * Deep links into the sidebar app. ChatGPT hands the app an Index web path:
 * at open in hostContext["openai/deepLink"].url, later through
 * openai/notifications/navigate, and on desktop a clicked index.network link
 * arrives whole through openai/notifications/deepLink.
 */
let link: string | null = null;
const pathOf = (url: string) => { try { const u = new URL(url, 'https://index.invalid'); return u.pathname + u.search; } catch { return null; } };
const follow = (url: string) => { link = pathOf(url); emit(); };
// Read straight off the host channel: registering them with the SDK would pull in a second zod (~250 KB).
const LINK_NOTIFICATIONS = new Set(['openai/notifications/navigate', 'openai/notifications/deepLink']);
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const message = event.data as { method?: string; params?: { url?: unknown } } | null;
  if (message && LINK_NOTIFICATIONS.has(message.method ?? '') && typeof message.params?.url === 'string') follow(message.params.url);
});

export const ready = app.connect().then(() => {
  applyContext(app.getHostContext() ?? {});
});

/** Re-render on host context, tool input, or tool result. */
export function useHost() {
  const [, tick] = useState(0);
  useEffect(() => {
    const listener = () => tick((n) => n + 1);
    listeners.add(listener);
    // A result can land between the first render and this subscription: catch up once.
    listener();
    return () => { listeners.delete(listener); };
  }, []);
  return {
    context,
    result,
    input,
    displayMode: (context.displayMode ?? 'inline') as McpUiDisplayMode,
    canDisplay: (mode: McpUiDisplayMode) => (context.availableDisplayModes ?? []).includes(mode),
    tool: context.toolInfo?.tool?.name as string | undefined,
    link,
  };
}

/** Call an Index tool from the widget. Accept/pass go through the host's own approval. */
export async function callTool(name: string, args: Json = {}): Promise<Json> {
  const response = await app.callServerTool({ name, arguments: args }) as ToolResult;
  const payload = payloadOf(response);
  if (response.isError || !payload || payload.success === false) {
    throw new Error(typeof payload?.error === 'string' ? payload.error : 'That did not go through.');
  }
  return payload;
}

export const requestMode = (mode: McpUiDisplayMode) => app.requestDisplayMode({ mode }).catch(() => undefined);

/** Tell the model what the owner is looking at or just did, without posting a message. */
export const tellModel = (text: string) => app.updateModelContext({ content: [{ type: 'text', text }] }).catch(() => undefined);

/** Post a follow-up message into the chat as the owner. */
export const say = (text: string) => app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => undefined);

export const openLink = (url: string) => app.openLink({ url }).catch(() => undefined);

/**
 * Index web, for anything bigger than a card: the server stamps its address
 * on the page (data-web). Paths open there; full URLs open as they are.
 */
export const openWeb = (to: string) => {
  const base = (document.body.dataset.web ?? 'https://index.network').replace(/\/+$/, '');
  return openLink(/^https?:/.test(to) ? to : `${base}${to}`);
};

/** One place in Index, as an Index web path names it: /, /intents, /profile, /i/<id>, /o/<id>. */
export type IndexTarget = { page: 'home' | 'intents' | 'profile' | 'intent'; opportunityId?: string; intentId?: string };

export function targetOf(path: string | null | undefined): IndexTarget | null {
  if (!path) return null;
  const [, kind, id] = /^\/([a-z]+)\/?([^/?#]*)/.exec(path) ?? [];
  if (kind === 'o' && id) return { page: 'home', opportunityId: id };
  if (kind === 'i' && id) return { page: 'intent', intentId: id };
  if (kind === 'intents') return { page: 'intents' };
  if (kind === 'profile') return { page: 'profile' };
  return { page: 'home' };
}

/**
 * Open a place in the Index sidebar app: a ChatGPT deep link when the server
 * stamped the plugin id (data-plugin), else that place on Index web (webUrl,
 * or the same path), which ChatGPT desktop also opens in the app.
 */
export const openApp = (path: string, webUrl?: string) => {
  const plugin = document.body.dataset.plugin;
  if (!plugin) return openWeb(webUrl ?? path);
  return openLink(`https://chatgpt.com/plugins/${encodeURIComponent(plugin)}/app/open_index?path=${encodeURIComponent(path)}`);
};
