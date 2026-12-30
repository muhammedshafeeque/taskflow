import crypto from 'crypto';
import type { AuthTokens } from './auth.service';
import { putOneTime, takeOneTime } from './authOneTime.model';

/** What the browser gets for the code: the session, or the two-factor challenge to answer first (AUT-170). */
export type OAuthExchangeResult = { tokens: AuthTokens } | { twoFactorRequired: true; challengeToken: string; methods?: string[] };

const TTL_MS = 2 * 60 * 1000;

/**
 * A one-time code for the result of a Google or Microsoft sign-in, which the browser exchanges for it. Kept in
 * MongoDB (AUT-315), so the exchange works on any API server and after a restart.
 */
export async function issueOAuthExchangeCode(result: OAuthExchangeResult, userType: string): Promise<string> {
  const code = crypto.randomBytes(32).toString('hex');
  await putOneTime('oauth_code', code, { result, userType }, TTL_MS);
  return code;
}

/** The result for a code, once: a second exchange of the same code, or an expired one, gets null. */
export async function consumeOAuthExchangeCode(code: string): Promise<OAuthExchangeResult | null> {
  const data = await takeOneTime('oauth_code', code);
  return data ? (data.result as OAuthExchangeResult) : null;
}
