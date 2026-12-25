import passport from 'passport';
import { Strategy as GoogleStrategy, Profile } from 'passport-google-oauth20';
import { env } from '../../../config/env';
import { findOrCreateOAuthUser } from '../auth.service';

/** Google marks the email verified in the profile JSON (`email_verified`) and on the email entry (`verified`). */
export function emailIsVerified(profile: Pick<Profile, 'emails' | '_json'>): boolean {
  const json = (profile._json ?? {}) as { email_verified?: boolean | string };
  const entry = profile.emails?.[0] as { verified?: boolean | string } | undefined;
  return [json.email_verified, entry?.verified].some((v) => v === true || v === 'true');
}

if (env.googleClientId && env.googleClientSecret) {
  passport.use(
    'google',
    new GoogleStrategy(
      {
        clientID: env.googleClientId,
        clientSecret: env.googleClientSecret,
        callbackURL: env.googleCallbackUrl,
      },
      async (_accessToken, _refreshToken, profile: Profile, done) => {
        try {
          const email = profile.emails?.[0]?.value;
          if (!email) return done(new Error('No email returned from Google'), undefined);

          const user = await findOrCreateOAuthUser({
            provider: 'google',
            providerId: profile.id,
            email,
            name: profile.displayName || email.split('@')[0],
            avatarUrl: profile.photos?.[0]?.value ?? null,
            // Only a verified email may be linked to an existing account (AUT-169).
            emailVerified: emailIsVerified(profile),
          });
          return done(null, user as Parameters<typeof done>[1]);
        } catch (err) {
          return done(err as Error, undefined);
        }
      }
    )
  );
}
