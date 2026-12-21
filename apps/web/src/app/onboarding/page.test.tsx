import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookUp = vi.fn();
vi.mock('@/contexts/AuthContext', () => ({
  useAuthContext: () => ({ user: { name: 'Test Person' }, isAuthenticated: true, isLoading: false, signOut: vi.fn() }),
}));
vi.mock('@/services/onboarding', async (original) => ({
  ...(await original<typeof import('@/services/onboarding')>()),
  onboardingService: { lookUp: (...args: unknown[]) => lookUp(...args) },
}));
vi.mock('@/app/settings/page', () => ({
  ProfileSettings: ({ firstRun }: { firstRun: { lookupFailed: boolean; lookup: { profile: { intro: string } | null } | null; onRetry: () => void } }) => (
    <div>
      <p>{firstRun.lookupFailed ? 'lookup failed' : firstRun.lookup?.profile?.intro || 'no match'}</p>
      {firstRun.lookupFailed && <button onClick={firstRun.onRetry}>retry lookup</button>}
    </div>
  ),
}));

import OnboardingPage from './page';

describe('onboarding public lookup', () => {
  beforeEach(() => lookUp.mockReset());
  const start = () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'continue →' }));
  };

  it('distinguishes a failed lookup and lets the user retry successfully', async () => {
    lookUp.mockRejectedValueOnce(new Error('Provider unavailable'))
      .mockResolvedValueOnce({ enriched: true, profile: { intro: 'Builds discovery tools.' } });
    start();
    await screen.findByText('lookup failed');
    fireEvent.click(screen.getByRole('button', { name: 'retry lookup' }));
    await screen.findByText('Builds discovery tools.');
    expect(lookUp).toHaveBeenCalledTimes(2);
    expect(lookUp).toHaveBeenLastCalledWith('Test Person');
  });

  it('keeps a successful lookup with no match distinct from an error', async () => {
    lookUp.mockResolvedValue({ enriched: false, profile: null });
    start();
    await waitFor(() => expect(screen.getByText('no match')).toBeTruthy());
    expect(screen.queryByText('lookup failed')).toBeNull();
  });
});
