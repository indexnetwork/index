import { expect, it } from 'vitest';
import { signInErrorMessage, signInRecoveryURL } from './sign-in-recovery';

it('preserves a normal login destination and clears a previous error', () => {
  const result = new URL(signInRecoveryURL('https://index.network/o/123', 'https://index.network/login?next=%2Fo%2F123&error=old'));
  expect(result.pathname).toBe('/login');
  expect(result.searchParams.get('next')).toBe('/o/123');
  expect(result.searchParams.has('error')).toBe(false);
});
it('preserves MCP authorization parameters', () => {
  const current = 'https://index.network/login?client_id=client&state=state&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback';
  expect(signInRecoveryURL(current, current)).toBe(current);
});
it('returns embedded sign-in to its destination through login', () => {
  const result = new URL(signInRecoveryURL('https://index.network/l/invite?from=link#details', 'https://index.network/l/invite'));
  expect(result.pathname).toBe('/login');
  expect(result.searchParams.get('next')).toBe('/l/invite?from=link#details');
});
it('does not preserve an external redirect target', () => {
  expect(signInRecoveryURL('https://external.example/', 'https://index.network/')).toBe('https://index.network/login');
});
it('explains account linking recovery without echoing unknown errors', () => {
  expect(signInErrorMessage('account_not_linked')).toContain('same email address you use with Google');
  expect(signInErrorMessage('<script>untrusted</script>')).not.toContain('untrusted');
  expect(signInErrorMessage(null)).toBeNull();
});
