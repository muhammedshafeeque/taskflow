import { Link, useSearchParams } from 'react-router-dom';

/** What each reason from the server means for the person signing in (AUT-169, AUT-170). */
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  oauth_failed: 'The identity provider rejected the sign-in or it was cancelled.',
  no_user: 'No user was returned from the provider.',
  account_disabled: 'This account is switched off. Ask an administrator to turn it back on.',
  organisation_not_allowed: "Your Microsoft organisation isn't allowed to sign in here. Ask an administrator to add it in Core → Security.",
  organisation_not_set_up: 'Microsoft sign-in is not set up for any organisation yet. An administrator can add yours in Core → Security.',
  email_not_verified: 'Google has not verified this email address, so it cannot be linked to your existing account. Sign in with your password instead.',
  no_account: 'There is no account for this email. Ask an administrator for access.',
  // Workspace single sign-on (AUT-177).
  domain_not_allowed: "Your email's domain can't sign in with this single sign-on. Use your work email.",
  no_email: "Your sign-in provider didn't send an email address. Ask your administrator to include it.",
  account_exists: 'This email already has an account that single sign-on can’t take over. Sign in the usual way.',
  expired: 'This sign-in took too long or was already used. Start again.',
  provider_refused: 'Your sign-in provider did not sign you in.',
};

export default function OAuthError() {
  const [params] = useSearchParams();
  const reason = params.get('reason') ?? 'unknown';

  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 px-4">
      <h1 className="text-lg font-semibold text-[color:var(--text-primary)]">Sign-in failed</h1>
      <p className="text-sm text-[color:var(--text-muted)] text-center max-w-md">
        {OAUTH_ERROR_MESSAGES[reason] ?? `Reason: ${reason}`}
      </p>
      <Link to="/login" className="text-sm text-[color:var(--accent)] hover:underline">
        Back to login
      </Link>
    </div>
  );
}
