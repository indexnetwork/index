import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { social: vi.fn() } } }));
import { authClient } from '@/lib/auth-client';
vi.mock('@/app/landing/fonts', () => ({ ensureLandingFonts: () => {} }));
import AuthForm from './AuthForm';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('labels restricted password access and does not offer signup', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ emailPassword: true, emailPasswordRestricted: true }) }));
  render(<AuthForm />);
  fireEvent.click(await screen.findByRole('button', { name: 'reviewer password sign-in' }));
  expect(screen.queryByRole('button', { name: 'sign up' })).toBeNull();
});

it('still allows password signup against a development API', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ emailPassword: true, emailPasswordRestricted: false }) }));
  render(<AuthForm />);
  // Wait for the API probe before checking the development signup affordance.
  await screen.findByRole('button', { name: 'sign in with a password' });
  await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'reviewer password sign-in' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'sign in with a password' }));
  fireEvent.click(screen.getByRole('button', { name: 'sign up' }));
  expect(screen.getByRole('button', { name: 'create account' })).toBeInTheDocument();
});


it('returns Google callback failures to login with a recovery destination', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ providers: ['google'] }) }));
  vi.mocked(authClient.signIn.social).mockResolvedValue({ error: null } as never);
  render(<AuthForm callbackURL={window.location.origin + '/o/123'} />);
  fireEvent.click(await screen.findByRole('button', { name: /continue with google/i }));
  await vi.waitFor(() => expect(authClient.signIn.social).toHaveBeenCalledWith({
    provider: 'google',
    callbackURL: window.location.origin + '/o/123',
    errorCallbackURL: window.location.origin + '/login?next=%2Fo%2F123',
  }));
});

it('shows a returned Google initiation error and enables retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ providers: ['google'] }) }));
  vi.mocked(authClient.signIn.social).mockResolvedValue({ error: { message: 'Please retry Google sign-in' } } as never);
  render(<AuthForm />);
  fireEvent.click(await screen.findByRole('button', { name: /continue with google/i }));
  expect(await screen.findByText('Please retry Google sign-in')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /continue with google/i })).not.toBeDisabled();
});
