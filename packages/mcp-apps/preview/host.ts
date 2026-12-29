/**
 * A local stand-in for ChatGPT's conversation view. It renders the real
 * widget bundles (dist/<view>.html) in sandboxed iframes and speaks the
 * standard MCP Apps bridge to them through AppBridge, the host half of
 * @modelcontextprotocol/ext-apps. Tool calls from a widget are answered from
 * fixtures shaped like Index's real tool results.
 *
 *   ?theme=light|dark
 *   ?scene=chat|link|sidebar|demo
 *
 * demo is a conversation driven step by step from window.indexDemo
 * (preview/record-demo.mjs films it): an intent typed into the composer, the agent
 * finding a match, accepting it, then the chat.
 */
import { AppBridge, PostMessageTransport, type McpUiDisplayMode, type McpUiHostContext } from '@modelcontextprotocol/ext-apps/app-bridge';

import * as fx from './fixtures';

type Json = Record<string, unknown>;
type Theme = 'light' | 'dark';
type Scene = 'chat' | 'link' | 'sidebar' | 'demo';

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

/* ── The demo scene's story, one stage at a time ────────────────────────── */
const DEMO = scene === 'demo';
const demo = { intentMade: false, stage: 0, accepted: false, chat: [] as Json[] };
const byId = (id: string) => fx.opportunities.find((o) => o.id === id) as Json;
const noor = { id: 'op-noor', status: 'negotiating', negotiating: true, viewerCommitted: false, peerChat: null, priorOpportunity: null, headline: 'Noor could help with outage forecasting', url: 'https://index.network/o/op-noor', peer: { userId: 'u-noor', name: 'Noor Haddad', avatar: null, url: 'https://index.network/u/u-noor' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
/** The cofounder intent's matches: none, then two conversations, then Lena agreed. */
function demoMatches(): Json[] {
  if (demo.stage === 0) return [];
  const lena = demo.stage === 1 ? { ...byId('op-lena'), status: 'negotiating', negotiating: true }
    : demo.accepted ? { ...byId('op-lena'), viewerCommitted: true, peerChat: { url: 'https://index.network/u/u-lena/chat' } }
      : byId('op-lena');
  return [lena, noor];
}
function demoTool(name: string, args: Json) {
  const intents = demo.intentMade ? fx.intents : fx.intents.filter((i) => i.id !== 'in-cofounder');
  const home = [byId('op-mika'), byId('op-june'), ...demoMatches()];
  switch (name) {
    case 'list_opportunities': return indexResult({ opportunities: args.intentId === 'in-cofounder' ? demoMatches() : [], pagination: { limit: 50, offset: 0, count: 0 } }, 'Opportunities');
    case 'get_intent_conversation': return indexResult({ conversations: [] }, 'Questions');
    case 'create_intent': return indexResult({ intentId: 'in-cofounder', intent: fx.intents[0] }, 'Intent created');
    case 'list_intents': return indexResult({ intents, pagination: { page: 1, limit: 20, total: intents.length } }, 'Intents');
    case 'accept_opportunity': demo.accepted = true; return undefined;
    case 'get_chat': return indexResult({ messages: args.peerUserId === 'u-lena' ? demo.chat : [] }, 'Chat');
    case 'send_chat_message': {
      const message = { id: `c-${demo.chat.length}`, mine: true, text: args.text, at: new Date().toISOString() };
      demo.chat.push(message);
      setTimeout(() => demo.chat.push({ id: 'c-reply', mine: false, text: "Hi Alex! Thursday works. I've wanted to talk to a team working on outages for a while.", at: new Date().toISOString() }), 2600);
      return indexResult({ message }, 'Sent');
    }
    case 'open_index': {
      const open = args.intentId ? { page: 'intent', intentId: args.intentId } : { page: 'home' };
      return indexResult({ opportunities: home, intents, conversations: [], profile: fx.profile, missing: [], open, focus: null }, 'Index opened');
    }
    default: return undefined;
  }
}

function callIndexTool(name: string, args: Json) {
  const staged = DEMO ? demoTool(name, args) : undefined;
  if (staged) return staged;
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
    case 'pause_intent': return indexResult({ intentId: args.intentId, status: 'paused', changed: true }, 'paused');
    case 'resume_intent': return indexResult({ intentId: args.intentId, status: 'active', changed: true }, 'resumed');
    case 'archive_intent': return indexResult({ intentId: args.intentId, archived: true }, 'archived');
    case 'list_intents': return indexResult({ intents: fx.intents, totalWaitingOpportunities: 3, pagination: { page: 1, limit: 20, total: 3 } }, 'Intents');
    case 'get_chat': return indexResult({ messages: [
      { id: 'c-1', mine: false, text: 'Hi! Our agents said we should talk about the demo night.', at: new Date(Date.now() - 7200e3).toISOString() },
      { id: 'c-2', mine: true, text: 'Yes, happy to. Does Thursday work for a call?', at: new Date(Date.now() - 3600e3).toISOString() },
    ] }, '2 messages');
    case 'send_chat_message': return indexResult({ message: { id: `c-${Date.now()}`, mine: true, text: args.text, at: new Date().toISOString() } }, 'Sent');
    case 'get_intent_conversation': return indexResult({ conversations: fx.conversations }, 'Questions');
    case 'get_person': {
      const data = fx.person(String(args.userId));
      if (!data) return { isError: true, content: [{ type: 'text' as const, text: '{"success":false,"code":"not_found","error":"That person was not found."}' }] };
      return indexResult(args.opportunitiesOnly ? { opportunities: data.opportunities } : data, 'Person');
    }
    case 'introduce_contact': return indexResult({ dryRun: true }, 'Test mode: nothing was sent');
    case 'skip_contact_suggestion': case 'skip_person_help': return indexResult({}, 'Skipped');
    case 'get_my_profile': return indexResult({ profile: fx.profile, missing: ['location'] }, 'Profile');
    case 'open_index': {
      // A link arrives whole (the sidebar's deep link): read the place from its path, as the server does.
      const [, kind, id] = /^\/(o|i)\/([^/?#]+)/.exec(args.url ? new URL(String(args.url)).pathname : '') ?? [];
      if (kind === 'o') args = { ...args, opportunityId: id };
      if (kind === 'i') args = { ...args, intentId: id };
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
let sidebarBridge: AppBridge | null = null;

type Mount = { view: string; tool?: string; args?: Json; mode?: McpUiDisplayMode; available?: McpUiDisplayMode[]; dims?: McpUiHostContext['containerDimensions']; docked?: boolean; deepLink?: string };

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
    // ChatGPT's sidebar app opens with no tool call, so no toolInfo and no tool result.
    ...(spec.tool ? { toolInfo: { tool: { name: spec.tool, inputSchema: { type: 'object' } } } } : {}),
    ...(spec.dims ? { containerDimensions: spec.dims } : {}),
    ...(spec.deepLink ? { 'openai/deepLink': { url: spec.deepLink } } : {}),
  });

  const bridge = new AppBridge(null, { name: 'ChatGPT (local preview)', version: '0.1.0' },
    { openLinks: {}, serverTools: {}, logging: {}, updateModelContext: { text: {} }, message: { text: {} } },
    { hostContext: context() });

  bridge.oncalltool = async ({ name, arguments: args = {} }) => {
    logEvent('tools/call', `${name} ${JSON.stringify(args)}`);
    if (DESTRUCTIVE.has(name) && !DEMO && !(await confirmTool(name, args))) {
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
    return {};
  };
  bridge.onupdatemodelcontext = async ({ content }) => {
    logEvent('model context', (content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join(' '));
    return {};
  };
  bridge.onopenlink = async ({ url }) => {
    logEvent('open link', url);
    // A card's deep link into the sidebar app, as chatgpt.com/plugins/<id>/app/open_index?path= opens it.
    const deep = /\/app\/open_index\?path=([^&]*)/.exec(url);
    if (deep) openSidebarApp(decodeURIComponent(deep[1]!));
    return {};
  };
  bridge.oninitialized = () => {
    if (!spec.tool) return;
    void bridge.sendToolInput({ arguments: spec.args ?? {} });
    void bridge.sendToolResult(callIndexTool(spec.tool, spec.args ?? {}) as never);
  };
  // The shell is attached to the page right after this returns; connect once the iframe has a window.
  queueMicrotask(() => bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!)).catch((error) => logEvent('error', String(error))));
  bridge.onerror = (error) => logEvent('error', String(error));
  bridges.add({ bridge, frame });
  if (spec.docked) sidebarBridge = bridge;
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
    row.append(el('div', 'tool-line', `${ICON}<span>Index</span><span class="tool-name">${(widget.tool ?? '').replace(/_/g, ' ')}</span>`));
    row.append(widgetShell(widget, label ?? ''));
  }
  if (text) row.append(el('div', 'prose', text));
  thread.append(row);
}

function conversation() {
  // Every Index result opens the Index app in the right panel; the chat keeps a one-line reply.
  addUserMessage('who should I meet this week?');
  addAssistant('Two matches are waiting on you, and two questions from your agent. They\'re open in Index beside the chat.');
  addUserMessage('what did the agents say with June?');
  addAssistant('June\'s agent asked if you would present at the Lisbon demo night; your agent needs your answer.',
    { view: 'home', tool: 'get_negotiation', args: { opportunityId: 'op-june' }, available: ['fullscreen'] }, 'what the agents said');
}

/* ── Scenes ─────────────────────────────────────────────────────────────── */
function applyTheme(next: Theme) {
  theme = next;
  document.documentElement.dataset.theme = theme;
  for (const { bridge } of bridges) void bridge.sendHostContextChange({ theme, styles: styles(theme) });
}

/** The Index sidebar app; a deep link opens it on that place, or moves it there if it's open. */
function openSidebarApp(path?: string) {
  document.body.classList.add('app-open');
  $('#nav-index').classList.add('on');
  const host = $('#app-surface');
  if (host.dataset.mounted) {
    if (path && sidebarBridge) void (sidebarBridge as unknown as { notification: (n: Json) => Promise<void> }).notification({ method: 'openai/notifications/navigate', params: { url: path } });
    return;
  }
  host.dataset.mounted = '1';
  const shell = el('div', 'widget app-widget');
  const inner = el('div', 'widget-slot');
  shell.append(inner);
  host.append(shell);
  mountWidget(inner, { view: 'home', mode: 'fullscreen', available: ['fullscreen'], docked: true, deepLink: path });
}

function boot() {
  applyTheme(theme);
  if (!DEMO) conversation();
  $('#nav-index').onclick = () => openSidebarApp('/');
  $('#nav-chat').onclick = () => { document.body.classList.remove('app-open'); $('#nav-index').classList.remove('on'); };
  $('#app-close').onclick = () => { document.body.classList.remove('app-open'); $('#nav-index').classList.remove('on'); };
  for (const b of document.querySelectorAll<HTMLAnchorElement>('[data-theme-set]')) {
    b.onclick = (event) => { event.preventDefault(); applyTheme(b.dataset.themeSet as Theme); syncLinks(); };
  }
  syncLinks();

  if (scene === 'sidebar') openSidebarApp('/');
  if (DEMO) startDemo();
  // A card's deep link: the sidebar app opens on that person.
  if (scene === 'link') openSidebarApp('/o/op-lena');
}

/**
 * The demo's controls, for the recorder: type into ChatGPT's composer and
 * send it; ChatGPT makes the intent in the conversation and the Index app
 * opens beside the chat on it. stage() moves the agent's work on.
 */
function startDemo() {
  $('.sb-chat.on')?.classList.remove('on');
  const thread = $('#thread');
  const hello = el('div', 'demo-hello', 'What are you working on?');
  thread.append(hello);
  const box = $('.composer .grow');
  (window as unknown as { indexDemo: Json }).indexDemo = {
    type: (text: string) => { box.textContent = text; box.classList.toggle('typed', !!text); },
    send: () => {
      const text = box.textContent ?? '';
      box.textContent = 'Ask anything';
      box.classList.remove('typed');
      hello.remove();
      const title = el('div', 'sb-chat on', 'Technical cofounder search');
      $('.sb-chat')?.before(title);
      addUserMessage(text);
      demo.intentMade = true;
      setTimeout(() => addAssistant(
        "I made this an intent on Index: a technical cofounder for your climate data startup who has built data pipelines for grid companies. Your agent is looking now. It talks with other people's agents for you, and anyone they agree on shows up beside the chat.",
        { view: 'home', tool: 'create_intent', args: { description: text }, mode: 'fullscreen', available: ['fullscreen'] }, 'your intent'), 1400);
    },
    stage: (n: number) => { demo.stage = n; },
  };
}

function syncLinks() {
  for (const a of document.querySelectorAll<HTMLAnchorElement>('[data-scene]')) {
    a.href = `?scene=${a.dataset.scene}&theme=${theme}`;
    a.classList.toggle('on', a.dataset.scene === scene);
  }
  for (const b of document.querySelectorAll<HTMLAnchorElement>('[data-theme-set]')) b.classList.toggle('on', b.dataset.themeSet === theme);
}

boot();
