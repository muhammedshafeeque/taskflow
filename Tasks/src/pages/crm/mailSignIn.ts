// Microsoft 365 and Google sign-in for a personal mail sync mailbox (AUT-414).

export type OAuthChoice = { provider: string; label: string; available: boolean };

export const OAUTH_LABEL: Record<string, string> = { microsoft: 'Microsoft 365', google: 'Google' };

/** What to show when the sign-in sends the browser back to Email sync with its result in the address. */
export function signInNotice(result: string | null, message: string | null): { ok: boolean; text: string } | null {
  if (!result) return null;
  const ok = result === 'connected';
  return { ok, text: message || (ok ? 'Mailbox connected.' : 'The sign-in did not finish.') };
}

/** Send the browser to the provider's sign-in page. */
export function openSignIn(url: string): void {
  window.location.assign(url);
}
