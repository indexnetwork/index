import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, it } from 'vitest';

import type { NetworkDashboardData } from '@/lib/network-dashboard';
import NetworkDashboard from './NetworkDashboard';

function data(firstYes?: number): NetworkDashboardData {
  const counts = { intents: 4, negotiations: 90, agreed: 30, opportunities: 2, feesCents: 100, ...(firstYes == null ? {} : { firstYes }) };
  return {
    sharing: { public: false, canChange: false },
    range: { preset: '28d', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z', bucket: 'day', tz: 'UTC', min: '2026-01-01T00:00:00Z' },
    live: {
      at: '2026-12-02T00:00:00Z', members: 10, liveIntents: 5, negotiatingNow: 3, agentsActiveHour: 1, outsideAgentsHour: 0, feed: [],
      opportunities7d: 0, opportunitiesPrev7d: 0, membersJoined7d: 0, intentsWritten7d: 0, negotiationsStarted24h: 0, agentsActiveDay: 1, outsideAgentsDay: 0,
    },
    activity: {
      at: '2026-12-02T00:00:00Z',
      series: [{ at: '2026-12-01T00:00', ...counts }],
      totals: { ...counts, membersJoined: 0, agentsActive: 1 },
      timing: { medianAgreeSeconds: null, medianTurns: null, medianIntentToAgreedSeconds: null },
      heat: new Array<number>(168).fill(0),
      outcomes: { agreed: 30, declined: 0, closed: 5 },
      index: [{ at: '2026-12-01T00:00', value: 1 }],
    },
    themes: null,
  };
}

const show = (value: NetworkDashboardData) =>
  render(<MemoryRouter><NetworkDashboard networkId="n" load={async () => value} /></MemoryRouter>);

it('counts matches with at least one yes in its own chart and as a step before both said yes', async () => {
  const { container } = show(data(9));
  expect(await screen.findAllByText('at least one yes')).toHaveLength(2);
  expect([...container.querySelectorAll('.nd-path-l')].map((x) => x.textContent))
    .toEqual(['intents written', 'negotiations started', 'agents agreed', 'at least one yes', 'both said yes']);
});

it('leaves the count out, rather than showing zero, while the API does not send it', async () => {
  const { container } = show(data());
  await screen.findAllByText('both said yes');
  expect(screen.queryByText('at least one yes')).toBeNull();
  expect(container.querySelectorAll('.nd-daily-one')).toHaveLength(4);
});
