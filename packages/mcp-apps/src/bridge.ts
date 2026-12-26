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

export type IndexTarget = { opportunityId?: string; intentId?: string; page?: 'home' | 'intents' | 'profile' };

/**
 * A card can't open the Index app itself, so it asks the model to: a short
 * line the owner sees, plus a note only the model reads naming the
 * open_index call. The card stays in the chat; the app opens beside it.
 */
export const openInIndex = (target: IndexTarget, line: string) => app.sendMessage({
  role: 'user',
  content: [
    { type: 'text', text: line },
    { type: 'text', text: `Call the Index open_index tool with ${JSON.stringify(target)} now, then reply in one short line.`, annotations: { audience: ['assistant'] } },
  ],
}).catch(() => undefined);

export const openLink = (url: string) => app.openLink({ url }).catch(() => undefined);
