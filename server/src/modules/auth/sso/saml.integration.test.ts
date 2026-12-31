/**
 * AUT-324: SAML 2.0 workspace sign-in. A stand-in provider below signs real assertions with a test-only certificate;
 * a signed one signs in, an unsigned, tampered, wrongly signed, wrong-audience, unrequested or replayed one doesn't.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { SignedXml } from 'xml-crypto';
import { apiRoutes } from '../../../routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { User } from '../user.model';
import { Role } from '../../roles/role.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { forgetAccessRules } from '../accessProfile';
import * as authService from '../auth.service';
import { readIdpMetadata } from './saml';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);
// Many sign-ins run back to back here; the auth limit is tested in bruteForce.integration.test.ts.
process.env.RATE_LIMIT_DISABLED = 'true';

const fx = (f: string) => fs.readFileSync(path.join(__dirname, '__fixtures__', f), 'utf8');
const IDP_KEY = fx('idp-test.key');
const IDP_CERT = fx('idp-test.crt');
const OTHER_KEY = fx('other-test.key');
const IDP_ENTITY = 'https://idp.test/saml';
const bare = (pem: string) => pem.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, '');

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let engRoleId = '';
let adminToken = '';
let conn: { spEntityId: string; acsUrl: string };

async function call(method: string, p: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}/api${p}`, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { text };
  }
  return { status: res.status, location: res.headers.get('location') ?? '', body: json };
}
const post = (p: string, form: Record<string, string>) =>
  fetch(`${base}/api${p}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }).then((r) => r.headers.get('location') ?? '');

/** Starts a sign-in and returns the id of the request this server sent. */
async function startRequest() {
  const start = await call('GET', '/auth/sso/acme-saml/start');
  expect(start.status).toBe(302);
  const u = new URL(start.location);
  expect(u.origin + u.pathname).toBe('https://idp.test/sso');
  const xml = zlib.inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8');
  return xml.match(/ID="([^"]+)"/)![1];
}

type Opts = { inResponseTo?: string; audience?: string; recipient?: string; email?: string; groups?: string[]; sign?: string | false; tamper?: boolean; notOnOrAfterMs?: number; id?: string };
function response(o: Opts) {
  const now = new Date();
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const after = iso(o.notOnOrAfterMs ?? 5 * 60_000);
  const email = o.email ?? 'jo@acme.test';
  const aid = o.id ?? `_a${crypto.randomBytes(8).toString('hex')}`;
  const groups = (o.groups ?? ['eng']).map((g) => `<saml:AttributeValue>${g}</saml:AttributeValue>`).join('');
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${aid}" Version="2.0" IssueInstant="${iso(0)}">` +
    `<saml:Issuer>${IDP_ENTITY}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${o.inResponseTo ?? ''}" NotOnOrAfter="${after}" Recipient="${o.recipient ?? conn.acsUrl}"/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${after}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? conn.spEntityId}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${iso(0)}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `<saml:AttributeStatement><saml:Attribute Name="groups">${groups}</saml:Attribute><saml:Attribute Name="displayName"><saml:AttributeValue>Jo Lee</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` +
    `</saml:Assertion>`;
  const xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${crypto.randomBytes(8).toString('hex')}" Version="2.0" IssueInstant="${iso(0)}" Destination="${conn.acsUrl}" InResponseTo="${o.inResponseTo ?? ''}">` +
    `<saml:Issuer>${IDP_ENTITY}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`;
  let out = xml;
  if (o.sign !== false) {
    const sig = new SignedXml({ privateKey: o.sign ?? IDP_KEY, signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' });
    sig.addReference({ xpath: "//*[local-name(.)='Assertion']", transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'], digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256' });
    sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' } });
    out = sig.getSignedXml();
  }
  if (o.tamper) out = out.replace('jo@acme.test</saml:NameID>', 'boss@acme.test</saml:NameID>');
  return Buffer.from(out).toString('base64');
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
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  forgetAccessRules();
  await mongoose.connection.dropDatabase();
  const eng = await Role.create({ name: 'Engineer', permissions: ['taskflow.hr.employee.read'] });
  engRoleId = String(eng._id);
  const admin = await User.create({ email: 'admin@acme.test', name: 'Ada Admin', password: 'Correct-Horse-1', mustChangePassword: false, role: 'admin' });
  const org = await Organization.create({ name: 'Acme', slug: 'acme', createdBy: admin._id });
  await OrganizationMember.create({ organization: org._id, user: admin._id, role: 'org_admin', status: 'active' });
  adminToken = (await authService.completeTaskflowLogin(String(admin._id))).tokens.accessToken;
  const metadata =
    `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP_ENTITY}"><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
    `<KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${bare(IDP_CERT)}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>` +
    `<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.test/sso"/></IDPSSODescriptor></EntityDescriptor>`;
  const made = await call('POST', '/core/sso/connections', { protocol: 'saml', slug: 'acme-saml', name: 'Acme ADFS', samlMetadata: metadata, allowedDomains: ['acme.test'], enabled: true, groupRoles: [{ group: 'eng', roleId: engRoleId }] }, adminToken);
  expect(made.status).toBe(201);
  expect(made.body.data).toMatchObject({ protocol: 'saml', samlEntryPoint: 'https://idp.test/sso', samlIdpEntityId: IDP_ENTITY, samlCertCount: 1 });
  conn = made.body.data;
});

describe('SAML single sign-on (AUT-324)', () => {
  it('reads IdP metadata, serves its own metadata and signs a person in from a signed assertion', async () => {
    expect(readIdpMetadata(`<md:EntityDescriptor xmlns:md="x" entityID="e"><md:IDPSSODescriptor><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://p/sso"/></md:IDPSSODescriptor></md:EntityDescriptor>`)).toMatchObject({ entryPoint: 'https://p/sso', entityId: 'e' });
    const meta = await call('GET', '/auth/sso/acme-saml/metadata');
    expect(meta.body.text).toContain(`entityID="${conn.spEntityId}"`);
    expect(meta.body.text).toContain(conn.acsUrl);

    const back = await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest() }) });
    expect(back).toMatch(/\/auth\/oauth-callback\?code=/);
    const jo = await User.findOne({ email: 'jo@acme.test' }).lean();
    expect(jo).toMatchObject({ provider: 'sso', name: 'Jo Lee' });
    expect(String(jo!.roleId)).toBe(engRoleId);
  });

  it('refuses unsigned, tampered, wrongly signed, misaddressed, expired, unrequested and replayed answers', async () => {
    const refused = /\/auth\/error\?reason=/;
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), sign: false }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), tamper: true }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), sign: OTHER_KEY }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), audience: 'https://someone-else' }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), recipient: 'https://elsewhere/acs' }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), notOnOrAfterMs: -10 * 60_000 }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: '_never-sent' }) })).toMatch(refused);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: response({ inResponseTo: await startRequest(), email: 'eve@evil.test' }) })).toMatch(/reason=domain_not_allowed/);
    expect(await User.exists({ email: { $in: ['jo@acme.test', 'boss@acme.test'] } })).toBeNull();

  });

  it('refuses the same answer twice', async () => {
    const refused = /\/auth\/error\?reason=/;
    const once = response({ inResponseTo: await startRequest() });
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: once })).toMatch(/oauth-callback/);
    expect(await post('/auth/sso/acme-saml/callback', { SAMLResponse: once })).toMatch(refused);
  });

  it('checks the settings it is given', async () => {
    const bad = await call('POST', '/core/sso/connections', { protocol: 'saml', slug: 'x-saml', name: 'X', samlEntryPoint: 'https://idp.test/sso', samlCertificate: 'not a certificate' }, adminToken);
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/certificate can't be read/);
    const ok = await call('POST', '/core/sso/connections', { protocol: 'saml', slug: 'y-saml', name: 'Y', samlEntryPoint: 'https://idp.test/sso', samlCertificate: IDP_CERT }, adminToken);
    expect(ok.status).toBe(201);
    expect(ok.body.data.issuer).toBeUndefined();
  });
});
