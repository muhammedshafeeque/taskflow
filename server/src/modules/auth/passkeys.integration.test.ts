/**
 * AUT-176: recovery codes, passkeys (second step and passwordless sign-in) and two-factor for customer portal users.
 * A stand-in authenticator below makes real P-256 keys and signs like a browser would.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from './user.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import * as authService from './auth.service';
import * as twoFactor from './twoFactor.service';
import { allowedOrigins, newChallenge, rpId, verifyAssertion, verifyRegistration } from './webauthn';
import { hotp } from '../../services/totp';
import { notifyUser } from '../notifications/notificationDispatch.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

// ── A stand-in authenticator ──────────────────────────────────────────────

function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('unsupported');
}
const b64 = (b: Buffer) => b.toString('base64url');
const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();

class FakeKey {
  keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  id = crypto.randomBytes(16);
  count = 0;
  origin = allowedOrigins()[0];
  get credentialId() {
    return b64(this.id);
  }
  private clientData(type: string, challenge: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin }));
  }
  create(challenge: string) {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.id.length);
    const authData = Buffer.concat([sha256(rpId()), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, this.id, cose]);
    const attestationObject = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: this.credentialId, rawId: this.credentialId, type: 'public-key', response: { clientDataJSON: b64(this.clientData('webauthn.create', challenge)), attestationObject: b64(attestationObject) } };
  }
  get(challenge: string, opts: { uv?: boolean; userHandle?: string } = {}) {
    this.count += 1;
    const c = Buffer.alloc(4);
    c.writeUInt32BE(this.count);
    const authData = Buffer.concat([sha256(rpId()), Buffer.from([opts.uv === false ? 0x01 : 0x05]), c]);
    const clientData = this.clientData('webauthn.get', challenge);
    const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientData)]), { key: this.keys.privateKey, dsaEncoding: 'der' });
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature), ...(opts.userHandle ? { userHandle: opts.userHandle } : {}) },
    };
  }
}

// ── Test server ───────────────────────────────────────────────────────────

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let userId = '';
const PASSWORD = 'Correct-Horse-1';

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const tokenFor = async (id: string) => (await authService.completeTaskflowLogin(id)).tokens.accessToken;
const totpNow = (secret: string) => hotp(secret, Math.floor(Date.now() / 1000 / 30));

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
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const u = await User.create({ email: 'ana@example.com', name: 'Ana Silva', password: PASSWORD, mustChangePassword: false, role: 'user' });
  userId = String(u._id);
});

describe('WebAuthn checks (AUT-176)', () => {
  it('accepts a real signature and refuses another site, a changed challenge or a copied key', () => {
    const key = new FakeKey();
    // Real challenges are base64url of random bytes.
    const [c1, c2, c3, c4, c5, c6, other] = Array.from({ length: 7 }, () => newChallenge());
    const reg = verifyRegistration(key.create(c1).response, c1);
    expect(reg.credentialId).toBe(key.credentialId);
    expect(reg.key.alg).toBe(-7);
    const stored = { ...reg.key, signCount: 0 };
    expect(verifyAssertion(key.get(c2).response, c2, stored).signCount).toBe(1);
    expect(() => verifyAssertion(key.get(c3).response, other, stored)).toThrow(/another sign-in/);
    expect(() => verifyAssertion(key.get(c4).response, c4, { ...stored, signCount: 99 })).toThrow(/copied/);
    const evil = new FakeKey();
    evil.origin = 'https://evil.example';
    expect(() => verifyRegistration(evil.create(c5).response, c5)).toThrow(/another site/);
    const stranger = new FakeKey();
    expect(() => verifyAssertion(stranger.get(c6).response, c6, stored)).toThrow(/could not be verified/);
  });
});

describe('passkeys (AUT-176)', () => {
  async function addPasskey(token: string, key: FakeKey, proof: Record<string, string> = { password: PASSWORD }) {
    const opts = await call('POST', '/auth/passkeys/options', {}, token);
    expect(opts.status).toBe(200);
    return call('POST', '/auth/passkeys', { token: opts.body.data.token, name: 'Laptop', credential: key.create(opts.body.data.options.challenge), ...proof }, token);
  }

  it('adds a passkey only with the password, then asks for it as the second step', async () => {
    const token = await tokenFor(userId);
    const key = new FakeKey();
    expect((await addPasskey(token, key, { password: 'wrong' })).status).toBe(401);
    const added = await addPasskey(token, key);
    expect(added.status).toBe(201);
    expect(added.body.data.name).toBe('Laptop');
    expect((await User.findById(userId).lean())!.passkeyCount).toBe(1);
    expect((await addPasskey(token, key)).status).toBe(409);

    const login = await call('POST', '/auth/login', { email: 'ana@example.com', password: PASSWORD });
    expect(login.body.data.twoFactorRequired).toBe(true);
    expect(login.body.data.methods).toEqual(['passkey']);
    const opts = await call('POST', '/auth/2fa/passkey/options', { challengeToken: login.body.data.challengeToken });
    expect(opts.body.data.options.allowCredentials).toHaveLength(1);
    const body = { challengeToken: login.body.data.challengeToken, token: opts.body.data.token, credential: key.get(opts.body.data.options.challenge) };
    const ok = await call('POST', '/auth/2fa/passkey/verify', body);
    expect(ok.status).toBe(200);
    expect(ok.body.data.tokens.accessToken).toBeTruthy();
    // The same answer can't be used twice.
    expect((await call('POST', '/auth/2fa/passkey/verify', body)).status).toBe(401);
  });

  it('signs in without a password when the passkey was unlocked on the device', async () => {
    const token = await tokenFor(userId);
    const key = new FakeKey();
    await addPasskey(token, key);
    const handle = Buffer.from(userId).toString('base64url');

    const noUv = await call('POST', '/auth/passkey/login/options', {});
    const refused = await call('POST', '/auth/passkey/login', { token: noUv.body.data.token, credential: key.get(noUv.body.data.options.challenge, { uv: false, userHandle: handle }) });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/fingerprint, face or PIN/);

    const opts = await call('POST', '/auth/passkey/login/options', {});
    const ok = await call('POST', '/auth/passkey/login', { token: opts.body.data.token, credential: key.get(opts.body.data.options.challenge, { userHandle: handle }) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.user.id).toBe(userId);

    const unknown = new FakeKey();
    const opts2 = await call('POST', '/auth/passkey/login/options', {});
    expect((await call('POST', '/auth/passkey/login', { token: opts2.body.data.token, credential: unknown.get(opts2.body.data.options.challenge) })).status).toBe(401);
  });

  it('renames and removes passkeys, and removing the last one drops the second step', async () => {
    const token = await tokenFor(userId);
    const added = await addPasskey(token, new FakeKey());
    const id = added.body.data.id;
    expect((await call('PATCH', `/auth/passkeys/${id}`, { name: 'Phone' }, token)).body.data.name).toBe('Phone');
    expect((await call('GET', '/auth/2fa/status', undefined, token)).body.data.passkeys.map((p: any) => p.name)).toEqual(['Phone']);
    const other = await User.create({ email: 'bo@example.com', name: 'Bo', password: PASSWORD, mustChangePassword: false, role: 'user' });
    expect((await call('DELETE', `/auth/passkeys/${id}`, undefined, await tokenFor(String(other._id)))).status).toBe(404);
    expect((await call('DELETE', `/auth/passkeys/${id}`, undefined, token)).status).toBe(200);
    expect((await User.findById(userId).lean())!.passkeyCount).toBe(0);
    const login = await call('POST', '/auth/login', { email: 'ana@example.com', password: PASSWORD });
    expect(login.body.data.tokens.accessToken).toBeTruthy();
  });
});

describe('recovery codes (AUT-176)', () => {
  it('hands out 10, counts what is left, warns when few are left and replaces them all', async () => {
    const token = await tokenFor(userId);
    const setup = await call('POST', '/auth/2fa/setup', {}, token);
    const on = await call('POST', '/auth/2fa/confirm', { code: totpNow(setup.body.data.secret) }, token);
    const codes: string[] = on.body.data.recoveryCodes;
    expect(codes).toHaveLength(10);
    expect((await call('GET', '/auth/2fa/status', undefined, token)).body.data).toMatchObject({ enabled: true, recoveryCodesLeft: 10, recoveryCodesLow: false });

    for (const code of codes.slice(0, 8)) expect(await twoFactor.verifyChallenge(twoFactor.issueChallenge(userId), code)).toBe(userId);
    const st = (await call('GET', '/auth/2fa/status', undefined, token)).body.data;
    expect(st).toMatchObject({ recoveryCodesLeft: 2, recoveryCodesLow: true });
    expect(notifyUser).toHaveBeenCalled();

    expect((await call('POST', '/auth/2fa/recovery-codes', { password: 'wrong' }, token)).status).toBe(401);
    const fresh = await call('POST', '/auth/2fa/recovery-codes', { password: PASSWORD }, token);
    expect(fresh.body.data.recoveryCodes).toHaveLength(10);
    await expect(twoFactor.verifyChallenge(twoFactor.issueChallenge(userId), codes[9])).rejects.toThrow();
    expect(await twoFactor.verifyChallenge(twoFactor.issueChallenge(userId), fresh.body.data.recoveryCodes[0])).toBe(userId);
  });
});

describe('two-factor for portal users (AUT-176)', () => {
  async function portalUser(email: string, requireTwoFactor = false) {
    const org = await CustomerOrg.create({ name: 'Client Co', slug: `client-${crypto.randomBytes(3).toString('hex')}`, contactEmail: 'ops@client.com', createdBy: new mongoose.Types.ObjectId(), requireTwoFactor });
    const u = await CustomerUser.create({
      customerOrgId: org._id, name: 'Cleo Ray', email, password: await bcrypt.hash(PASSWORD, 4), roleId: new mongoose.Types.ObjectId(), status: 'active', mustChangePassword: false, isOrgAdmin: true,
    });
    return { org, id: String(u._id) };
  }
  const portalLogin = (email: string) => call('POST', '/auth/login', { email, password: PASSWORD });

  it('sets up an authenticator app and asks for its code at sign-in', async () => {
    await portalUser('cleo@client.com');
    const first = await portalLogin('cleo@client.com');
    const token = first.body.data.tokens.accessToken;
    const setup = await call('POST', '/customer/auth/2fa/setup', {}, token);
    expect(setup.status).toBe(200);
    const on = await call('POST', '/customer/auth/2fa/confirm', { code: totpNow(setup.body.data.secret) }, token);
    expect(on.body.data.recoveryCodes).toHaveLength(10);

    const login = await portalLogin('cleo@client.com');
    expect(login.body.data.twoFactorRequired).toBe(true);
    expect(login.body.data.tokens).toBeUndefined();
    const bad = await call('POST', '/customer/auth/2fa/verify', { challengeToken: login.body.data.challengeToken, code: '000000' });
    expect(bad.status).toBe(401);
    const ok = await call('POST', '/customer/auth/2fa/verify', { challengeToken: login.body.data.challengeToken, code: on.body.data.recoveryCodes[0] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.user.userType).toBe('customer');
    expect(ok.body.data.tokens.accessToken).toBeTruthy();
    // The shared sign-in page sends portal codes to the same place as staff codes.
    const again = await portalLogin('cleo@client.com');
    const shared = await call('POST', '/auth/2fa/verify', { challengeToken: again.body.data.challengeToken, code: on.body.data.recoveryCodes[2] });
    expect(shared.body.data.user.userType).toBe('customer');
    // A portal challenge can't be checked as a staff one.
    await expect(twoFactor.verifyChallenge(login.body.data.challengeToken, on.body.data.recoveryCodes[1])).rejects.toThrow();
  });

  it("holds portal users to their organisation's requirement until they set it up", async () => {
    const { org } = await portalUser('dee@client.com', true);
    const token = (await portalLogin('dee@client.com')).body.data.tokens.accessToken;
    const blocked = await call('GET', '/customer/team', undefined, token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.data.code).toBe('TWO_FACTOR_SETUP_REQUIRED');
    expect((await call('GET', '/customer/auth/me', undefined, token)).status).toBe(200);
    expect((await call('GET', '/customer/auth/2fa', undefined, token)).body.data.requiredBy).toBe('organisation');

    const setup = await call('POST', '/customer/auth/2fa/setup', {}, token);
    await call('POST', '/customer/auth/2fa/confirm', { code: totpNow(setup.body.data.secret) }, token);
    expect((await call('GET', '/customer/team', undefined, token)).status).not.toBe(403);
    // While it is required, it can't be switched off.
    expect((await call('POST', '/customer/auth/2fa/disable', { code: '123456' }, token)).status).toBe(403);
    // The organisation's admin can lift the requirement.
    const lifted = await call('PATCH', '/customer/auth/organisation/two-factor', { required: false }, token);
    expect(lifted.body.data).toEqual({ required: false, requiredBy: null });
    expect((await CustomerOrg.findById(org._id).lean())!.requireTwoFactor).toBe(false);
  });
  // AUT-323: portal users add passkeys, sign in with one, use one as the second step, and meet the requirement with one.
  it('lets portal users add passkeys, sign in with them and meet a two-factor requirement', async () => {
    const { id } = await portalUser('eve@client.com', true);
    const token = (await portalLogin('eve@client.com')).body.data.tokens.accessToken;
    expect((await call('GET', '/customer/team', undefined, token)).status).toBe(403);
    const key = new FakeKey();
    const opts = await call('POST', '/customer/auth/passkeys/options', {}, token);
    expect(opts.status).toBe(200);
    expect(opts.body.data.options.user.id).toBe(Buffer.from(`c:${id}`).toString('base64url'));
    // A portal registration can't be finished on the staff route.
    const staffTry = await call('POST', '/auth/passkeys', { token: opts.body.data.token, name: 'x', credential: key.create(opts.body.data.options.challenge), password: PASSWORD }, await tokenFor(userId));
    expect(staffTry.status).toBe(401);
    expect((await call('POST', '/customer/auth/passkeys', { token: opts.body.data.token, name: 'Mac', credential: key.create(opts.body.data.options.challenge), password: 'wrong' }, token)).status).toBe(401);
    const opts2 = await call('POST', '/customer/auth/passkeys/options', {}, token);
    const added = await call('POST', '/customer/auth/passkeys', { token: opts2.body.data.token, name: 'Mac', credential: key.create(opts2.body.data.options.challenge), password: PASSWORD }, token);
    expect(added.status).toBe(201);
    expect((await CustomerUser.findById(id).lean())!.passkeyCount).toBe(1);
    // The passkey meets the organisation's requirement.
    expect((await call('GET', '/customer/team', undefined, token)).status).not.toBe(403);
    expect((await call('GET', '/customer/auth/2fa', undefined, token)).body.data.passkeys.map((p: any) => p.name)).toEqual(['Mac']);
    expect((await call('PATCH', `/customer/auth/passkeys/${added.body.data.id}`, { name: 'MacBook' }, token)).body.data.name).toBe('MacBook');
    // Staff can't see or remove it.
    expect((await call('GET', '/auth/2fa/status', undefined, await tokenFor(userId))).body.data.passkeys).toEqual([]);

    // Second step after the password.
    const login = await portalLogin('eve@client.com');
    expect(login.body.data.methods).toEqual(['passkey']);
    const o2 = await call('POST', '/auth/2fa/passkey/options', { challengeToken: login.body.data.challengeToken });
    const ok = await call('POST', '/auth/2fa/passkey/verify', { challengeToken: login.body.data.challengeToken, token: o2.body.data.token, credential: key.get(o2.body.data.options.challenge) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.user.userType).toBe('customer');

    // Passwordless.
    const o3 = await call('POST', '/auth/passkey/login/options', {});
    const pw = await call('POST', '/auth/passkey/login', { token: o3.body.data.token, credential: key.get(o3.body.data.options.challenge, { userHandle: Buffer.from(`c:${id}`).toString('base64url') }) });
    expect(pw.status).toBe(200);
    expect(pw.body.data.user).toMatchObject({ id, userType: 'customer' });
    // A staff handle on a portal passkey is refused.
    const o4 = await call('POST', '/auth/passkey/login/options', {});
    expect((await call('POST', '/auth/passkey/login', { token: o4.body.data.token, credential: key.get(o4.body.data.options.challenge, { userHandle: Buffer.from(id).toString('base64url') }) })).status).toBe(401);

    // The last passkey stays while it is the only second step and two-factor is required.
    const del = await call('DELETE', `/customer/auth/passkeys/${added.body.data.id}`, undefined, token);
    expect(del.status).toBe(403);
    await CustomerOrg.updateMany({}, { $set: { requireTwoFactor: false } });
    expect((await call('DELETE', `/customer/auth/passkeys/${added.body.data.id}`, undefined, token)).status).toBe(200);
    expect((await CustomerUser.findById(id).lean())!.passkeyCount).toBe(0);
  });
});
