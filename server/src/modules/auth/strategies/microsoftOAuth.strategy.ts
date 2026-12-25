import passport from 'passport';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MicrosoftStrategy = require('passport-microsoft').Strategy;
import { env } from '../../../config/env';
import { ApiError } from '../../../utils/ApiError';
import { findOrCreateOAuthUser } from '../auth.service';
import { readMicrosoftIdToken } from '../microsoftIdentity';

type MicrosoftProfile = {
  id: string;
  displayName?: string;
  emails?: { value: string }[];
  _json?: { mail?: string; userPrincipalName?: string; photo?: string };
};

/**
 * Finds the Atrium account for a Microsoft sign-in (AUT-169). The account is Microsoft's object id plus directory from
 * the ID token, which Passport got straight from Microsoft's token endpoint; the email only names a new account or links
 * an existing one when the directory is allowed.
 */
export async function microsoftSignInUser(params: { id_token?: string }, profile: MicrosoftProfile) {
  const identity = readMicrosoftIdToken(params?.id_token);
  if (!identity) throw new ApiError(401, 'Microsoft sign-in failed: Microsoft did not return who signed in');
  const email = (identity.email ?? profile.emails?.[0]?.value ?? profile._json?.mail ?? profile._json?.userPrincipalName ?? '').trim();
  if (!email.includes('@')) throw new ApiError(400, 'No email returned from Microsoft');
  return findOrCreateOAuthUser({
    provider: 'microsoft',
    providerId: identity.oid,
    tenantId: identity.tid,
    email,
    name: profile.displayName || identity.name || email.split('@')[0],
    avatarUrl: profile._json?.photo ?? null,
  });
}

if (env.azureAdClientId && env.azureAdClientSecret) {
  passport.use(
    'microsoft-oauth',
    new MicrosoftStrategy(
      {
        clientID: env.azureAdClientId,
        clientSecret: env.azureAdClientSecret,
        callbackURL: env.microsoftOAuthCallbackUrl,
        tenant: env.azureAdTenantId || 'common',
        // openid: Microsoft then returns an ID token with the object id and directory.
        scope: ['openid', 'profile', 'email', 'user.read'],
      },
      // Five arguments: Passport then passes the token response (params), which holds the ID token.
      async (
        _accessToken: string,
        _refreshToken: string,
        params: { id_token?: string },
        profile: MicrosoftProfile,
        done: (err: Error | null, user?: unknown) => void
      ) => {
        try {
          return done(null, await microsoftSignInUser(params, profile));
        } catch (err) {
          return done(err as Error, undefined);
        }
      }
    )
  );
}
