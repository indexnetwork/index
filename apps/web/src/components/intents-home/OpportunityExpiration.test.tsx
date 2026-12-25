import { render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpportunityExpiration } from './OpportunityExpiration';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-24T14:30:00Z')); });
afterEach(() => vi.useRealTimers());

it('shows compact remaining time alongside the exact deadline', () => {
  const item = { status: 'pending' as const, expiresAt: '2026-12-27T14:30:00Z' };
  const { container } = render(<OpportunityExpiration item={item} />);
  expect(container.querySelector('time')?.textContent).toBe('expires in 3d');
  expect(container.querySelector('time')?.dateTime).toBe('2026-12-27T14:30:00.000Z');
  expect(container.querySelector('time')?.getAttribute('aria-label')).toContain('2026');
  expect(container.querySelector('.sv-expiry-chip')?.getAttribute('title')).toContain('2026');
  expect(container.querySelector('.sv-expiry-detail')?.textContent).toContain('2026');
});

it('has no refresh timer; recomputes the label when reopened', () => {
  const item = { status: 'pending' as const, expiresAt: '2026-12-24T14:31:00Z' };
  const { container, rerender } = render(<OpportunityExpiration item={item} />);
  expect(container.querySelector('.soon')?.textContent).toBe('expires in 1m');
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(container.querySelector('.soon')?.textContent).toBe('expires in 1m');
  rerender(<OpportunityExpiration key="reopened" item={item} />);
  expect(container.querySelector('.elapsed')?.textContent).toBe('deadline passed');
  expect(container.textContent).not.toContain('Awaiting closure');
  expect(container.querySelector('.soon')).toBeNull();
});

it('shows hours for deadlines within one day', () => {
  const { container } = render(<OpportunityExpiration item={{ status: 'negotiating', expiresAt: '2026-12-24T20:30:00Z' }} />);
  expect(container.querySelector('.soon')?.textContent).toBe('expires in 6h');
});

it('does not invent deadlines or show upcoming expiry for terminal opportunities', () => {
  const { container, rerender } = render(<OpportunityExpiration item={{ status: 'negotiating', expiresAt: null }} />);
  expect(container.textContent).toBe('');
  rerender(<OpportunityExpiration item={{ status: 'pending', expiresAt: 'invalid' }} />);
  expect(container.textContent).toBe('');
  for (const status of ['accepted', 'rejected', 'expired'] as const) {
    rerender(<OpportunityExpiration item={{ status, expiresAt: '2026-12-27T14:30:00Z' }} />);
    expect(container.textContent).toBe('');
  }
});
