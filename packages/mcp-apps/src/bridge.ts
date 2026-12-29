/**
 * The one connection to the host, over the standard MCP Apps bridge:
 * ui/initialize, tools/call, ui/message, ui/update-model-context,
 * ui/request-display-mode, ui/open-link. No `window.openai`.
 *
 * Hand-written JSON-RPC over postMessage rather than
 * `@modelcontextprotocol/ext-apps`: the SDK brought zod and the MCP client
 * along (~210 KB of the ~280 KB bundle), and ChatGPT loads the page afresh
 * for every result and every link. The wire is the SDK's, method for method
 * (protocol 2026-01-26); preview/host.ts drives this against the SDK's own
 * AppBridge.
 */
import { useEffect, useState } from 'preact/hooks';

type Json = Record<string, unknown>;
type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: Json; isError?: boolean };
export type McpUiDisplayMode = 'inline' | 'fullscreen' | 'pip';
type HostContext = {
  theme?: 'light' | 'dark';
  styles?: { variables?: Record<string, string | undefined>; css?: { fonts?: string } };
  displayMode?: McpUiDisplayMode;
  availableDisplayModes?: McpUiDisplayMode[];
  toolInfo?: { tool?: { name?: string } };
} & Json;

const PROTOCOL_VERSION = '2026-01-26';

/* ── JSON-RPC over postMessage to the host frame ────────────────────────── */
let nextId = 1;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
const post = (message: Json) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
const notify = (method: string, params?: Json) => post(params ? { method, params } : { method });

function request<T = Json>(method: string, params: Json, ms?: number): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = ms ? window.setTimeout(() => { pending.delete(id); reject(new Error('timed out')); }, ms) : 0;
    pending.set(id, {
      resolve: (value) => { window.clearTimeout(timer); resolve(value as T); },
      reject: (error) => { window.clearTimeout(timer); reject(error); },
    });
    post({ id, method, params });
  });
}

let context: HostContext = {};
let result: Json | null = null;
let input: Json | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

function applyContext(next: HostContext) {
  context = { ...context, ...next };
  const deep = next['openai/deepLink'] as { url?: string } | undefined;
  if (deep?.url) link = pathOf(deep.url);
  const root = document.documentElement;
  if (next.theme) { root.setAttribute('data-theme', next.theme); root.style.colorScheme = next.theme; }
  for (const [name, value] of Object.entries(next.styles?.variables ?? {})) if (value !== undefined) root.style.setProperty(name, value);
  const fonts = next.styles?.css?.fonts;
  if (fonts && !document.getElementById('__mcp-host-fonts')) {
    const style = document.createElement('style');
    style.id = '__mcp-host-fonts';
    style.textContent = fonts;
    document.head.appendChild(style);
  }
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

/** What a host handed back, for the failure line: which parts came and how long the text was. */
export function shapeOf(value: ToolResult | null | undefined): string {
  if (!value) return 'nothing';
  const text = value.content?.find((item) => item.type === 'text')?.text ?? '';
  return `structured ${value.structuredContent ? 'yes' : 'no'}, text ${text.length}${value.isError ? ', error' : ''}`;
}
export let resultShape = 'none yet';

/*
 * Deep links into the sidebar app. ChatGPT hands the app an Index web path:
 * at open in hostContext["openai/deepLink"].url, later through
 * openai/notifications/navigate, and on desktop a clicked index.network link
 * arrives whole through openai/notifications/deepLink.
 */
let link: string | null = null;
const pathOf = (url: string) => { try { const u = new URL(url, 'https://index.invalid'); return u.pathname + u.search; } catch { return null; } };
const LINK_NOTIFICATIONS = new Set(['openai/notifications/navigate', 'openai/notifications/deepLink']);

/** Host → app notifications. */
const ON_NOTIFY: Record<string, (params: Json) => void> = {
  'ui/notifications/host-context-changed': (params) => applyContext(params as HostContext),
  'ui/notifications/tool-input': (params) => { input = (params.arguments ?? null) as Json | null; emit(); },
  'ui/notifications/tool-result': (params) => { resultShape = shapeOf(params as ToolResult); result = payloadOf(params as ToolResult); emit(); },
};

window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const message = event.data as { jsonrpc?: string; id?: number | string; method?: string; params?: Json; result?: unknown; error?: { message?: string } } | null;
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === undefined) {
    // A response to one of our requests.
    const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined;
    if (!waiting) return;
    pending.delete(message.id as number);
    if (message.error) waiting.reject(new Error(message.error.message ?? 'host error'));
    else waiting.resolve(message.result);
    return;
  }
  const params = message.params ?? {};
  if (message.id !== undefined) {
    // A request from the host: ping and teardown answer empty; nothing else is offered.
    const known = message.method === 'ping' || message.method === 'ui/resource-teardown';
    post(known ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    return;
  }
  if (LINK_NOTIFICATIONS.has(message.method)) {
    if (typeof params.url === 'string') { link = pathOf(params.url); emit(); }
    return;
  }
  ON_NOTIFY[message.method]?.(params);
});

/** ChatGPT injects window.openai; only there does the app belong fullscreen in the right panel. */
export const inChatGpt = typeof window !== 'undefined' && 'openai' in window;

/** Tell the host how tall the page is, as the SDK's autoResize does. */
function watchSize() {
  let queued = false;
  let width = 0;
  let height = 0;
  const measure = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const root = document.documentElement;
      const before = root.style.height;
      root.style.height = 'max-content';
      const h = Math.ceil(root.getBoundingClientRect().height);
      root.style.height = before;
      const w = Math.ceil(window.innerWidth);
      if (w !== width || h !== height) { width = w; height = h; notify('ui/notifications/size-changed', { width: w, height: h }); }
    });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(document.documentElement);
  observer.observe(document.body);
}

/** Whether ui/initialize went through. A host that never answers counts as failed after CONNECT_MS. */
export let connected = false;
/** Set once the host has answered (or given up): the app shows its loading state until then. */
export let settled = false;
const CONNECT_MS = 10_000;
export const ready = request<{ hostContext?: HostContext }>('ui/initialize', {
  appCapabilities: {},
  appInfo: { name: 'index', version: '0.1.0' },
  protocolVersion: PROTOCOL_VERSION,
}, CONNECT_MS).then((init) => {
  connected = true;
  notify('ui/notifications/initialized');
  watchSize();
  applyContext(init?.hostContext ?? {});
}).finally(() => { settled = true; emit(); });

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
  const response = await request<ToolResult>('tools/call', { name, arguments: args }, CALL_MS);
  const payload = payloadOf(response);
  if (response?.isError || !payload || payload.success === false) {
    throw new Error(typeof payload?.error === 'string' ? payload.error : `That did not go through (${shapeOf(response)}).`);
  }
  return payload;
}

export const requestMode = (mode: McpUiDisplayMode) => request('ui/request-display-mode', { mode }).catch(() => undefined);

/** Tell the model what the owner is looking at or just did, without posting a message. */
export const tellModel = (text: string) => request('ui/update-model-context', { content: [{ type: 'text', text }] }).catch(() => undefined);

/** Post a follow-up message into the chat as the owner. */
export const say = (text: string) => request('ui/message', { role: 'user', content: [{ type: 'text', text }] }).catch(() => undefined);

export const openLink = (url: string) => request('ui/open-link', { url }).catch(() => undefined);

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
