/**
 * Microsoft 365 and Google sign-in for mail over IMAP and SMTP (XOAUTH2), shared by support mailboxes (AUT-358) and
 * personal mail sync accounts (AUT-414): the two providers' settings, the sign-in address with PKCE, the token calls
 * and reading which account signed in. The app registrations are the ones used for signing in to the app
 * (AZURE_AD_CLIENT_ID / GOOGLE_CLIENT_ID); each callback needs adding to them as a redirect URI.
 */
import crypto from 'crypto';
import { env } from '../../config/env';

export type MailProvider = 'microsoft' | 'google';
export const MAIL_PROVIDERS: MailProvider[] = ['microsoft', 'google'];
export const MAIL_PROVIDER_LABEL: Record<MailProvider, string> = { microsoft: 'Microsoft 365', google: 'Google' };

export const isMailProvider = (p: unknown): p is MailProvider => MAIL_PROVIDERS.includes(p as MailProvider);

export function mailProvider(p: MailProvider) {
  if (p === 'microsoft') {
    return {
      clientId: env.azureAdClientId,
      clientSecret: env.azureAdClientSecret,
      authorize: env.msTokenEndpoint.replace(/\/token$/, '/authorize'),
      token: env.msTokenEndpoint,
      scope: 'openid email offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
      imap: { host: 'outlook.office365.com', port: 993, secure: true },
      smtp: { host: 'smtp.office365.com', port: 587, secure: false },
      extra: { prompt: 'select_account' } as Record<string, string>,
    };
  }
  return {
    clientId: env.googleClientId,
    clientSecret: env.googleClientSecret,
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'openid email https://mail.google.com/',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    // Google gives a refresh token only with offline access, and again only when asked to show consent.
    extra: { access_type: 'offline', prompt: 'consent' } as Record<string, string>,
  };
}

/** Which sign-ins this server can offer: the app registration has to be set. */
export function mailOAuthProviders(): Array<{ provider: MailProvider; label: string; available: boolean }> {
  return MAIL_PROVIDERS.map((p) => ({ provider: p, label: MAIL_PROVIDER_LABEL[p], available: Boolean(mailProvider(p).clientId && mailProvider(p).clientSecret) }));
}

/** A fresh state and PKCE verifier, and the provider's sign-in address for them. */
export function mailOAuthStart(p: MailProvider, redirectUri: string): { state: string; verifier: string; url: string } {
  const cfg = mailProvider(p);
  const state = crypto.randomBytes(24).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: cfg.scope,
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...cfg.extra,
  });
  return { state, verifier, url: `${cfg.authorize}?${q.toString()}` };
}

export type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string; error_description?: string };

export async function mailTokenCall(p: MailProvider, body: Record<string, string>): Promise<TokenReply> {
  const cfg = mailProvider(p);
  const res = await fetch(cfg.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...body }).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as TokenReply;
  if (!res.ok || json.error) return { error: json.error || `http_${res.status}`, error_description: json.error_description };
  return json;
}

/** The id token came straight from the provider over TLS in the code exchange, so its claims are read, not re-verified. */
export function mailOAuthEmail(idToken?: string): string {
  try {
    const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    return String(claims.email || claims.preferred_username || claims.upn || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

/** How long to keep an access token: what the provider said, less a minute. */
export const tokenUntil = (expiresIn: unknown) => Date.now() + Math.max(60, Number(expiresIn) || 3600) * 1000 - 60_000;
