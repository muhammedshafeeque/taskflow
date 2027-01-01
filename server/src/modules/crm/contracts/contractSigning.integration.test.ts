/**
 * AUT-137: a contract goes from draft through two agreement versions to sent, signed by the customer in the
 * portal, counter-signed and active. The signed version and its certificate are locked, the workspace can
 * require a signature before activation, a copy signed outside Atrium needs a reason, and it is all audited.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { pdfText } from '../../billing/pdf/pdfText.testUtil';
import { errorHandler } from '../../../middleware/errorHandler';
import { uploadLinksMiddleware } from '../../uploads/uploadLinks.middleware';
import { signUploadLinksInText } from '../../uploads/uploadLinks';
import { contractsRoutes } from '../../contracts/contracts.routes';
import { customerContractRoutes } from './customerContracts.routes';
import { contractLinkSigningRoutes } from './contractLinkSigning.routes';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContact } from '../models/crmContact.model';
import { Role } from '../../roles/role.model';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerRole } from '../../customer-portal/customer-role/customerRole.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { sendCustomerEmail } from '../../../services/email.service';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { PDFDocument, StandardFonts } from 'pdf-lib';

// Files live in memory here, not in the uploads folder.
const files = new Map<string, { body: Buffer; type: string }>();
jest.mock('../../../services/storage', () => {
  const driver = {
    name: 'local',
    put: async (key: string, body: Buffer, type: string) => void files.set(key, { body, type }),
    get: async (key: string) => (files.has(key) ? { stream: Readable.from([files.get(key)!.body]), ranged: false } : null),
  };
  return {
    getStorage: () => driver,
    locateStoredObject: async (key: string) => (files.has(key) ? { driver, stat: { size: files.get(key)!.body.length, contentType: files.get(key)!.type } } : null),
    readStoredObject: async (key: string) => driver.get(key),
  };
});
jest.mock('../../../services/email.service', () => ({
  ...jest.requireActual('../../../services/email.service'),
  sendCustomerEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const CRM = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM;
const MANAGER = [CRM.CONTRACT.LIST, CRM.CONTRACT.READ, CRM.CONTRACT.CREATE, CRM.CONTRACT.UPDATE, CRM.CONTRACT.DELETE, CRM.SCOPE.ALL];
const VIEWER = [CRM.CONTRACT.LIST, CRM.CONTRACT.READ, CRM.SCOPE.ALL];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let customerOrgId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

type Res = { status: number; body: { success?: boolean; message?: string; data?: any } };
async function call(who: string | null, method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Res['body'] };
}

let n = 0;
/** Stores a file and returns the body the app sends after uploading it (with a signed link). */
function upload(name: string, content: string, extra: Record<string, unknown> = {}) {
  n += 1;
  const ext = name.slice(name.lastIndexOf('.'));
  const key = `170000000000${n}-test${n}${ext}`;
  files.set(key, { body: Buffer.from(content), type: 'application/pdf' });
  return { url: signUploadLinksInText(`/api/uploads/${key}`), originalName: name, mimeType: 'application/pdf', size: content.length, ...extra, key };
}

const keyOf = (url: string) => decodeURIComponent(url.replace(/^\/api\/uploads\//, '').replace(/\?.*$/, ''));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use(uploadLinksMiddleware);
  app.use('/api/contracts', contractsRoutes);
  app.use('/api/customer/contracts', customerContractRoutes);
  app.use('/api/public/contract-sign', contractLinkSigningRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [manager, viewer] = await Role.create([
    { name: 'Contracts manager', permissions: MANAGER },
    { name: 'Contracts viewer', permissions: VIEWER },
  ]);
  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut137', createdBy: owner });
  for (const [name, role] of Object.entries({ sam: manager, mia: manager, vic: viewer })) {
    const u = await User.create({ email: `${name}@example.com`, name: name[0].toUpperCase() + name.slice(1), password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], String(org._id), { name: 't' })).token;
  }
  const [acme, globex] = await CustomerOrg.create([
    { name: 'Acme', slug: 'acme', contactEmail: 'ops@acme.test', createdBy: owner, taskflowOrganizationId: org._id },
    { name: 'Globex', slug: 'globex', contactEmail: 'ops@globex.test', createdBy: owner, taskflowOrganizationId: org._id },
  ]);
  customerOrgId = String(acme._id);
  const [acmeRole, globexRole] = await CustomerRole.create([
    { customerOrgId: acme._id, name: 'Member', permissions: [] },
    { customerOrgId: globex._id, name: 'Member', permissions: [] },
  ]);
  for (const [name, orgRef, role] of [['omar', acme._id, acmeRole._id], ['lena', acme._id, acmeRole._id], ['gus', globex._id, globexRole._id]] as const) {
    const cu = await CustomerUser.create({ customerOrgId: orgRef, name: name[0].toUpperCase() + name.slice(1), email: `${name}@cust.test`, password: 'Passw0rd!x', roleId: role, status: 'active', mustChangePassword: false });
    ids[name] = String(cu._id);
    tokens[name] = jwt.sign({ sub: String(cu._id), userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
  }
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function newDraft(title: string) {
  const r = await call('sam', 'POST', '/contracts', { title, kind: 'msa', customerOrgId, startDate: '2027-01-01', endDate: '2027-12-31', value: 24000, currency: 'USD' });
  expect(r.status).toBe(201);
  return String(r.body.data._id);
}

describe('documents, signers and signing', () => {
  let id = '';

  it('needs a signature before activation when the workspace says so', async () => {
    id = await newDraft('Master services agreement');
    expect((await call('sam', 'GET', '/contracts/settings')).body.data).toMatchObject({ requireSignatureToActivate: false });
    expect((await call('vic', 'PUT', '/contracts/settings', { requireSignatureToActivate: true })).status).toBe(403);
    const set = await call('sam', 'PUT', '/contracts/settings', { requireSignatureToActivate: true });
    expect(set.body.data).toMatchObject({ requireSignatureToActivate: true });
    const activate = await call('sam', 'PATCH', `/contracts/${id}`, { status: 'active' });
    expect(activate.status).toBe(400);
    expect(activate.body.message).toMatch(/signed agreement/);
    const direct = await call('sam', 'POST', '/contracts', { title: 'Straight to active', kind: 'msa', customerOrgId, startDate: '2027-01-01', endDate: '2027-12-31', value: 10, status: 'active' });
    expect(direct.status).toBe(400);
  });

  it('keeps each uploaded version, the newest current, and only takes PDF or Word files', async () => {
    const v1 = await call('sam', 'POST', `/contracts/${id}/documents`, upload('msa-v1.pdf', '%PDF-1.4 first draft'));
    expect(v1.status).toBe(201);
    const v2 = await call('sam', 'POST', `/contracts/${id}/documents`, upload('msa-v2.pdf', '%PDF-1.4 second draft', { note: 'Liability cap changed' }));
    expect(v2.status).toBe(201);
    const docs = v2.body.data.documents as Array<{ _id: string; version: number; note?: string; url: string; sha256: string; locked: boolean }>;
    expect(docs.map((d) => d.version)).toEqual([1, 2]);
    expect(v2.body.data.currentDocumentId).toBe(docs[1]._id);
    expect(docs[1].note).toBe('Liability cap changed');
    expect(docs[1].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(docs[1].url).toMatch(/\?e=\d+&s=/);

    const image = await call('sam', 'POST', `/contracts/${id}/documents`, upload('scan.png', 'png bytes'));
    expect(image.status).toBe(400);
    const bare = await call('sam', 'POST', `/contracts/${id}/documents`, { url: '/api/uploads/1700000000001-test1.pdf', originalName: 'x.pdf' });
    expect(bare.status).toBe(400);
    expect((await call('vic', 'POST', `/contracts/${id}/documents`, upload('msa-v3.pdf', '%PDF-1.4 viewer'))).status).toBe(403);
  });

  it('offers only people who may sign and refuses anyone else', async () => {
    const cands = await call('sam', 'GET', `/contracts/${id}/signatory-candidates`);
    expect(cands.body.data.company.map((c: { name: string }) => c.name)).toEqual(['Mia', 'Sam']);
    expect(cands.body.data.customer.map((c: { name: string }) => c.name)).toEqual(['Lena', 'Omar']);

    expect((await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', customerUserId: ids.gus }] })).status).toBe(400);
    expect((await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'company', userId: ids.vic }] })).status).toBe(400);
    const ok = await call('sam', 'PUT', `/contracts/${id}/signatories`, {
      signatories: [
        { side: 'customer', customerUserId: ids.omar },
        { side: 'company', userId: ids.sam },
      ],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.signatories.map((s: { name: string; side: string }) => `${s.side}:${s.name}`)).toEqual(['company:Sam', 'customer:Omar']);
  });

  it('sends the current version, locks it, and emails the customer signer', async () => {
    (sendCustomerEmail as jest.Mock).mockClear();
    const sent = await call('sam', 'POST', `/contracts/${id}/signing/send`, { message: 'Please sign by Friday' });
    expect(sent.status).toBe(200);
    expect(sent.body.data.signing.status).toBe('sent');
    expect(sent.body.data.signing.documentVersion).toBe(2);
    expect(sent.body.data.documents[1].locked).toBe(true);
    // The company's brand goes with every customer email (AUT-247).
    expect(sendCustomerEmail).toHaveBeenCalledWith('omar@cust.test', expect.stringContaining('Master services agreement'), expect.stringContaining(`/portal/agreements/${id}`), undefined, expect.objectContaining({ name: expect.any(String) }));

    expect((await call('sam', 'POST', `/contracts/${id}/documents`, upload('msa-v3.pdf', '%PDF-1.4 late change'))).status).toBe(409);
    expect((await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [] })).status).toBe(409);
    expect((await call('sam', 'POST', `/contracts/${id}/signing/send`, {})).status).toBe(409);
  });

  it('shows the agreement only to its signer in the portal, who signs it in turn', async () => {
    expect((await call('lena', 'GET', '/customer/contracts')).body.data).toEqual([]);
    expect((await call('lena', 'GET', `/customer/contracts/${id}`)).status).toBe(404);
    expect((await call('gus', 'POST', `/customer/contracts/${id}/sign`, { typedName: 'Gus', consent: true })).status).toBe(404);

    const list = await call('omar', 'GET', '/customer/contracts');
    expect(list.body.data).toHaveLength(1);
    const view = list.body.data[0];
    expect(view).toMatchObject({ title: 'Master services agreement', company: 'Northwind Studio', status: 'sent', yourTurn: true, message: 'Please sign by Friday' });
    expect(view.document.url).toMatch(/\?e=\d+&s=/);
    expect(view.document.version).toBe(2);

    // The company can't counter-sign before the customer has signed.
    expect((await call('sam', 'POST', `/contracts/${id}/signing/countersign`, { typedName: 'Sam', consent: true })).status).toBe(409);

    expect((await call('omar', 'POST', `/customer/contracts/${id}/sign`, { typedName: 'Omar Haddad' })).status).toBe(400);
    (notifyUser as jest.Mock).mockClear();
    const signed = await call('omar', 'POST', `/customer/contracts/${id}/sign`, { typedName: 'Omar Haddad', consent: true });
    expect(signed.status).toBe(200);
    expect(signed.body.data).toMatchObject({ status: 'partially_signed', yourTurn: false });
    expect(signed.body.data.youSigned).toBeTruthy();
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: ids.sam, title: expect.stringMatching(/counter-signature/) }));
    expect((await call('omar', 'POST', `/customer/contracts/${id}/sign`, { typedName: 'Omar Haddad', consent: true })).status).toBe(409);
  });

  it('activates once counter-signed and keeps a locked certificate with the audit trail', async () => {
    expect((await call('mia', 'POST', `/contracts/${id}/signing/countersign`, { typedName: 'Mia', consent: true })).status).toBe(403);
    const done = await call('sam', 'POST', `/contracts/${id}/signing/countersign`, { typedName: 'Sam Carter', consent: true });
    expect(done.status).toBe(200);
    const c = done.body.data;
    expect(c.status).toBe('active');
    expect(c.signing.status).toBe('signed');
    expect(c.signing.signatures.map((s: { typedName: string; side: string }) => `${s.side}:${s.typedName}`)).toEqual(['customer:Omar Haddad', 'company:Sam Carter']);
    expect(c.signing.signatures[0].ip).toBeTruthy();
    expect(c.statusHistory.map((h: { from: string; to: string }) => `${h.from}>${h.to}`)).toContain('draft>active');

    const cert = (c.documents as Array<{ source: string; locked: boolean; url: string }>).find((d) => d.source === 'certificate')!;
    expect(cert.locked).toBe(true);
    expect(c.signing.certificateUrl).toBe(cert.url);
    const certBody = files.get(keyOf(cert.url))!.body;
    expect(certBody.toString('latin1').startsWith('%PDF-1.4')).toBe(true);
    // The certificate's text is drawn with embedded fonts (AUT-399), so it is read back through the fonts' maps.
    const pdf = pdfText(certBody).join('\n');
    expect(pdf).toContain('Omar Haddad');
    expect(pdf).toContain('Sam Carter');
    expect(pdf).toContain('Audit trail');

    const portal = await call('omar', 'GET', `/customer/contracts/${id}`);
    expect(portal.body.data.status).toBe('signed');
    expect(portal.body.data.certificateUrl).toMatch(/\?e=\d+&s=/);

    // Signed means settled.
    expect((await call('sam', 'POST', `/contracts/${id}/documents`, upload('msa-v4.pdf', '%PDF-1.4 after signing'))).status).toBe(409);
    expect((await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [] })).status).toBe(409);
    expect((await call('sam', 'POST', `/contracts/${id}/signed-outside`, { ...upload('paper.pdf', '%PDF-1.4 paper'), reason: 'x' })).status).toBe(409);

    await flushAuditLogs();
    const actions = (await AuditLog.find({ resourceType: 'crm_contract', resourceId: id }).lean()).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining([
      'contract.document_uploaded',
      'contract.signatories_changed',
      'contract.sent_for_signature',
      'contract.signed_by_customer',
      'contract.countersigned',
      'contract.fully_signed',
      'contract.status_changed',
    ]));
  });
});

describe('other ways a round ends', () => {
  it('lets the customer decline with a reason, then a new version goes out again', async () => {
    const id = await newDraft('Decline then resend');
    await call('sam', 'POST', `/contracts/${id}/documents`, upload('a-v1.pdf', '%PDF-1.4 a1'));
    await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', customerUserId: ids.lena }, { side: 'company', userId: ids.mia }] });
    expect((await call('sam', 'POST', `/contracts/${id}/signing/send`, {})).status).toBe(200);
    expect((await call('lena', 'POST', `/customer/contracts/${id}/decline`, {})).status).toBe(400);
    const declined = await call('lena', 'POST', `/customer/contracts/${id}/decline`, { reason: 'Payment terms are wrong' });
    expect(declined.body.data).toMatchObject({ status: 'declined', declineReason: 'Payment terms are wrong' });

    const v2 = await call('sam', 'POST', `/contracts/${id}/documents`, upload('a-v2.pdf', '%PDF-1.4 a2'));
    expect(v2.status).toBe(201);
    const again = await call('sam', 'POST', `/contracts/${id}/signing/send`, {});
    expect(again.body.data.signing).toMatchObject({ status: 'sent', documentVersion: 2 });
  });

  it('refuses a signature when the stored file changed after it was sent, and the request can be cancelled', async () => {
    const id = await newDraft('Tampered');
    const file = upload('t.pdf', '%PDF-1.4 original');
    await call('sam', 'POST', `/contracts/${id}/documents`, file);
    await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', customerUserId: ids.omar }, { side: 'company', userId: ids.sam }] });
    await call('sam', 'POST', `/contracts/${id}/signing/send`, {});
    files.set(file.key, { body: Buffer.from('%PDF-1.4 swapped'), type: 'application/pdf' });
    const sign = await call('omar', 'POST', `/customer/contracts/${id}/sign`, { typedName: 'Omar', consent: true });
    expect(sign.status).toBe(409);
    expect((await call('sam', 'POST', `/contracts/${id}/signing/cancel`, {})).status).toBe(400);
    const cancelled = await call('sam', 'POST', `/contracts/${id}/signing/cancel`, { reason: 'Wrong file' });
    expect(cancelled.body.data.signing.status).toBe('cancelled');
    expect((await call('omar', 'GET', `/customer/contracts/${id}`)).status).toBe(404);
  });

  it('accepts a copy signed outside Atrium only with a reason, and activates the draft', async () => {
    const id = await newDraft('Signed on paper');
    expect((await call('sam', 'POST', `/contracts/${id}/signed-outside`, upload('paper.pdf', '%PDF-1.4 wet ink'))).status).toBe(400);
    const r = await call('sam', 'POST', `/contracts/${id}/signed-outside`, { ...upload('paper.pdf', '%PDF-1.4 wet ink'), reason: 'Signed in person at the kickoff' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('active');
    expect(r.body.data.signing).toMatchObject({ status: 'signed', via: 'outside', outsideReason: 'Signed in person at the kickoff' });
    const docs = r.body.data.documents as Array<{ source: string; locked: boolean }>;
    expect(docs.map((d) => d.source)).toEqual(['signed_outside', 'certificate']);
    expect(docs.every((d) => d.locked)).toBe(true);
  });
});

describe('one signed PDF (AUT-294)', () => {
  async function realPdf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < pages; i++) doc.addPage().drawText(`Clause page ${i + 1}`, { x: 50, y: 700, font, size: 12 });
    return Buffer.from(await doc.save());
  }
  function uploadBytes(name: string, body: Buffer) {
    n += 1;
    const key = `170000000000${n}-test${n}${name.slice(name.lastIndexOf('.'))}`;
    files.set(key, { body, type: 'application/pdf' });
    return { url: signUploadLinksInText(`/api/uploads/${key}`), originalName: name, mimeType: 'application/pdf', size: body.length };
  }

  it('appends the signature page and audit trail to a PDF agreement, as one locked file', async () => {
    const id = await newDraft('One file');
    await call('sam', 'POST', `/contracts/${id}/documents`, uploadBytes('one.pdf', await realPdf(3)));
    await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', customerUserId: ids.omar }, { side: 'company', userId: ids.sam }] });
    expect((await call('sam', 'POST', `/contracts/${id}/signing/send`, {})).status).toBe(200);
    expect((await call('omar', 'POST', `/customer/contracts/${id}/sign`, { typedName: 'Omar Haddad', consent: true })).status).toBe(200);
    const done = await call('sam', 'POST', `/contracts/${id}/signing/countersign`, { typedName: 'Sam Carter', consent: true });
    expect(done.status).toBe(200);
    const c = done.body.data;
    const copy = (c.documents as Array<{ source: string; locked: boolean; url: string; sha256: string }>).find((d) => d.source === 'signed_copy')!;
    expect(copy.locked).toBe(true);
    expect(copy.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(c.signing.signedCopyUrl).toBe(copy.url);
    expect(c.signing.signedCopySha256).toBe(copy.sha256);
    const cert = (c.documents as Array<{ source: string; url: string }>).find((d) => d.source === 'certificate')!;
    const certPages = (await PDFDocument.load(files.get(keyOf(cert.url))!.body)).getPageCount();
    const merged = await PDFDocument.load(files.get(keyOf(copy.url))!.body);
    expect(merged.getPageCount()).toBe(3 + certPages);
    const portal = await call('omar', 'GET', `/customer/contracts/${id}`);
    expect(portal.body.data.signedCopyUrl).toMatch(/\?e=\d+&s=/);
  });

  it('asks for a PDF before a Word agreement goes out for signature', async () => {
    const id = await newDraft('Word agreement');
    expect((await call('sam', 'POST', `/contracts/${id}/documents`, upload('draft.docx', 'PK word bytes'))).status).toBe(201);
    await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', customerUserId: ids.omar }, { side: 'company', userId: ids.sam }] });
    const sent = await call('sam', 'POST', `/contracts/${id}/signing/send`, {});
    expect(sent.status).toBe(400);
    expect(sent.body.message).toMatch(/PDF/);
  });
});

describe('a CRM contact signs by personal link (AUT-295)', () => {
  let orgId = '';
  let dana = '';
  let noEmail = '';
  beforeAll(async () => {
    const acme = await CustomerOrg.findById(customerOrgId).lean();
    orgId = String(acme!.taskflowOrganizationId);
    const account = await CrmAccount.create({ taskflowOrganizationId: orgId, name: 'Acme Inc', customerOrgId });
    dana = String((await CrmContact.create({ taskflowOrganizationId: orgId, accountId: account._id, name: 'Dana Director', email: 'dana@acme.test' }))._id);
    noEmail = String((await CrmContact.create({ taskflowOrganizationId: orgId, accountId: account._id, name: 'Paul Paper' }))._id);
  });
  const linkToken = () => {
    const html = String((sendCustomerEmail as jest.Mock).mock.calls.at(-1)?.[2] ?? '');
    return /\/contract-sign\/([A-Za-z0-9_-]+)/.exec(html)?.[1] ?? '';
  };

  it('offers contacts without a portal account and needs an email to pick one', async () => {
    const id = await newDraft('Signed by a director');
    const cands = await call('sam', 'GET', `/contracts/${id}/signatory-candidates`);
    expect(cands.body.data.contacts.map((k: { name: string }) => k.name)).toEqual(['Dana Director']);
    const bad = await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', crmContactId: noEmail }] });
    expect(bad.status).toBe(400);
  });

  it('emails a personal link, and the contact signs on it with typed name, consent and IP', async () => {
    const id = await newDraft('Director signs');
    await call('sam', 'POST', `/contracts/${id}/documents`, upload('d.pdf', '%PDF-1.4 director'));
    const set = await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', crmContactId: dana }, { side: 'company', userId: ids.sam }] });
    expect(set.status).toBe(200);
    (sendCustomerEmail as jest.Mock).mockClear();
    expect((await call('sam', 'POST', `/contracts/${id}/signing/send`, {})).status).toBe(200);
    expect(sendCustomerEmail).toHaveBeenCalledWith('dana@acme.test', expect.stringContaining('Director signs'), expect.stringContaining('/contract-sign/'), undefined, expect.anything());
    const token = linkToken();
    expect(token.length).toBeGreaterThan(20);

    expect((await call(null, 'GET', '/public/contract-sign/not-a-real-token-at-all-xx')).status).toBe(404);
    const view = await call(null, 'GET', `/public/contract-sign/${token}`);
    expect(view.status).toBe(200);
    expect(view.body.data).toMatchObject({ title: 'Director signs', signerName: 'Dana Director', yourTurn: true });
    expect(view.body.data.document.url).toMatch(/\?e=\d+&s=/);

    expect((await call(null, 'POST', `/public/contract-sign/${token}`, { action: 'sign', typedName: 'Dana Director' })).status).toBe(400);
    const signed = await call(null, 'POST', `/public/contract-sign/${token}`, { action: 'sign', typedName: 'Dana Director', consent: true });
    expect(signed.status).toBe(200);
    expect(signed.body.data).toMatchObject({ status: 'partially_signed', yourTurn: false });
    expect((await call(null, 'POST', `/public/contract-sign/${token}`, { action: 'sign', typedName: 'Dana Director', consent: true })).status).toBe(409);

    const done = await call('sam', 'POST', `/contracts/${id}/signing/countersign`, { typedName: 'Sam Carter', consent: true });
    expect(done.body.data.signing.status).toBe('signed');
    const sig = done.body.data.signing.signatures[0];
    expect(sig).toMatchObject({ side: 'customer', typedName: 'Dana Director' });
    expect(sig.ip).toBeTruthy();
  });

  it('a reminder sends a new link and the old one stops working', async () => {
    const id = await newDraft('Reminder link');
    await call('sam', 'POST', `/contracts/${id}/documents`, upload('r.pdf', '%PDF-1.4 reminder'));
    await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', crmContactId: dana }, { side: 'company', userId: ids.sam }] });
    await call('sam', 'POST', `/contracts/${id}/signing/send`, {});
    const first = linkToken();
    expect((await call('sam', 'POST', `/contracts/${id}/signing/remind`, {})).status).toBe(200);
    const second = linkToken();
    expect(second).not.toBe(first);
    expect((await call(null, 'GET', `/public/contract-sign/${first}`)).status).toBe(404);
    expect((await call(null, 'GET', `/public/contract-sign/${second}`)).status).toBe(200);
  });
});

describe('signing an amendment (AUT-296)', () => {
  async function realPdf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < pages; i++) doc.addPage().drawText(`Amendment page ${i + 1}`, { x: 50, y: 700, font, size: 12 });
    return Buffer.from(await doc.save());
  }
  function uploadBytes(name: string, body: Buffer) {
    n += 1;
    const key = `170000000000${n}-test${n}${name.slice(name.lastIndexOf('.'))}`;
    files.set(key, { body, type: 'application/pdf' });
    return { url: signUploadLinksInText(`/api/uploads/${key}`), originalName: name, mimeType: 'application/pdf', size: body.length };
  }
  afterAll(async () => {
    await call('sam', 'PUT', '/contracts/settings', { requireSignedAmendments: false });
  });

  it('sends the amendment to the contract signers, and the workspace option holds it until signed', async () => {
    const id = await newDraft('Amended MSA');
    await call('sam', 'POST', `/contracts/${id}/documents`, upload('m.pdf', '%PDF-1.4 main'));
    await call('sam', 'PUT', `/contracts/${id}/signatories`, { signatories: [{ side: 'customer', customerUserId: ids.omar }, { side: 'company', userId: ids.sam }] });
    const set = await call('sam', 'PUT', '/contracts/settings', { requireSignedAmendments: true });
    expect(set.body.data).toMatchObject({ requireSignedAmendments: true });

    const made = await call('sam', 'POST', `/contracts/${id}/amendments`, { reason: 'More hours for phase 2', valueDelta: 5000, document: uploadBytes('amendment-1.pdf', await realPdf(2)) });
    expect(made.status).toBe(201);
    const aid = String(made.body.data.amendments[0]._id);
    const approveEarly = await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/approve`, {});
    expect(approveEarly.status).toBe(409);
    expect(approveEarly.body.message).toMatch(/only once it is signed/);

    (sendCustomerEmail as jest.Mock).mockClear();
    const sent = await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/signing/send`, { message: 'Please sign the change' });
    expect(sent.status).toBe(200);
    expect(sent.body.data.amendments[0].signing.status).toBe('sent');
    expect(sendCustomerEmail).toHaveBeenCalledWith('omar@cust.test', expect.stringContaining('amendment 1'), expect.stringContaining(`/portal/agreements/${id}`), undefined, expect.anything());
    expect((await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/approve`, {})).status).toBe(409);
    expect((await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/signing/countersign`, { typedName: 'Sam', consent: true })).status).toBe(409);

    const portal = await call('omar', 'GET', `/customer/contracts/${id}`);
    expect(portal.status).toBe(200);
    expect(portal.body.data.amendments[0]).toMatchObject({ number: 1, yourTurn: true, status: 'sent' });
    expect((await call('omar', 'POST', `/customer/contracts/${id}/amendments/${aid}/sign`, { typedName: 'Omar Haddad' })).status).toBe(400);
    const signed = await call('omar', 'POST', `/customer/contracts/${id}/amendments/${aid}/sign`, { typedName: 'Omar Haddad', consent: true });
    expect(signed.status).toBe(200);
    expect(signed.body.data).toMatchObject({ status: 'partially_signed', yourTurn: false });

    const done = await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/signing/countersign`, { typedName: 'Sam Carter', consent: true });
    expect(done.status).toBe(200);
    const round = done.body.data.amendments[0].signing;
    expect(round.status).toBe('signed');
    expect(round.signatures.map((s: { typedName: string }) => s.typedName)).toEqual(['Omar Haddad', 'Sam Carter']);
    expect(round.signedCopyUrl).toBeTruthy();
    const merged = await PDFDocument.load(files.get(keyOf(round.signedCopyUrl))!.body);
    const certPages = (await PDFDocument.load(files.get(keyOf(round.certificateUrl))!.body)).getPageCount();
    expect(merged.getPageCount()).toBe(2 + certPages);

    const approved = await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.body.data.amendments[0].status).toBe('approved');
    expect(approved.body.data.value).toBe(29000);
  });

  it('needs a PDF document and the contract signers before sending', async () => {
    const id = await newDraft('No signers yet');
    const made = await call('sam', 'POST', `/contracts/${id}/amendments`, { reason: 'Scope', scope: 'Add QA' });
    const aid = String(made.body.data.amendments[0]._id);
    expect((await call('sam', 'POST', `/contracts/${id}/amendments/${aid}/signing/send`, {})).body.message).toMatch(/Attach the amendment's document/);
    const word = await call('sam', 'POST', `/contracts/${id}/amendments`, { reason: 'Word', scope: 'x', document: upload('a.docx', 'PK word') });
    expect(word.status).toBe(400);
  });
});
