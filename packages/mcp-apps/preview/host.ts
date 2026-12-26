/**
 * A local stand-in for ChatGPT's conversation view. It renders the real
 * widget bundles (dist/<view>.html) in sandboxed iframes and speaks the
 * standard MCP Apps bridge to them through AppBridge, the host half of
 * @modelcontextprotocol/ext-apps. Tool calls from a widget are answered from
 * fixtures shaped like Index's real tool results.
 *
 *   ?theme=light|dark
 *   ?scene=chat|fullscreen|panel|sidebar|pip
 */
import { AppBridge, PostMessageTransport, type McpUiDisplayMode, type McpUiHostContext } from '@modelcontextprotocol/ext-apps/app-bridge';

import * as fx from './fixtures';

type Json = Record<string, unknown>;
type Theme = 'light' | 'dark';
type Scene = 'chat' | 'fullscreen' | 'panel' | 'sidebar' | 'pip';

const params = new URLSearchParams(location.search);
let theme: Theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const scene = (params.get('scene') ?? 'chat') as Scene;

/* ── ChatGPT's palette, sent as the standard MCP Apps style variables ───── */
const FONT_SANS = 'ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, "Apple Color Emoji", Arial, sans-serif';
const FONT_MONO = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace';
const PALETTE: Record<Theme, Record<string, string>> = {
  light: {
    '--color-background-primary': '#ffffff', '--color-background-secondary': '#f7f7f7', '--color-background-tertiary': '#f0f0f0',
    '--color-text-primary': '#0d0d0d', '--color-text-secondary': '#5d5d5d', '--color-text-tertiary': '#8f8f8f',
    '--color-border-primary': 'rgba(13,13,13,0.25)', '--color-border-secondary': 'rgba(13,13,13,0.15)', '--color-border-tertiary': 'rgba(13,13,13,0.08)',
    '--color-text-danger': '#e02e2a', '--color-text-success': '#00a240',
  },
  dark: {
    '--color-background-primary': '#212121', '--color-background-secondary': '#2b2b2b', '--color-background-tertiary': '#303030',
    '--color-text-primary': '#ececec', '--color-text-secondary': '#b4b4b4', '--color-text-tertiary': '#8f8f8f',
    '--color-border-primary': 'rgba(255,255,255,0.28)', '--color-border-secondary': 'rgba(255,255,255,0.15)', '--color-border-tertiary': 'rgba(255,255,255,0.08)',
    '--color-text-danger': '#ff6764', '--color-text-success': '#40c977',
  },
};
const styles = (t: Theme) => ({
  variables: { ...PALETTE[t], '--font-sans': FONT_SANS, '--font-mono': FONT_MONO, '--border-radius-xs': '4px', '--border-radius-lg': '16px' },
}) as McpUiHostContext['styles'];

/* ── A mock Index MCP server over fixtures ──────────────────────────────── */
function indexResult(result: Json, summary: string) {
  const structured = { success: true, ...result };
  return { content: [{ type: 'text' as const, text: `${summary}\n\n${JSON.stringify(structured)}` }], structuredContent: structured };
}
const DESTRUCTIVE = new Set(['accept_opportunity', 'reject_opportunity']);

function callIndexTool(name: string, args: Json) {
  const opportunityId = String(args.opportunityId ?? '');
  const findOpp = () => fx.opportunities.find((o) => o.id === opportunityId) as Json | undefined;
  switch (name) {
    case 'list_opportunities': {
      const list = args.intentId === 'in-designer' ? fx.opportunities.filter((o) => o.id === 'op-tomas')
        : args.intentId === 'in-cofounder' ? fx.opportunities.filter((o) => o.id === 'op-lena' || o.id === 'op-june')
          : args.intentId ? [] : fx.opportunities;
      return indexResult({ opportunities: list, pagination: { limit: 50, offset: 0, count: list.length } }, 'Opportunities');
    }
    case 'get_opportunity': return indexResult({ opportunity: findOpp(), negotiation: fx.negotiation(opportunityId) }, 'Opportunity');
    case 'get_negotiation': {
      const n = fx.negotiation(opportunityId);
      return n ? indexResult({ negotiation: n }, 'Negotiation') : { isError: true, content: [{ type: 'text' as const, text: '{"success":false,"code":"negotiation_not_found","error":"Negotiation not found."}' }] };
    }
    case 'list_negotiations': return indexResult({ negotiations: fx.negotiations, pagination: { limit: 50, offset: 0, count: fx.negotiations.length } }, 'Negotiations');
    case 'accept_opportunity': {
      const o = findOpp() as { peer: { name: string; url: string } } & Json;
      return indexResult({ opportunity: { ...o, status: 'pending', viewerCommitted: true }, chatUrl: `${o.peer.url}/chat`, message: `Accepted. The chat with ${o.peer.name} is open now.` }, 'accepted');
    }
    case 'reject_opportunity': return indexResult({ opportunity: { ...findOpp(), status: 'rejected' }, chatUrl: null, message: 'Opportunity passed.' }, 'passed');
    case 'principal_send_message': return indexResult({ intentId: args.intentId, messages: [{ id: 'm-1', kind: 'answer', questionId: (args.messages as Json[])[0]?.questionId }] }, 'sent');
    case 'list_intents': return indexResult({ intents: fx.intents, totalWaitingOpportunities: 3, pagination: { page: 1, limit: 20, total: 3 } }, 'Intents');
    case 'get_intent_conversation': return indexResult({ conversations: fx.conversations }, 'Questions');
    case 'get_my_profile': return indexResult({ profile: fx.profile, missing: ['location'] }, 'Profile');
    case 'open_index': {
      const open = args.opportunityId ? { page: 'home', opportunityId: args.opportunityId }
        : args.intentId ? { page: 'intent', intentId: args.intentId } : { page: args.page ?? 'home' };
      return indexResult({ opportunities: fx.opportunities, intents: fx.intents, conversations: fx.conversations, profile: fx.profile, missing: ['location'], open, focus: null }, 'Index opened beside the chat');
    }
    default: return { isError: true, content: [{ type: 'text' as const, text: `{"success":false,"code":"unknown_tool","error":"${name}"}` }] };
  }
}

/* ── Host chrome bits ───────────────────────────────────────────────────── */
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const el = (tag: string, cls = '', html = '') => { const e = document.createElement(tag); if (cls) e.className = cls; if (html) e.innerHTML = html; return e; };
const ICON = '<img src="/icon.svg" alt="" class="app-icon">';

function logEvent(kind: string, text: string) {
  const log = $('#events');
  const row = el('div', 'ev', `<b>${kind}</b> ${text.replace(/</g, '&lt;')}`);
  log.prepend(row);
  while (log.children.length > 4) log.lastElementChild?.remove();
}

/** ChatGPT asks before a tool marked destructiveHint runs, even from a widget. */
function confirmTool(name: string, args: Json): Promise<boolean> {
  return new Promise((resolve) => {
    const o = fx.opportunities.find((x) => x.id === args.opportunityId) as { peer: { name: string } } | undefined;
    const verb = name === 'accept_opportunity' ? 'Accept' : 'Pass on';
    const sheet = el('div', 'confirm-scrim', `
      <div class="confirm">
        <div class="confirm-head">${ICON}<span>Index</span></div>
        <p class="confirm-title">${verb} the match with ${o?.peer.name ?? 'this person'}?</p>
        <p class="confirm-sub">Index wants to run <code>${name}</code>. This changes data in your Index account.</p>
        <div class="confirm-btns"><button class="btn-ghost" data-v="0">Deny</button><button class="btn-solid" data-v="1">Confirm</button></div>
      </div>`);
    sheet.addEventListener('click', (event) => {
      const v = (event.target as HTMLElement).dataset.v;
      if (v === undefined) return;
      sheet.remove();
      resolve(v === '1');
    });
    document.body.append(sheet);
  });
}

const bridges = new Set<{ bridge: AppBridge; frame: HTMLIFrameElement }>();

type Mount = { view: string; tool: string; args?: Json; mode?: McpUiDisplayMode; available?: McpUiDisplayMode[]; dims?: McpUiHostContext['containerDimensions']; docked?: boolean };

/**
 * Render one widget: an iframe on the real bundle, an AppBridge on it, then
 * the tool input and tool result, as ChatGPT does after a tool call.
 */
function mountWidget(slot: HTMLElement, spec: Mount) {
  const frame = document.createElement('iframe');
  frame.className = 'widget-frame';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  frame.src = `/widgets/${spec.view}.html`;
  slot.append(frame);
  let mode: McpUiDisplayMode = spec.mode ?? 'inline';
  const available = spec.available ?? ['inline', 'fullscreen', 'pip'];
  const context = (): McpUiHostContext => ({
    theme, styles: styles(theme), displayMode: mode, availableDisplayModes: available,
    locale: 'en-US', timeZone: 'Europe/Lisbon', platform: 'web', userAgent: 'ChatGPT preview',
    deviceCapabilities: { hover: true, touch: false },
    toolInfo: { tool: { name: spec.tool, inputSchema: { type: 'object' } } },
    ...(spec.dims ? { containerDimensions: spec.dims } : {}),
  });

  const bridge = new AppBridge(null, { name: 'ChatGPT (local preview)', version: '0.1.0' },
    { openLinks: {}, serverTools: {}, logging: {}, updateModelContext: { text: {} }, message: { text: {} } },
    { hostContext: context() });

  bridge.oncalltool = async ({ name, arguments: args = {} }) => {
    logEvent('tools/call', `${name} ${JSON.stringify(args)}`);
    if (DESTRUCTIVE.has(name) && !(await confirmTool(name, args))) {
      return { isError: true, content: [{ type: 'text', text: '{"success":false,"code":"denied","error":"You denied this in ChatGPT."}' }] };
    }
    await new Promise((r) => setTimeout(r, 250));
    return callIndexTool(name, args) as never;
  };
  bridge.onsizechange = ({ height }) => { if (mode === 'inline' && height) frame.style.height = `${Math.ceil(height)}px`; };
  bridge.onrequestdisplaymode = async ({ mode: wanted }) => {
    if (!available.includes(wanted)) return { mode };
    mode = wanted;
    setDisplay(slot, frame, mode, () => { mode = 'inline'; void bridge.sendHostContextChange({ displayMode: 'inline' }); });
    void bridge.sendHostContextChange({ displayMode: mode });
    logEvent('display', mode);
    return { mode };
  };
  bridge.onmessage = async ({ content }) => {
    const hidden = (c: (typeof content)[number]) => (c as { annotations?: { audience?: string[] } }).annotations?.audience?.join() === 'assistant';
    const text = content.filter((c) => !hidden(c)).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    const note = content.filter(hidden).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    logEvent('ui/message', note ? `${text} · model note: ${note}` : text);
    addUserMessage(text);
    // Stand in for the model: a note naming open_index opens the app beside the chat.
    const call = /open_index tool with (\{.*?\})/.exec(note);
    if (call) {
      setTimeout(() => {
        addAssistant('Opened it in Index.');
        openPanel(JSON.parse(call[1]!) as Json);
      }, 600);
    }
    return {};
  };
  bridge.onupdatemodelcontext = async ({ content }) => {
    logEvent('model context', (content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join(' '));
    return {};
  };
  bridge.onopenlink = async ({ url }) => { logEvent('open link', url); return {}; };
  bridge.oninitialized = () => {
    void bridge.sendToolInput({ arguments: spec.args ?? {} });
    void bridge.sendToolResult(callIndexTool(spec.tool, spec.args ?? {}) as never);
  };
  // The shell is attached to the page right after this returns; connect once the iframe has a window.
  queueMicrotask(() => bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!)).catch((error) => logEvent('error', String(error))));
  bridge.onerror = (error) => logEvent('error', String(error));
  bridges.add({ bridge, frame });
  if (mode !== 'inline' && !spec.docked) setDisplay(slot, frame, mode, () => undefined);
}

/** Move a widget between inline, fullscreen and pip without reloading it. */
function setDisplay(slot: HTMLElement, frame: HTMLIFrameElement, mode: McpUiDisplayMode, onClose: () => void) {
  const shell = slot.closest('.widget') as HTMLElement | null;
  if (!shell) return;
  shell.classList.remove('is-fullscreen', 'is-pip');
  frame.style.height = '';
  if (mode === 'fullscreen') shell.classList.add('is-fullscreen');
  if (mode === 'pip') shell.classList.add('is-pip');
  const close = shell.querySelector<HTMLButtonElement>('.widget-close');
  if (close) close.onclick = () => { shell.classList.remove('is-fullscreen', 'is-pip'); onClose(); };
}

function widgetShell(spec: Mount, label: string) {
  const shell = el('div', 'widget');
  shell.innerHTML = `
    <div class="widget-bar"><button class="widget-close" aria-label="Close">✕</button>${ICON}<span>Index</span><span class="widget-bar-sub">${label}</span></div>
    <div class="widget-slot"></div>`;
  mountWidget(shell.querySelector('.widget-slot')!, spec);
  return shell;
}

/* ── Conversation ───────────────────────────────────────────────────────── */
function addUserMessage(text: string) {
  const thread = $('#thread');
  const row = el('div', 'msg user');
  row.append(el('div', 'bubble', text.replace(/</g, '&lt;')));
  thread.append(row);
  row.scrollIntoView({ behavior: 'smooth', block: 'end' });
}

function addAssistant(text: string, widget?: Mount, label?: string) {
  const thread = $('#thread');
  const row = el('div', 'msg assistant');
  if (widget) {
    row.append(el('div', 'tool-line', `${ICON}<span>Index</span><span class="tool-name">${widget.tool.replace(/_/g, ' ')}</span>`));
    row.append(widgetShell(widget, label ?? ''));
  }
  if (text) row.append(el('div', 'prose', text));
  thread.append(row);
}

function conversation() {
  addUserMessage('who should I meet this week?');
  addAssistant('Two matches are waiting on you: <b>Lena</b> fits the technical cofounder you want, and <b>Tomás</b> the founding designer. June\'s agent is still talking with yours, and your chat with Mika is open.',
    { view: 'opportunities', tool: 'list_opportunities' }, 'for you');
  addUserMessage('anything my agent needs from me?');
  addAssistant('Two questions. Tap an answer and your agent takes it from there.', { view: 'questions', tool: 'get_intent_conversation' }, 'questions');
  addUserMessage('what did the agents say with June?');
  addAssistant('June\'s agent asked if you would present at the Lisbon demo night. It\'s your agent\'s turn; the question above is the one it needs answered.', { view: 'negotiation', tool: 'get_negotiation', args: { opportunityId: 'op-june' } }, 'what the agents said');
  addUserMessage('show my intents and my profile');
  addAssistant('', { view: 'intents', tool: 'list_intents' }, 'intents');
  addAssistant('Your profile is missing a location. Other people\'s agents read it before suggesting a meeting.', { view: 'profile', tool: 'get_my_profile' }, 'profile');
}

/* ── Scenes ─────────────────────────────────────────────────────────────── */
function applyTheme(next: Theme) {
  theme = next;
  document.documentElement.dataset.theme = theme;
  for (const { bridge } of bridges) void bridge.sendHostContextChange({ theme, styles: styles(theme) });
}

function openPanel(args?: Json) {
  const panel = $('#panel');
  const slot = panel.querySelector<HTMLElement>('.panel-slot')!;
  if (panel.dataset.mounted && !args) { document.body.classList.toggle('with-panel'); return; }
  // A new open_index call replaces whatever the panel showed.
  slot.replaceChildren();
  panel.dataset.mounted = '1';
  document.body.classList.add('with-panel');
  const shell = el('div', 'widget panel-widget');
  const inner = el('div', 'widget-slot');
  shell.append(inner);
  slot.append(shell);
  mountWidget(inner, { view: 'home', tool: 'open_index', args: args ?? {}, mode: 'fullscreen', available: ['fullscreen'], docked: true });
}

function openSidebarApp() {
  document.body.classList.add('app-open');
  $('#nav-index').classList.add('on');
  const host = $('#app-surface');
  if (host.dataset.mounted) return;
  host.dataset.mounted = '1';
  const shell = el('div', 'widget app-widget');
  const inner = el('div', 'widget-slot');
  shell.append(inner);
  host.append(shell);
  mountWidget(inner, { view: 'home', tool: 'open_index', mode: 'fullscreen', available: ['fullscreen'], docked: true });
}

function boot() {
  applyTheme(theme);
  conversation();
  $('#nav-index').onclick = () => openSidebarApp();
  $('#nav-chat').onclick = () => { document.body.classList.remove('app-open'); $('#nav-index').classList.remove('on'); };
  $('#open-panel').onclick = () => openPanel();
  $('#panel-close').onclick = () => document.body.classList.remove('with-panel');
  $('#app-close').onclick = () => { document.body.classList.remove('app-open'); $('#nav-index').classList.remove('on'); };
  for (const b of document.querySelectorAll<HTMLAnchorElement>('[data-theme-set]')) {
    b.onclick = (event) => { event.preventDefault(); applyTheme(b.dataset.themeSet as Theme); syncLinks(); };
  }
  syncLinks();

  if (scene === 'panel') openPanel();
  if (scene === 'sidebar') openSidebarApp();
  // A card asked for a person: the app opens beside the chat on them.
  if (scene === 'fullscreen') openPanel({ opportunityId: 'op-lena' });
}

function syncLinks() {
  for (const a of document.querySelectorAll<HTMLAnchorElement>('[data-scene]')) {
    a.href = `?scene=${a.dataset.scene}&theme=${theme}`;
    a.classList.toggle('on', a.dataset.scene === scene);
  }
  for (const b of document.querySelectorAll<HTMLAnchorElement>('[data-theme-set]')) b.classList.toggle('on', b.dataset.themeSet === theme);
}

boot();
