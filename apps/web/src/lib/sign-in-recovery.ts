/** Return OAuth failures to login while retaining the page or MCP grant being opened. */
export function signInRecoveryURL(callbackURL: string, currentURL: string): string {
  const current = new URL(currentURL);
  const recovery = new URL('/login', current.origin);
  if (current.pathname === '/login') {
    recovery.search = current.search;
    recovery.searchParams.delete('error');
  } else {
    const callback = new URL(callbackURL, current.origin);
    if (callback.origin === current.origin && callback.pathname !== '/login') {
      recovery.searchParams.set('next', callback.pathname + callback.search + callback.hash);
    }
  }
  return recovery.toString();
}

/** Fixed copy only: never render provider-supplied error text from the URL. */
export function signInErrorMessage(error: string | null): string | null {
  if (!error) return null;
  if (error === 'account_not_linked') {
    return 'Google isn’t linked to your Index account yet. Send a sign-in link to the same email address you use with Google, then open it to verify your account. After that, you can sign in with Google.';
  }
  if (error === 'INVALID_TOKEN' || error === 'EXPIRED_TOKEN') {
    return 'this sign-in link has expired or was already used. send yourself a new one below.';
  }
  if (error === 'OTHER_BROWSER') {
    return 'this sign-in link was asked for in another browser. open it there, or send a new one below to sign in here.';
  }
  return 'Sign-in didn’t finish. Try again, or send yourself an email sign-in link below.';
}
