import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

import { callTool, connected, inChatGpt, requestMode, resultShape, settled, useHost, type IndexTarget } from './bridge';
import { HomeView } from './views/home';

type Json = Record<string, unknown>;

/**
 * Where a result opens the app. Every Index tool shows the same Index app in
 * ChatGPT's right panel; a match lands on its person, an intent on its page,
 * a profile result on the profile, the rest on home.
 */
function targetFor(tool: string | undefined, input: Json | null, result: Json): IndexTarget {
  const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const personId = str(input?.peerUserId);
  if (personId) return { page: 'home', personId };
  const opportunityId = str(input?.opportunityId) ?? str((result.opportunity as Json | undefined)?.id);
  if (opportunityId) return { page: 'home', opportunityId };
  // create_intent answers with intentId at the top; get_intent and update_intent with intent.id.
  const intentId = str(input?.intentId) ?? str(result.intentId) ?? str((result.intent as Json | undefined)?.id);
  if (intentId && !intentId.startsWith('opportunity:')) return { page: 'intent', intentId };
  if (tool === 'list_intents' || (!tool && result.intents && !result.opportunities)) return { page: 'intents' };
  if (tool === 'get_my_profile' || tool === 'update_my_profile' || (!tool && result.profile && !result.opportunities)) return { page: 'profile' };
  return { page: 'home' };
}

/**
 * How long to wait for the host's tool result before opening Index on our own:
 * long when the host says a tool call opened the app, short when it doesn't
 * (ChatGPT's sidebar opens the app with no tool call, so no result is coming).
 */
const NO_RESULT_MS = 3_000;
const NO_TOOL_MS = 250;

/*
 * The last app payload, kept for this browser tab: ChatGPT loads the app
 * afresh for every result and link, and painting the last view at once beats
 * a loading line. It is replaced as soon as the fresh payload arrives. Where
 * it opened is dropped, so a stale place never steers the new view.
 */
const CACHE_KEY = 'index:last-app';
function cached(): Json | null {
  try { const raw = sessionStorage.getItem(CACHE_KEY); return raw ? JSON.parse(raw) as Json : null; } catch { return null; }
}
function remember(payload: Json) {
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ...payload, open: undefined, focus: null })); } catch { /* storage off */ }
}

/** Asked once per app: a host that grants it and then puts the app back inline must not be asked again. */
let askedFullscreen = false;

/** How often the open app reloads, so new matches, questions and intents show up without reopening it. */
const REFRESH_MS = 20_000;

/** open_index's arguments for the place an app payload opened on. */
function openArgs(open: IndexTarget | undefined): Json {
  if (open?.intentId) return { intentId: open.intentId };
  if (open?.opportunityId) return { opportunityId: open.opportunityId };
  return open?.page && open.page !== 'home' && open.page !== 'intent' ? { page: open.page } : {};
}

/**
 * Keeps the app's payload current: reloads it from open_index every
 * REFRESH_MS while the panel is visible, and at once when it comes back into
 * view. A new tool result starts over from that result. `tick` counts
 * reloads, for views that fetch their own data.
 */
function useLive(base: Json | null, resultKey: string) {
  const [fresh, setFresh] = useState<Json | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => { setFresh(null); }, [resultKey]);
  useEffect(() => {
    if (!base) return;
    const args = openArgs(base.open as IndexTarget | undefined);
    let live = true;
    let busy = false;
    const reload = () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      callTool('open_index', args)
        .then((next) => { if (live) { setFresh(next); setTick((n) => n + 1); } })
        .catch(() => undefined)
        .finally(() => { busy = false; });
    };
    const timer = window.setInterval(reload, REFRESH_MS);
    const onShow = () => { if (document.visibilityState === 'visible') reload(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { live = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', onShow); };
  }, [base]);
  return { data: fresh ?? base, tick };
}

function Root() {
  const { result, input, tool, link, displayMode, canDisplay } = useHost();
  const [stale] = useState(cached);
  const [app, setApp] = useState<Json | null>(null);
  const [failed, setFailed] = useState<string | false>(false);
  // open_index already carries the whole app; any other result loads it, opened on its place.
  const whole = result && 'open' in result ? result : null;
  const resultKey = JSON.stringify(result ?? null);
  useEffect(() => {
    if (!result || whole) return;
    setApp(null);
    setFailed(false);
    const target = targetFor(tool, input, result);
    void callTool('open_index', target.personId ? { url: `https://index.network/u/${target.personId}` }
      : target.opportunityId ? { opportunityId: target.opportunityId }
      : target.intentId ? { intentId: target.intentId }
      : target.page === 'home' ? {} : { page: target.page })
      .then(setApp).catch((error: Error) => setFailed(error.message));
  }, [resultKey]);
  // A host that sends no tool result (or one we can't read) still gets Index: open home.
  // ChatGPT's sidebar opens with a deep link and no tool call: open right there.
  const latest = useRef({ result, input });
  latest.current = { result, input };
  useEffect(() => {
    if (!connected) return;
    const timer = window.setTimeout(() => {
      if (latest.current.result || latest.current.input) return;
      void callTool('open_index', link ? { url: `https://index.network${link}` } : {}).then(setApp).catch((error: Error) => setFailed(error.message));
    }, tool ? NO_RESULT_MS : NO_TOOL_MS);
    return () => window.clearTimeout(timer);
  }, [connected]);
  // In ChatGPT the app belongs in the right panel: ask once if it started inline.
  // Other hosts (Grok, Claude) keep it inline where they put it.
  useEffect(() => {
    if (!inChatGpt || askedFullscreen || displayMode !== 'inline' || !canDisplay('fullscreen')) return;
    askedFullscreen = true;
    void requestMode('fullscreen');
  }, [displayMode]);
  const base = whole ?? app;
  const { data, tick } = useLive(base, resultKey);
  useEffect(() => { if (data) remember(data); }, [data]);
  if (!settled) return stale ? <HomeView data={stale} /> : <Loading />;
  if (!connected) return <div class="ix-empty">couldn't connect to the chat app. reopen it to try again.</div>;
  if (failed) return <div class="ix-empty" title={`${failed} · tool result: ${resultShape}`}>couldn't open index. try again in a moment. <span class="ix-dim">({failed} · result: {resultShape})</span></div>;
  if (!data) return stale ? <HomeView data={stale} /> : <Loading />;
  return <HomeView data={data} tick={tick} />;
}

/** The page's outline while the first payload loads: the nav and a few card shapes, no text to read. */
function Loading() {
  return (
    <div class="ix-skeleton" aria-busy="true" aria-label="loading index">
      <div class="ix-skel-bar w30" />
      <div class="ix-skel-bar w60" />
      <div class="ix-skel-card" />
      <div class="ix-skel-card" />
      <div class="ix-skel-card" />
    </div>
  );
}

render(<Root />, document.getElementById('root')!);
