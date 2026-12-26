import { render } from 'preact';

import { useHost, ready } from './bridge';
import { HomeView } from './views/home';
import { IntentsView } from './views/intents';
import { NegotiationView } from './views/negotiation';
import { OpportunitiesView } from './views/opportunities';
import { ProfileView } from './views/profile';
import { QuestionsView } from './views/questions';

/** Each ui:// resource is this one bundle with `data-view` set on <body>. */
const VIEWS = {
  opportunities: OpportunitiesView,
  negotiation: NegotiationView,
  questions: QuestionsView,
  intents: IntentsView,
  profile: ProfileView,
  home: HomeView,
} as const;

type ViewName = keyof typeof VIEWS;

function Root() {
  const { result } = useHost();
  const name = (document.body.dataset.view ?? 'opportunities') as ViewName;
  const View = VIEWS[name] ?? OpportunitiesView;
  if (!result) return <div class="ix-inline"><div class="ix-empty">loading index…</div></div>;
  return <View data={result} />;
}

void ready.finally(() => render(<Root />, document.getElementById('root')!));
