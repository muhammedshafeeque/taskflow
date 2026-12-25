/**
 * AUT-169: who a Microsoft sign-in really is, and whether their directory may sign in here.
 *
 * A Microsoft account is identified by its object id (`oid`) together with its directory (`tid`). The email Microsoft
 * returns (`email`, `preferred_username`, `mail`, `userPrincipalName`) is set by each directory's own admin and is not
 * verified, so it is never enough on its own to find an Atrium account.
 */
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { getPlatformSettings } from '../platformSettings/platformSettings.service';

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Authorities that let in accounts from any directory. */
const MULTI_TENANT = new Set(['common', 'organizations', 'consumers']);

export type MicrosoftIdentity = {
  oid: string;
  tid: string;
  email?: string;
  name?: string;
};

/**
 * Claims of an ID token that this server just received from Microsoft's token endpoint over TLS (OpenID Connect
 * allows a confidential client to skip the signature check for a token it got directly from the token endpoint).
 * Never use this for a token that came from the browser.
 */
export function readMicrosoftIdToken(idToken: string | undefined | null): MicrosoftIdentity | null {
  if (!idToken || typeof idToken !== 'string') return null;
  const part = idToken.split('.')[1];
  if (!part) return null;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const oid = typeof claims.oid === 'string' ? claims.oid.toLowerCase() : '';
  const tid = typeof claims.tid === 'string' ? claims.tid.toLowerCase() : '';
  if (!TENANT_ID.test(oid) || !TENANT_ID.test(tid)) return null;
  const email = [claims.email, claims.preferred_username].find((v): v is string => typeof v === 'string' && v.includes('@'));
  return { oid, tid, email: email?.toLowerCase().trim(), name: typeof claims.name === 'string' ? claims.name : undefined };
}

/** The app's own directory when it is set up for one directory, else null. */
function configuredTenant(): string | null {
  const t = String(env.azureAdTenantId || 'common').trim().toLowerCase();
  return MULTI_TENANT.has(t) ? null : t;
}

/**
 * Refuses a directory that may not sign in. Allowed are: the app's own directory when AZURE_AD_TENANT_ID names one,
 * and the directories listed in AZURE_AD_ALLOWED_TENANTS or in Core → Security. A multi-tenant setup ("common") with
 * no list lets nobody in, because it would let in every Microsoft directory in the world.
 */
export async function assertMicrosoftTenantAllowed(tid: string | undefined | null): Promise<void> {
  const tenant = String(tid ?? '').trim().toLowerCase();
  if (!TENANT_ID.test(tenant)) throw new ApiError(401, 'Microsoft sign-in failed: Microsoft did not say which organisation the account belongs to');
  const own = configuredTenant();
  // A directory named by domain (contoso.onmicrosoft.com) can't be compared with the id; Microsoft only signs in its own
  // people (and guests it invited) at that directory's address, which is the one this server uses.
  if (own && (!TENANT_ID.test(own) || own === tenant)) return;
  const listed = new Set([...env.azureAdAllowedTenants, ...(await getPlatformSettings()).microsoftAllowedTenants]);
  if (listed.has(tenant)) return;
  if (!own && listed.size === 0) {
    throw new ApiError(403, 'Microsoft sign-in is not set up for any organisation yet. An admin can add your Microsoft directory id in Core → Security.', { code: 'SSO_TENANT_NOT_SET_UP' });
  }
  throw new ApiError(403, "Your Microsoft organisation isn't allowed to sign in here. Ask an admin to add it in Core → Security.", { code: 'SSO_TENANT_NOT_ALLOWED' });
}
