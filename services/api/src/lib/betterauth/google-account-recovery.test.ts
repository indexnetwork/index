import { expect, it, vi } from 'vitest';
import { recoverUnclaimedGoogleAccount } from './google-account-recovery';

it('accepts a verified Google identity and normalizes its email', async () => {
  const verifyUnclaimedEmail = vi.fn();
  await recoverUnclaimedGoogleAccount({ sub: 'google-id', email: ' Person@Example.com ', email_verified: true }, { production: true, verifyUnclaimedEmail });
  expect(verifyUnclaimedEmail).toHaveBeenCalledWith('person@example.com');
});

it.each([
  { profile: { sub: 'id', email: 'person@example.com', email_verified: false }, production: true },
  { profile: { sub: 'id', email: 'person@example.com' }, production: true },
  { profile: { email: 'person@example.com', email_verified: true }, production: true },
  { profile: { sub: 'id', email_verified: true }, production: true },
  { profile: { sub: 'id', email: 'person@example.com', email_verified: true }, production: false },
  { profile: { sub: 'id', email: 'person@example.com', email_verified: true }, production: true, reviewerEmail: 'person@example.com' },
])('preserves the guard when identity or password policy is ineligible: %j', async ({ profile, ...options }) => {
  const verifyUnclaimedEmail = vi.fn();
  await recoverUnclaimedGoogleAccount(profile, { ...options, verifyUnclaimedEmail });
  expect(verifyUnclaimedEmail).not.toHaveBeenCalled();
});
