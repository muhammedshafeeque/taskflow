/**
 * AUT-177: a workspace's own OpenID Connect sign-in (with a stand-in provider that signs real RS256 ID tokens),
 * allowed domains, group → role mapping, SSO-only with break-glass, and SCIM provisioning.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../../routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { User } from '../user.model';
import { Role } from '../../roles/role.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { forgetAccessRules } from '../accessProfile';
import * as authService from '../auth.service';
import { forgetProviderCache } from './oidc';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const PASSWORD = 'Correct-Horse-1';
let mongo: MongoMemoryServer;
let server: Server;
let idp: Server;
let base = '';
let idpBase = '';
let orgId = '';
let adminId = '';
let engRoleId = '';
let adminToken = '';

// ── Stand-in identity provider ─────────────────────────────────────────────
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const codes = new Map<string, { claims: Record<string, unknown>; challenge: string; nonce: string; signWith?: crypto.KeyObject }>();
function idToken(claims: Record<string, unknown>, key: crypto.KeyObject = keys.privateKey) {
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${head}.${body}.${crypto.sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}
function startIdp() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.get('/.well-known/openid-configuration', (_req, res) =>
    res.json({ issuer: idpBase, authorization_endpoint: `${idpBase}/authorize`, token_endpoint: `${idpBase}/token`, jwks_uri: `${idpBase}/jwks` })
  );
  app.get('/jwks', (_req, res) => res.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] }));
  app.post('/token', (req, res) => {
    const entry = codes.get(String(req.body.code));
    codes.delete(String(req.body.code));
    if (!entry || req.body.client_secret !== 's3cret') return res.status(400).json({ error: 'invalid_grant' });
    const challenge = crypto.createHash('sha256').update(String(req.body.code_verifier)).digest('base64url');
    if (challenge !== entry.challenge) return res.status(400).json({ error: 'invalid_grant' });
    const now = Math.floor(Date.now() / 1000);
    res.json({ id_token: idToken({ iss: idpBase, aud: 'atrium-client', iat: now, exp: now + 300, nonce: entry.nonce, ...entry.claims }, entry.signWith) });
  });
  idp = app.listen(0);
  idpBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
}

async function call(method: string, path: string, body?: unknown, opts: { token?: string; scim?: string } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': opts.scim ? 'application/scim+json' : 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.scim ? { Authorization: `Bearer ${opts.scim}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, location: res.headers.get('location') ?? '', body: (await res.json().catch(() => ({}))) as { message?: string; data?: any; [k: string]: any } };
}

/** Runs a whole SSO sign-in as the browser would; returns where the app was sent back to. */
async function ssoSignIn(claims: Record<string, unknown>, opts: { signWith?: crypto.KeyObject; replay?: boolean } = {}) {
  const start = await call('GET', '/auth/sso/acme/start');
  expect(start.status).toBe(302);
  const auth = new URL(start.location);
  expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
  const code = crypto.randomBytes(8).toString('hex');
  codes.set(code, { claims, challenge: auth.searchParams.get('code_challenge')!, nonce: auth.searchParams.get('nonce')!, signWith: opts.signWith });
  const back = await call('GET', `/auth/sso/acme/callback?code=${code}&state=${encodeURIComponent(auth.searchParams.get('state')!)}`);
  if (opts.replay) {
    codes.set(code, { claims, challenge: auth.searchParams.get('code_challenge')!, nonce: auth.searchParams.get('nonce')! });
    return call('GET', `/auth/sso/acme/callback?code=${code}&state=${encodeURIComponent(auth.searchParams.get('state')!)}`);
  }
  return back;
}
async function exchange(location: string) {
  const code = new URL(location).searchParams.get('code');
  return (await call('POST', '/auth/oauth/exchange', { code })).body.data;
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
  startIdp();
});
afterAll(async () => {
  server?.close();
  idp?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  forgetAccessRules();
  forgetProviderCache();
  await mongoose.connection.dropDatabase();
  const eng = await Role.create({ name: 'Engineer', permissions: ['taskflow.hr.employee.read'] });
  engRoleId = String(eng._id);
  const admin = await User.create({ email: 'admin@acme.test', name: 'Ada Admin', password: PASSWORD, mustChangePassword: false, role: 'admin' });
  adminId = String(admin._id);
  const org = await Organization.create({ name: 'Acme', slug: 'acme', createdBy: admin._id });
  orgId = String(org._id);
  await OrganizationMember.create({ organization: org._id, user: admin._id, role: 'org_admin', status: 'active' });
  adminToken = (await authService.completeTaskflowLogin(adminId)).tokens.accessToken;
  const made = await call(
    'POST',
    '/core/sso/connections',
    { slug: 'acme', name: 'Acme Okta', issuer: idpBase, clientId: 'atrium-client', clientSecret: 's3cret', allowedDomains: ['acme.test'], enabled: true, groupRoles: [{ group: 'eng', roleId: engRoleId }] },
    { token: adminToken }
  );
  expect(made.status).toBe(201);
  expect(made.body.data).toMatchObject({ slug: 'acme', hasClientSecret: true, redirectUri: expect.stringMatching(/\/api\/auth\/sso\/acme\/callback$/) });
  expect(made.body.data.clientSecret).toBeUndefined();
});

describe('workspace SSO (AUT-177)', () => {
  it('signs a new person in, creates their account in the workspace with their group role', async () => {
    const back = await ssoSignIn({ sub: 'okta-1', email: 'jo@acme.test', email_verified: true, name: 'Jo Lee', groups: ['eng'] });
    expect(back.location).toMatch(/\/auth\/oauth-callback\?code=/);
    const data = await exchange(back.location);
    expect(data.tokens.accessToken).toBeTruthy();
    const jo = await User.findOne({ email: 'jo@acme.test' }).lean();
    expect(jo).toMatchObject({ provider: 'sso', name: 'Jo Lee' });
    expect(String(jo!.roleId)).toBe(engRoleId);
    expect(await OrganizationMember.exists({ organization: orgId, user: jo!._id, status: 'active' })).toBeTruthy();
    // Next time: the same account, by the provider's id.
    await ssoSignIn({ sub: 'okta-1', email: 'jo@acme.test', name: 'Jo Lee' });
    expect(await User.countDocuments({ email: 'jo@acme.test' })).toBe(1);
  });

  it('refuses other domains, a replayed sign-in and a forged token', async () => {
    expect((await ssoSignIn({ sub: 'x', email: 'eve@evil.test' })).location).toMatch(/reason=domain_not_allowed/);
    expect((await ssoSignIn({ sub: 'okta-2', email: 'kim@acme.test' }, { replay: true })).location).toMatch(/reason=expired/);
    expect((await ssoSignIn({ sub: 'okta-3', email: 'max@acme.test' }, { signWith: otherKeys.privateKey })).location).toMatch(/reason=oauth_failed/);
    expect(await User.exists({ email: 'max@acme.test' })).toBeNull();
    expect((await call('GET', '/auth/sso/nope/start')).location).toMatch(/\/auth\/error/);
  });

  it('links an existing account in its domain, then enforces SSO only except for break-glass people', async () => {
    await User.create({ email: 'bob@acme.test', name: 'Bob', password: PASSWORD, mustChangePassword: false, role: 'user' });
    await exchange((await ssoSignIn({ sub: 'okta-bob', email: 'bob@acme.test', email_verified: true })).location);
    expect((await User.findOne({ email: 'bob@acme.test' }).lean())!.ssoIdentities![0].subject).toBe('okta-bob');

    const [conn] = (await call('GET', '/core/sso/connections', undefined, { token: adminToken })).body.data;
    expect((await call('PATCH', `/core/sso/connections/${conn._id}`, { ssoOnly: true }, { token: adminToken })).status).toBe(400);
    expect((await call('PATCH', `/core/sso/connections/${conn._id}`, { ssoOnly: true, breakGlassUserIds: [adminId] }, { token: adminToken })).status).toBe(200);

    const bob = await call('POST', '/auth/login', { email: 'bob@acme.test', password: PASSWORD });
    expect(bob.status).toBe(403);
    expect(bob.body.data).toMatchObject({ code: 'SSO_ONLY', slug: 'acme' });
    expect((await call('POST', '/auth/login', { email: 'admin@acme.test', password: PASSWORD })).status).toBe(200);
    expect((await call('POST', '/auth/sso/discover', { email: 'someone@ACME.test' })).body.data).toMatchObject({ slug: 'acme', name: 'Acme Okta' });
    expect((await call('POST', '/auth/sso/discover', { email: 'someone@other.test' })).body.data).toBeNull();
  });

  it("won't let someone map a group to a role they couldn't hand out themselves", async () => {
    const lead = await Role.create({ name: 'Settings only', permissions: ['taskflow.platform.settings.manage'] });
    const owner = await User.create({ email: 'owner@acme.test', name: 'Owner', password: PASSWORD, mustChangePassword: false, role: 'user', roleId: lead._id });
    await OrganizationMember.create({ organization: orgId, user: owner._id, role: 'org_member', status: 'active' });
    const token = (await authService.completeTaskflowLogin(String(owner._id))).tokens.accessToken;
    const [conn] = (await call('GET', '/core/sso/connections', undefined, { token })).body.data;
    expect((await call('PATCH', `/core/sso/connections/${conn._id}`, { groupRoles: [{ group: 'admins', roleId: engRoleId }] }, { token })).status).toBe(403);
  });

  it('provisions and removes people through SCIM', async () => {
    const [conn] = (await call('GET', '/core/sso/connections', undefined, { token: adminToken })).body.data;
    const { token: scim } = (await call('POST', `/core/sso/connections/${conn._id}/scim-token`, {}, { token: adminToken })).body.data;
    expect((await call('GET', '/scim/v2/Users', undefined, { scim: 'scim_wrong' })).status).toBe(401);

    const made = await call('POST', '/scim/v2/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'carol@acme.test', name: { givenName: 'Carol', familyName: 'Diaz' }, active: true }, { scim });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ userName: 'carol@acme.test', active: true, displayName: 'Carol Diaz' });
    expect((await call('POST', '/scim/v2/Users', { userName: 'carol@acme.test' }, { scim })).status).toBe(409);
    expect((await call('POST', '/scim/v2/Users', { userName: 'zed@other.test' }, { scim })).status).toBe(400);

    const list = await call('GET', `/scim/v2/Users?filter=${encodeURIComponent('userName eq "carol@acme.test"')}`, undefined, { scim });
    expect(list.body).toMatchObject({ totalResults: 1, Resources: [expect.objectContaining({ id: made.body.id })] });

    // Their first SSO sign-in links to the account SCIM made.
    await exchange((await ssoSignIn({ sub: 'okta-carol', email: 'carol@acme.test' })).location);
    expect(await User.countDocuments({ email: 'carol@acme.test' })).toBe(1);

    const off = await call('PATCH', `/scim/v2/Users/${made.body.id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'Replace', path: 'active', value: false }] }, { scim });
    expect(off.body.active).toBe(false);
    expect(await OrganizationMember.exists({ organization: orgId, user: made.body.id })).toBeNull();
    expect((await User.findById(made.body.id).lean())!.enabled).toBe(false);
    expect((await call('GET', `/scim/v2/Users/${made.body.id}`, undefined, { scim })).body.active).toBe(false);
    // Turned back on.
    expect((await call('PATCH', `/scim/v2/Users/${made.body.id}`, { Operations: [{ op: 'replace', value: { active: true } }] }, { scim })).body.active).toBe(true);

    // Someone outside the workspace is invisible here.
    const stranger = await User.create({ email: 'stranger@else.test', name: 'S', password: PASSWORD, mustChangePassword: false, role: 'user' });
    expect((await call('GET', `/scim/v2/Users/${stranger._id}`, undefined, { scim })).status).toBe(404);
  });
});
