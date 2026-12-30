import crypto from 'crypto';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { putOneTime, takeOneTime } from './authOneTime.model';

const STATE_TTL_MS = 10 * 60 * 1000;

/** Allowed Microsoft OAuth redirect URIs (configured + frontend login). */
export function allowedMicrosoftRedirectUris(): string[] {
  const list = new Set<string>();
  const add = (u?: string) => {
    const v = (u || '').trim().replace(/\/$/, '');
    if (v) list.add(v);
  };
  add(env.azureRedirectUri);
  add(env.frontendUrl);
  add(`${env.frontendUrl.replace(/\/$/, '')}/login`);
  add(env.appUrl);
  for (const extra of (process.env.AZURE_REDIRECT_URI_ALLOWLIST || '').split(',')) {
    add(extra);
  }
  return [...list];
}

export function assertAllowedMicrosoftRedirectUri(redirectUri: string): string {
  const normalized = redirectUri.trim();
  const allowed = allowedMicrosoftRedirectUris();
  const ok = allowed.some(
    (a) => a === normalized || a === normalized.replace(/\/$/, '')
  );
  if (!ok) {
    throw new ApiError(400, 'redirectUri is not allowlisted');
  }
  return normalized;
}

/** The Microsoft `state`, bound to the redirect URI, kept in MongoDB so any API server can check it (AUT-315). */
export async function createMicrosoftOAuthState(redirectUri: string): Promise<string> {
  const state = crypto.randomBytes(24).toString('hex');
  await putOneTime('microsoft_state', state, { redirectUri }, STATE_TTL_MS);
  return state;
}

/** The redirect URI the state was made for, once; a reused or expired state gets null. */
export async function consumeMicrosoftOAuthState(state: string): Promise<string | null> {
  const data = await takeOneTime('microsoft_state', state);
  return data ? String(data.redirectUri) : null;
}
