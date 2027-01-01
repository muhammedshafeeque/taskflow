/**
 * AUT-169: Microsoft sign-in finds the account by Microsoft's object id and directory, only allowed directories may sign
 * in, and an email alone never takes over an existing account (Google needs a verified email to link).
 * AUT-170: Google and Microsoft sign-in go through the same last step as a password: disabled accounts are refused and
 * the authenticator code is asked for, unless Core → Security trusts the provider's own check.
 */
import crypto from 'crypto';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { env } from '../../config/env';
import { User, AuthProvider } from './user.model';
import * as authService from './auth.service';
import { microsoftSignInUser } from './strategies/microsoftOAuth.strategy';
import { emailIsVerified } from './strategies/google.strategy';
import { oauthSuccessHandler } from './oauth.controller';
import { readMicrosoftIdToken } from './microsoftIdentity';
import { updatePlatformSettings, getPlatformSettings } from '../platformSettings/platformSettings.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const OURS = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const admin = { id: '', permissions: [] } as never;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const saved = { tenant: env.azureAdTenantId, allowed: env.azureAdAllowedTenants, signup: env.isPublicSignupEnabled };

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
const oid = () => crypto.randomUUID();
const msSignIn = (claims: { oid: string; tid: string; email?: string; name?: string }) =>
  microsoftSignInUser({ id_token: idToken(claims) }, { id: claims.oid, displayName: claims.name });

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

/** Runs the Passport success step for a user and returns where it sends the browser. */
async function callbackRedirect(userId: string): Promise<string> {
  let location = '';
  const res = { redirect: (to: string) => void (location = to) } as unknown as Response;
  await oauthSuccessHandler({ user: { _id: userId, userType: 'taskflow' } } as unknown as Request, res);
  return location;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  Object.assign(env, { azureAdTenantId: saved.tenant, azureAdAllowedTenants: saved.allowed, isPublicSignupEnabled: saved.signup });
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await User.syncIndexes();
  Object.assign(env, { azureAdTenantId: 'common', azureAdAllowedTenants: [], isPublicSignupEnabled: true });
  await updatePlatformSettings({ microsoftAllowedTenants: [], ssoTrustsProviderMfa: false, requireTwoFactor: false }, admin);
});

describe('Microsoft sign-in (AUT-169)', () => {
  it('reads the object id and directory from the ID token, and nothing from a token without them', () => {
    expect(readMicrosoftIdToken(idToken({ oid: OURS.toUpperCase(), tid: OTHER, preferred_username: 'Ana@Example.com', name: 'Ana' }))).toEqual({
      oid: OURS,
      tid: OTHER,
      email: 'ana@example.com',
      name: 'Ana',
    });
    expect(readMicrosoftIdToken(idToken({ oid: 'x', tid: OTHER }))).toBeNull();
    expect(readMicrosoftIdToken('not-a-token')).toBeNull();
    expect(readMicrosoftIdToken(undefined)).toBeNull();
  });

  it('lets nobody in from "common" until an organisation is allowed, then only that organisation', async () => {
    await expect(msSignIn({ oid: oid(), tid: OURS, email: 'new@ours.com' })).rejects.toMatchObject({ statusCode: 403, details: { code: 'SSO_TENANT_NOT_SET_UP' } });
    await updatePlatformSettings({ microsoftAllowedTenants: `${OURS.toUpperCase()}, ` }, admin);
    expect((await getPlatformSettings()).microsoftAllowedTenants).toEqual([OURS]);
    const user = await msSignIn({ oid: oid(), tid: OURS, email: 'new@ours.com', name: 'New' });
    expect(user).toMatchObject({ email: 'new@ours.com', provider: AuthProvider.MICROSOFT, microsoftTenantId: OURS });
    await expect(msSignIn({ oid: oid(), tid: OTHER, email: 'x@other.com' })).rejects.toMatchObject({ details: { code: 'SSO_TENANT_NOT_ALLOWED' } });
    await expect(updatePlatformSettings({ microsoftAllowedTenants: ['contoso.com'] }, admin)).rejects.toThrow(/Not a Microsoft directory/);
  });

  it('allows the server\'s own directory, and the environment list', async () => {
    env.azureAdTenantId = OURS;
    expect((await msSignIn({ oid: oid(), tid: OURS, email: 'a@ours.com' })).email).toBe('a@ours.com');
    await expect(msSignIn({ oid: oid(), tid: OTHER, email: 'b@other.com' })).rejects.toMatchObject({ statusCode: 403 });
    env.azureAdAllowedTenants = [OTHER];
    expect((await msSignIn({ oid: oid(), tid: OTHER, email: 'b@other.com' })).email).toBe('b@other.com');
  });

  it('does not let an outside directory take over a staff account by its email', async () => {
    const staff = await User.create({ email: 'ceo@ours.com', name: 'CEO', password: 'Passw0rd!x', role: 'user', mustChangePassword: false });
    await updatePlatformSettings({ microsoftAllowedTenants: [OURS] }, admin);
    // The attacker's own directory sets their account's email to the CEO's.
    await expect(msSignIn({ oid: oid(), tid: OTHER, email: 'ceo@ours.com' })).rejects.toMatchObject({ statusCode: 403 });
    let row = await User.findById(staff._id).lean();
    expect(row?.microsoftId).toBeUndefined();
    expect(row?.provider).toBe(AuthProvider.LOCAL);

    // From the allowed directory the account is linked, by object id and directory.
    const realOid = oid();
    expect(String((await msSignIn({ oid: realOid, tid: OURS, email: 'ceo@ours.com' }))._id)).toBe(String(staff._id));
    row = await User.findById(staff._id).lean();
    expect(row).toMatchObject({ microsoftId: realOid, microsoftTenantId: OURS });

    // Later sign-ins find it by the object id, even when the email changed; the same id from another directory is refused.
    expect(String((await msSignIn({ oid: realOid, tid: OURS, email: 'renamed@ours.com' }))._id)).toBe(String(staff._id));
    await updatePlatformSettings({ microsoftAllowedTenants: [OURS, OTHER] }, admin);
    await expect(msSignIn({ oid: realOid, tid: OTHER, email: 'ceo@ours.com' })).rejects.toThrow(/another organisation/);
    // A second Microsoft account with the same email never moves the link.
    await expect(msSignIn({ oid: oid(), tid: OURS, email: 'ceo@ours.com' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('fills in the directory of an account linked before it was stored', async () => {
    const linkedOid = oid();
    const u = await User.create({ email: 'old@ours.com', name: 'Old', password: null, provider: AuthProvider.MICROSOFT, microsoftId: linkedOid, role: 'user', mustChangePassword: false });
    env.azureAdTenantId = OURS;
    await msSignIn({ oid: linkedOid, tid: OURS, email: 'old@ours.com' });
    expect((await User.findById(u._id).lean())?.microsoftTenantId).toBe(OURS);
  });

  it('refuses a token with no directory', async () => {
    await expect(microsoftSignInUser({}, { id: oid() })).rejects.toThrow(/did not return who signed in/);
  });
});

describe('Google sign-in links an existing account only with a verified email (AUT-169)', () => {
  it('refuses an unverified email and links a verified one', async () => {
    const staff = await User.create({ email: 'dev@ours.com', name: 'Dev', password: 'Passw0rd!x', role: 'user', mustChangePassword: false });
    const dto = { provider: 'google' as const, providerId: 'g-1', email: 'dev@ours.com', name: 'Dev' };
    // Not linked by itself: the person is offered to prove the account instead (AUT-316).
    await expect(authService.findOrCreateOAuthUser({ ...dto, emailVerified: false })).rejects.toMatchObject({ details: { code: 'SSO_LINK_PROOF', linkToken: expect.any(String) } });
    expect((await User.findById(staff._id).lean())?.googleId).toBeFalsy();
    expect(String((await authService.findOrCreateOAuthUser({ ...dto, emailVerified: true }))._id)).toBe(String(staff._id));
    expect(emailIsVerified({ emails: [{ value: 'a@b.c' }], _json: { email_verified: true } } as never)).toBe(true);
    expect(emailIsVerified({ emails: [{ value: 'a@b.c', verified: 'true' }], _json: {} } as never)).toBe(true);
    expect(emailIsVerified({ emails: [{ value: 'a@b.c' }], _json: {} } as never)).toBe(false);
  });
});

describe('two-factor and disabled accounts on every sign-in (AUT-170)', () => {
  const recovery = 'recovery-code-1';
  async function staffWith2fa() {
    return User.create({
      email: 'ops@ours.com',
      name: 'Ops',
      password: 'Passw0rd!x',
      role: 'user',
      mustChangePassword: false,
      twoFactorEnabled: true,
      twoFactorRecoveryHashes: [crypto.createHash('sha256').update(recovery).digest('hex')],
    });
  }

  it('asks Google and Microsoft sign-in for the authenticator code, and the code then finishes it', async () => {
    const u = await staffWith2fa();
    const step = await authService.beginTaskflowSignIn(String(u._id), 'sso');
    expect(step.tokens).toBeUndefined();
    expect(step.user).toMatchObject({ twoFactorRequired: true });

    // The browser gets a one-time code, and the exchange hands back the challenge, not tokens.
    const location = await callbackRedirect(String(u._id));
    expect(location).toContain('/auth/oauth-callback?code=');
    const code = new URL(location).searchParams.get('code');
    const exchanged = await post('/auth/oauth/exchange', { code });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.data.tokens).toBeUndefined();
    expect(exchanged.body.data.twoFactorRequired).toBe(true);

    const verified = await post('/auth/2fa/verify', { challengeToken: exchanged.body.data.challengeToken, code: recovery });
    expect(verified.status).toBe(200);
    expect(verified.body.data.tokens.accessToken).toBeTruthy();
  });

  it('skips the code for Google and Microsoft only when Core → Security trusts the provider', async () => {
    const u = await staffWith2fa();
    await updatePlatformSettings({ ssoTrustsProviderMfa: true }, admin);
    const sso = await authService.beginTaskflowSignIn(String(u._id), 'sso');
    expect(sso.tokens?.accessToken).toBeTruthy();
    // A password still needs the code.
    const pw = await authService.login({ email: 'ops@ours.com', password: 'Passw0rd!x' });
    expect(pw.user).toMatchObject({ twoFactorRequired: true });
  });

  it('signs in at once without two-factor, and refuses a disabled account on every path', async () => {
    const u = await User.create({ email: 'plain@ours.com', name: 'Plain', password: 'Passw0rd!x', role: 'user', mustChangePassword: false });
    expect((await authService.beginTaskflowSignIn(String(u._id), 'sso')).tokens?.accessToken).toBeTruthy();

    await User.updateOne({ _id: u._id }, { $set: { enabled: false } });
    await expect(authService.beginTaskflowSignIn(String(u._id), 'sso')).rejects.toMatchObject({ details: { code: 'ACCOUNT_DISABLED' } });
    await expect(authService.completeTaskflowLogin(String(u._id))).rejects.toThrow(/disabled/);
    await expect(authService.issueTaskflowTokensForOAuth(String(u._id))).rejects.toThrow(/disabled/);
    expect(await callbackRedirect(String(u._id))).toContain('/auth/error?reason=account_disabled');
  });

  it('runs the legacy Microsoft endpoint through the same rules', async () => {
    const u = await staffWith2fa();
    const linkedOid = oid();
    await User.updateOne({ _id: u._id }, { $set: { microsoftId: linkedOid, microsoftTenantId: OURS, provider: AuthProvider.MICROSOFT } });
    Object.assign(env, { azureAdTenantId: OURS, azureAdClientId: env.azureAdClientId || 'client', azureAdClientSecret: env.azureAdClientSecret || 'secret' });
    const realFetch = global.fetch;
    const tokenFor = (tid: string, email: string) =>
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () =>
        new Response(JSON.stringify({ access_token: 'at', id_token: idToken({ oid: linkedOid, tid, email }) }), { status: 200 })
      );
    try {
      tokenFor(OURS, 'ops@ours.com');
      const step = await authService.microsoftSso({ code: 'c', redirectUri: env.azureRedirectUri } as never);
      expect(step.user).toMatchObject({ twoFactorRequired: true });

      tokenFor(OTHER, 'ops@ours.com');
      await expect(authService.microsoftSso({ code: 'c', redirectUri: env.azureRedirectUri } as never)).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      global.fetch = realFetch;
    }
  });
});
