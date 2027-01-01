/**
 * AUT-316: Google and Microsoft sign-ins connected to an existing account.
 *
 * - From the profile: someone already signed in connects Google or Microsoft. The provider's own id (Google `sub`,
 *   Microsoft `oid` + directory) is linked to them, whatever email it carries.
 * - From a sign-in that matches an account by email but can't be linked automatically (Google hasn't verified the
 *   email, or the account was made with the other provider): they prove the account is theirs with its password or a
 *   one-time link sent to its email, and then it links. They sign in again afterwards, so two-factor still applies.
 * - On the profile they see and remove connected sign-ins. Every link and unlink is audited.
 *
 * Microsoft directories still have to be allowed (AUT-169) for both. Each app registration needs the callback below
 * added as a redirect URI.
 */
import crypto from 'crypto';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { AuthOneTime, hashKey, putOneTime, takeOneTime } from './authOneTime.model';
import { User, AuthProvider } from './user.model';
import { assertMicrosoftTenantAllowed, readMicrosoftIdToken } from './microsoftIdentity';
import { assertNotLocked, clearFailedSignIns, recordFailedSignIn } from './loginLockout';

export type SignInProvider = 'google' | 'microsoft';
const PROVIDERS: SignInProvider[] = ['google', 'microsoft'];
const LABEL: Record<SignInProvider, string> = { google: 'Google', microsoft: 'Microsoft' };
const STATE_TTL_MS = 10 * 60_000;
const PENDING_TTL_MS = 30 * 60_000;
const isProvider = (p: unknown): p is SignInProvider => PROVIDERS.includes(p as SignInProvider);
const fieldOf = (p: SignInProvider) => (p === 'microsoft' ? 'microsoftId' : 'googleId');

function providerConfig(p: SignInProvider) {
  if (p === 'microsoft') {
    return {
      clientId: env.azureAdClientId,
      clientSecret: env.azureAdClientSecret,
      authorize: env.msTokenEndpoint.replace(/\/token$/, '/authorize'),
      token: env.msTokenEndpoint,
      scope: 'openid profile email',
      extra: { prompt: 'select_account', response_mode: 'query' } as Record<string, string>,
    };
  }
  return {
    clientId: env.googleClientId,
    clientSecret: env.googleClientSecret,
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    extra: { prompt: 'select_account' } as Record<string, string>,
  };
}

export const connectCallbackUrl = (p: SignInProvider) => `${env.apiPublicUrl}/api/auth/connections/${p}/callback`;
const available = (p: SignInProvider) => Boolean(providerConfig(p).clientId && providerConfig(p).clientSecret);

export type LinkIdentity = { provider: SignInProvider; providerId: string; email: string; tenantId?: string };

/** What the profile shows: each provider, whether it's set up here, and the connected account's email. */
export async function connectionsOf(userId: string) {
  const u = await User.findById(userId).select('+password googleId microsoftId microsoftTenantId providerEmail email').lean();
  if (!u) throw new ApiError(404, 'User not found');
  return {
    hasPassword: Boolean(u.password),
    connections: PROVIDERS.map((p) => ({
      provider: p,
      label: LABEL[p],
      available: available(p),
      connected: Boolean(u[fieldOf(p)]),
      // One providerEmail is kept for both; it's the last one that signed in.
      email: u[fieldOf(p)] ? u.providerEmail ?? null : null,
    })),
  };
}

/** Link the provider's account to this person. Shared by the profile, the password proof and the emailed link. */
export async function applyLink(userId: string, id: LinkIdentity, via: 'profile' | 'password' | 'email', actorId = userId): Promise<void> {
  const field = fieldOf(id.provider);
  const tenantId = id.tenantId?.toLowerCase();
  if (id.provider === 'microsoft') await assertMicrosoftTenantAllowed(tenantId);
  const other = await User.findOne({ [field]: id.providerId, _id: { $ne: userId } }).select('_id').lean();
  if (other) throw new ApiError(409, `That ${LABEL[id.provider]} account is already connected to another account. Remove it there first.`);
  const me = await User.findById(userId).select(`${field} microsoftTenantId`).lean();
  if (!me) throw new ApiError(404, 'User not found');
  const current = me[field];
  if (current && current !== id.providerId) throw new ApiError(409, `Another ${LABEL[id.provider]} account is connected. Remove it first.`);
  await User.updateOne(
    { _id: userId },
    { $set: { [field]: id.providerId, providerEmail: id.email.toLowerCase().trim(), ...(id.provider === 'microsoft' ? { microsoftTenantId: tenantId } : {}) } }
  );
  logAudit({ userId: actorId, action: 'auth.sign_in_connected', resourceType: 'user', resourceId: userId, meta: { provider: id.provider, via, providerEmail: id.email.toLowerCase().trim() } });
}

/** Remove a connected sign-in, unless it's the only way this person can still sign in. */
export async function disconnect(userId: string, p: unknown): Promise<void> {
  if (!isProvider(p)) throw new ApiError(400, 'Choose Google or Microsoft');
  const field = fieldOf(p);
  const u = await User.findById(userId).select('+password googleId microsoftId provider').lean();
  if (!u) throw new ApiError(404, 'User not found');
  if (!u[field]) throw new ApiError(404, `${LABEL[p]} isn't connected`);
  const otherProvider = PROVIDERS.find((q) => q !== p && u[fieldOf(q)]);
  if (!u.password && !otherProvider) {
    throw new ApiError(400, `${LABEL[p]} is the only way you sign in. Set a password or connect another sign-in first.`);
  }
  const provider = u.provider === (p === 'microsoft' ? AuthProvider.MICROSOFT : AuthProvider.GOOGLE)
    ? otherProvider
      ? otherProvider === 'microsoft' ? AuthProvider.MICROSOFT : AuthProvider.GOOGLE
      : AuthProvider.LOCAL
    : u.provider;
  await User.updateOne({ _id: userId }, { $unset: { [field]: 1, ...(p === 'microsoft' ? { microsoftTenantId: 1 } : {}) }, $set: { provider } });
  logAudit({ userId, action: 'auth.sign_in_disconnected', resourceType: 'user', resourceId: userId, meta: { provider: p } });
}

/** Start connecting from the profile: the address of the provider's sign-in page. */
export async function startConnect(userId: string, p: unknown): Promise<string> {
  if (!isProvider(p)) throw new ApiError(400, 'Choose Google or Microsoft');
  if (!available(p)) throw new ApiError(400, `${LABEL[p]} sign-in is not set up on this server`);
  const cfg = providerConfig(p);
  const state = crypto.randomBytes(24).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  await putOneTime('signin_connect_state', state, { userId, provider: p, verifier }, STATE_TTL_MS);
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: connectCallbackUrl(p),
    scope: cfg.scope,
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...cfg.extra,
  });
  return `${cfg.authorize}?${q.toString()}`;
}

/** The claims of an ID token that this server just got from the provider's token endpoint over TLS. */
function claimsOf(idToken?: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Finish connecting from the profile. Returns the message for the profile page. */
export async function finishConnect(p: unknown, code: unknown, state: unknown): Promise<{ ok: boolean; message: string }> {
  const data = await takeOneTime('signin_connect_state', String(state ?? ''));
  if (!data || !isProvider(p) || data.provider !== p) return { ok: false, message: 'The link expired. Start again from your profile.' };
  if (!code) return { ok: false, message: `${LABEL[p]} sign-in was cancelled.` };
  const cfg = providerConfig(p);
  const res = await fetch(cfg.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'authorization_code', code: String(code), redirect_uri: connectCallbackUrl(p), code_verifier: String(data.verifier) }).toString(),
  });
  const reply = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
  if (!res.ok || reply.error) return { ok: false, message: `${LABEL[p]} refused the sign-in: ${reply.error_description || reply.error || res.status}` };
  let identity: LinkIdentity | null = null;
  if (p === 'microsoft') {
    const ms = readMicrosoftIdToken(reply.id_token);
    if (ms) identity = { provider: p, providerId: ms.oid, tenantId: ms.tid, email: ms.email ?? '' };
  } else {
    const c = claimsOf(reply.id_token);
    if (c && typeof c.sub === 'string') identity = { provider: p, providerId: c.sub, email: String(c.email ?? '') };
  }
  if (!identity) return { ok: false, message: `${LABEL[p]} did not say which account signed in.` };
  try {
    await applyLink(String(data.userId), identity, 'profile');
  } catch (err) {
    return { ok: false, message: err instanceof ApiError ? err.message : 'The sign-in could not be connected.' };
  }
  return { ok: true, message: `${LABEL[p]}${identity.email ? ` (${identity.email})` : ''} is connected. You can sign in with it now.` };
}

// ---- A sign-in that matched an account by email but can't link by itself ----

/** Kept for 30 minutes; the sign-in page sends the person to /auth/link?token=… with it. */
export async function createPendingLink(userId: string, id: LinkIdentity): Promise<string> {
  const token = crypto.randomBytes(24).toString('hex');
  await putOneTime('signin_link_pending', token, { userId, ...id }, PENDING_TTL_MS);
  return token;
}

async function peekPending(token: string) {
  if (!token) return null;
  const doc = await AuthOneTime.findOne({ kind: 'signin_link_pending', key: hashKey(token), expiresAt: { $gt: new Date() } }).lean();
  return doc ? (doc.data as { userId: string } & LinkIdentity) : null;
}

const maskEmail = (e: string) => e.replace(/^(.)[^@]*(@.*)$/, '$1***$2');

/** What the link page shows: which provider, the account's email (masked) and whether it has a password. */
export async function describePendingLink(token: string) {
  const p = await peekPending(token);
  if (!p) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  const u = await User.findById(p.userId).select('+password email').lean();
  if (!u) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  return { provider: p.provider, label: LABEL[p.provider], accountEmail: maskEmail(u.email), hasPassword: Boolean(u.password) };
}

/** Prove it with the account's password: wrong passwords count toward the lock, as on the sign-in page. */
export async function linkWithPassword(token: string, password: unknown, ip?: string) {
  const p = await peekPending(token);
  if (!p) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  const u = await User.findById(p.userId).select('+password +lockedUntil').lean();
  if (!u) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  if (!u.password) throw new ApiError(400, 'This account has no password. Send the link to its email instead.');
  assertNotLocked(u as { lockedUntil?: Date | null });
  const { passwordMatches } = await import('./auth.service');
  if (!(await passwordMatches(password, u.password))) {
    const { locked } = await recordFailedSignIn(String(u._id), 'wrong_password', ip);
    if (locked) assertNotLocked((await User.findById(u._id).select('+lockedUntil').lean()) as { lockedUntil?: Date | null });
    throw new ApiError(401, 'That password is not right');
  }
  await clearFailedSignIns(String(u._id));
  if (!(await takeOneTime('signin_link_pending', token))) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  await applyLink(String(u._id), { provider: p.provider, providerId: p.providerId, email: p.email, tenantId: p.tenantId }, 'password');
  return { linked: true, provider: p.provider };
}

/** Prove it by email: a one-time link goes to the account's own address, never to the provider's. */
export async function sendLinkEmail(token: string) {
  const p = await peekPending(token);
  if (!p) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  const u = await User.findById(p.userId).select('email name').lean();
  if (!u) throw new ApiError(404, 'This link has expired. Sign in again to start over.');
  const code = crypto.randomBytes(24).toString('hex');
  await putOneTime('signin_link_email', code, { pending: token }, PENDING_TTL_MS);
  const { sendConnectSignInEmail } = await import('../../services/email.service');
  await sendConnectSignInEmail(u.email, { name: u.name ?? '', provider: LABEL[p.provider], providerEmail: p.email, link: `${env.frontendUrl}/auth/link/confirm?code=${encodeURIComponent(code)}` });
  logAudit({ userId: String(u._id), action: 'auth.sign_in_connect_email_sent', resourceType: 'user', resourceId: String(u._id), meta: { provider: p.provider } });
  return { sentTo: maskEmail(u.email) };
}

export async function confirmLinkEmail(code: string) {
  const data = await takeOneTime('signin_link_email', code);
  const pending = data ? await takeOneTime('signin_link_pending', String(data.pending)) : null;
  if (!pending) throw new ApiError(404, 'This link has expired or was already used. Sign in again to start over.');
  const p = pending as { userId: string } & LinkIdentity;
  await applyLink(p.userId, { provider: p.provider, providerId: p.providerId, email: p.email, tenantId: p.tenantId }, 'email');
  return { linked: true, provider: p.provider };
}
