import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';

import { callTool, ready, requestMode, useHost, type IndexTarget } from './bridge';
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
  const intentId = str(input?.intentId) ?? str((result.intent as Json | undefined)?.id);
  if (intentId && !intentId.startsWith('opportunity:')) return { page: 'intent', intentId };
  if (tool === 'list_intents' || (!tool && result.intents && !result.opportunities)) return { page: 'intents' };
  if (tool === 'get_my_profile' || tool === 'update_my_profile' || (!tool && result.profile && !result.opportunities)) return { page: 'profile' };
  return { page: 'home' };
}

function Root() {
  const { result, input, tool, displayMode, canDisplay } = useHost();
  const [app, setApp] = useState<Json | null>(null);
  const [failed, setFailed] = useState(false);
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
      .then(setApp).catch(() => setFailed(true));
  }, [resultKey]);
  // The app belongs beside the chat: ask for the panel if the host started it inline.
  useEffect(() => { if (displayMode === 'inline' && canDisplay('fullscreen')) void requestMode('fullscreen'); }, [displayMode]);
  const data = whole ?? app;
  if (failed) return <div class="ix-empty">couldn't open index. try again in a moment.</div>;
  if (!data) return <div class="ix-empty">loading index…</div>;
  return <HomeView data={data} />;
}

void ready.finally(() => render(<Root />, document.getElementById('root')!));
