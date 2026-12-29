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
/** What a host handed back, for the failure line: which parts came and how long the text was. */
export function shapeOf(value: ToolResult | null | undefined): string {
  if (!value) return 'nothing';
  const text = value.content?.find((item) => item.type === 'text')?.text ?? '';
  return `structured ${value.structuredContent ? 'yes' : 'no'}, text ${text.length}${value.isError ? ', error' : ''}`;
}
export let resultShape = 'none yet';
app.ontoolresult = (params) => { resultShape = shapeOf(params as ToolResult); result = payloadOf(params as ToolResult); emit(); };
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

/** ChatGPT injects window.openai; only there does the app belong fullscreen in the right panel. */
export const inChatGpt = typeof window !== 'undefined' && 'openai' in window;

/** Whether ui/initialize went through. A host that never answers counts as failed after CONNECT_MS. */
export let connected = false;
const CONNECT_MS = 10_000;
export const ready = withTimeout(app.connect(), CONNECT_MS).then(() => {
  connected = true;
  applyContext(app.getHostContext() ?? {});
});

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('timed out')), ms);
    promise.then((value) => { window.clearTimeout(timer); resolve(value); }, (error) => { window.clearTimeout(timer); reject(error); });
  });
}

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

const CALL_MS = 20_000;

/** Call an Index tool from the widget. Accept/pass go through the host's own approval. */
export async function callTool(name: string, args: Json = {}): Promise<Json> {
  // A host that never relays the call would leave the app loading forever.
  const response = await withTimeout(app.callServerTool({ name, arguments: args }), CALL_MS) as ToolResult;
  const payload = payloadOf(response);
  if (response.isError || !payload || payload.success === false) {
    throw new Error(typeof payload?.error === 'string' ? payload.error : `That did not go through (${shapeOf(response)}).`);
  }
  return payload;
}

export const requestMode = (mode: McpUiDisplayMode) => app.requestDisplayMode({ mode }).catch(() => undefined);

/** Tell the model what the owner is looking at or just did, without posting a message. */
export const tellModel = (text: string) => app.updateModelContext({ content: [{ type: 'text', text }] }).catch(() => undefined);

/** Post a follow-up message into the chat as the owner. */
export const say = (text: string) => app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => undefined);

export const openLink = (url: string) => app.openLink({ url }).catch(() => undefined);

/** One place in Index, as an Index web path names it: /, /intents, /profile, /i/<id>, /o/<id>. */
export type IndexTarget = { page: 'home' | 'intents' | 'profile' | 'intent'; opportunityId?: string; intentId?: string; personId?: string };

export function targetOf(path: string | null | undefined): IndexTarget | null {
  if (!path) return null;
  const [, kind, id] = /^\/([a-z]+)\/?([^/?#]*)/.exec(path) ?? [];
  if (kind === 'o' && id) return { page: 'home', opportunityId: id };
  if (kind === 'i' && id) return { page: 'intent', intentId: id };
  if (kind === 'u' && id) return { page: 'home', personId: id };
  if (kind === 'intents') return { page: 'intents' };
  if (kind === 'profile') return { page: 'profile' };
  return { page: 'home' };
}
