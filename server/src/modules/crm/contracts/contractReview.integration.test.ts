/**
 * AUT-144: the AI contract review. The workspace keeps a clause playbook (no built-in rules). Reviewing the
 * customer's redline (Word) against our draft fills the key terms with their source quotes (checked word for word
 * against the text), flags a broken payment-terms rule red and keeps a broken amber rule amber, lists the changes in
 * plain words and the obligations it saw. Terms reach the contract only when a person applies them. With red-flag
 * approvers set, the red flags need one of them before the contract is activated. A PDF goes to the model as a file.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import zlib from 'zlib';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../../config/env';
import { errorHandler } from '../../../middleware/errorHandler';
import { uploadLinksMiddleware } from '../../uploads/uploadLinks.middleware';
import { signUploadLinksInText } from '../../uploads/uploadLinks';
import { contractsRoutes } from '../../contracts/contracts.routes';
import { Role } from '../../roles/role.model';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { ApprovalRequest } from '../../approvals/approval.models';
import * as approvals from '../../approvals/approvals.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { callModel } from '../../../services/ai.service';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { docxText } from './docxText';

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
jest.mock('../../../services/ai.service', () => ({ ...jest.requireActual('../../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const CRM = T.CRM;
const MANAGER = [CRM.CONTRACT.LIST, CRM.CONTRACT.READ, CRM.CONTRACT.CREATE, CRM.CONTRACT.UPDATE, CRM.CONTRACT.DELETE, CRM.SCOPE.ALL, T.AI.USE];
const NO_AI = MANAGER.filter((p) => p !== T.AI.USE);

/** A .docx with one document.xml, made of the given paragraphs. */
function docx(paragraphs: string[]): Buffer {
  const xml = Buffer.from(`<?xml version="1.0"?><w:document><w:body>${paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p.replace(/&/g, '&amp;')}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`);
  const data = zlib.deflateRawSync(xml);
  const name = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(xml.length, 24);
  central.writeUInt16LE(name.length, 28);
  const head = Buffer.concat([local, name, data]);
  const dir = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(head.length, 16);
  return Buffer.concat([head, dir, end]);
}

const DRAFT = ['Master Services Agreement between Northwind Studio and Acme Ltd.', 'Term: 1 January 2027 to 31 December 2027.', 'Fees: USD 100,000.', 'Invoices are payable within 30 days.'];
const REDLINE = ['Master Services Agreement between Northwind Studio and Acme Ltd.', 'Term: 1 January 2027 to 31 December 2027.', 'Fees: USD 120,000.', 'Invoices are payable within 60 days.', 'The Supplier shall deliver a monthly status report.'];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let customerOrgId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

type Res = { status: number; body: { success?: boolean; message?: string; data?: any } };
async function call(who: string, method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Res['body'] };
}

let n = 0;
function upload(name: string, body: Buffer, type: string) {
  n += 1;
  const key = `171000000000${n}-review${n}${name.slice(name.lastIndexOf('.'))}`;
  files.set(key, { body, type });
  return { url: signUploadLinksInText(`/api/uploads/${key}`), originalName: name, mimeType: type, size: body.length };
}
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const lastRequest = () => {
  const calls = (callModel as jest.Mock).mock.calls;
  return calls[calls.length - 1][1];
};

function reply(data: unknown) {
  (callModel as jest.Mock).mockResolvedValueOnce({ text: JSON.stringify(data), model: 'm', refused: false, usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 } });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  process.env.AI_REQUESTS_PER_MINUTE = '100';
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'test' });
  const app = express();
  app.use(express.json());
  app.use(uploadLinksMiddleware);
  app.use('/api/contracts', contractsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [manager, noAi] = await Role.create([
    { name: 'Contracts manager', permissions: MANAGER },
    { name: 'Contracts, no AI', permissions: NO_AI },
  ]);
  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut144', createdBy: owner });
  orgId = String(org._id);
  for (const [name, role] of Object.entries({ sam: manager, lena: manager, vic: noAi })) {
    const u = await User.create({ email: `${name}144@example.com`, name: name[0].toUpperCase() + name.slice(1), password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
    tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  }
  customerOrgId = String((await CustomerOrg.create({ name: 'Acme', slug: 'acme144', contactEmail: 'ops@acme.test', createdBy: owner, taskflowOrganizationId: org._id }))._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('docxText', () => {
  it('reads the paragraphs of a Word file and refuses anything else', () => {
    expect(docxText(docx(['Payment within 60 days & no cap.', 'Second line']))).toBe('Payment within 60 days & no cap.\nSecond line');
    expect(() => docxText(Buffer.from('not a zip'))).toThrow(/could not be read/);
  });
});

describe('contract terms (AUT-304)', () => {
  it('keeps payment terms, liability cap and governing law on the contract', async () => {
    const created = await call('sam', 'POST', '/contracts', { title: 'Terms', kind: 'msa', customerOrgId, startDate: '2027-01-01', value: 1000, currency: 'USD', paymentTermsDays: 45, liabilityCap: ' 12 months of fees ', governingLaw: 'Laws of India' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ paymentTermsDays: 45, liabilityCap: '12 months of fees', governingLaw: 'Laws of India' });
    const cid = String(created.body.data._id);
    expect((await call('sam', 'PATCH', `/contracts/${cid}`, { paymentTermsDays: 400 })).status).toBe(400);
    const cleared = await call('sam', 'PATCH', `/contracts/${cid}`, { paymentTermsDays: null, governingLaw: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.paymentTermsDays ?? null).toBeNull();
    expect(cleared.body.data.governingLaw ?? null).toBeNull();
    expect(cleared.body.data.liabilityCap).toBe('12 months of fees');
  });
});

describe('AI contract review', () => {
  let id = '';
  let v1 = '';
  let v2 = '';
  let paymentRule = '';
  let liabilityRule = '';
  let reviewId = '';

  it('keeps the workspace’s own playbook and red-flag approvers', async () => {
    expect((await call('sam', 'PUT', '/contracts/review-playbook', { rules: [{ title: 'Payment terms' }] })).status).toBe(400);
    expect((await call('sam', 'PUT', '/contracts/review-playbook', { redFlagApproverIds: [String(new mongoose.Types.ObjectId())] })).status).toBe(400);
    const saved = await call('sam', 'PUT', '/contracts/review-playbook', {
      rules: [
        { title: 'Payment terms', rule: 'Invoices are payable within 45 days at most', severity: 'red', fallback: 'Invoices are payable within 30 days.' },
        { title: 'Liability cap', rule: 'Liability is capped at no less than 12 months of fees', severity: 'amber' },
        // AUT-304: a rule only for retainers is not checked on an MSA.
        { title: 'Hours roll over', rule: 'Unused hours roll over for one month', severity: 'amber', kinds: ['Retainer', 'retainer'] },
      ],
      redFlagApproverIds: [ids.lena],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.rules.map((r: { title: string }) => r.title)).toEqual(['Payment terms', 'Liability cap', 'Hours roll over']);
    expect(saved.body.data.rules.map((r: { kinds: string[] }) => r.kinds)).toEqual([[], [], ['retainer']]);
    [paymentRule, liabilityRule] = saved.body.data.rules.map((r: { _id: string }) => r._id);
    expect(saved.body.data.redFlagApproverIds).toEqual([ids.lena]);
  });

  it('reviews the redline against the draft: terms with quotes, flags, changes and obligations', async () => {
    const created = await call('sam', 'POST', '/contracts', { title: 'Acme MSA', kind: 'msa', customerOrgId, startDate: '2027-01-01', endDate: '2027-12-31', value: 100000, currency: 'USD' });
    id = String(created.body.data._id);
    v1 = (await call('sam', 'POST', `/contracts/${id}/documents`, upload('acme-msa-v1.docx', docx(DRAFT), DOCX))).body.data.documents[0]._id;
    const second = await call('sam', 'POST', `/contracts/${id}/documents`, upload('acme-msa-v2.docx', docx(REDLINE), DOCX));
    expect(second.status).toBe(201);
    v2 = second.body.data.documents[1]._id;

    reply({
      summary: 'Acme’s redline raises the fee and lengthens payment terms.',
      terms: {
        endDate: { value: '2027-12-31', quote: 'Term: 1 January 2027 to 31 December 2027.', page: 1 },
        value: { value: 120000, quote: 'Fees: USD 120,000.', page: 1 },
        currency: { value: 'usd', quote: 'Fees: USD 120,000.' },
        paymentTermsDays: { value: 60, quote: 'Invoices are payable within 60 days.' },
        governingLaw: { value: 'Laws of England', quote: 'This agreement is governed by the laws of England.' },
        noticePeriodDays: { value: 30, quote: 'Either party may give 30 days notice.' },
        startDate: { value: '2027-02-30', quote: 'x' },
        bogus: { value: 'x', quote: 'x' },
      },
      flags: [
        { rule: paymentRule, level: 'red', clause: 'Invoices are payable within 60 days.', explanation: '60 days is more than the 45 allowed.', fallback: '' },
        { rule: liabilityRule, level: 'red', clause: '', explanation: 'No liability cap is stated.', fallback: 'Liability is capped at 12 months of fees.' },
        { rule: 'not-a-rule', level: 'red', clause: 'x' },
      ],
      obligations: [{ title: 'Monthly status report', party: 'us', recurrence: 'monthly', due: null, quote: 'The Supplier shall deliver a monthly status report.' }],
      changes: [{ summary: 'Fees go up from 100,000 to 120,000.', before: 'Fees: USD 100,000.', after: 'Fees: USD 120,000.' }],
    });
    const r = await call('sam', 'POST', `/contracts/${id}/reviews`, { compareToDocumentId: v1 });
    expect(r.status).toBe(201);
    const review = r.body.data;
    reviewId = review._id;
    expect(review).toMatchObject({ documentVersion: 2, comparedVersion: 1 });

    const sent = lastRequest() as { user: string; files?: unknown[] };
    expect(sent.user).toContain('<earlier_version>');
    expect(sent.user).toContain('Invoices are payable within 30 days.');
    expect(sent.user).toContain('<later_version>');
    expect(sent.user).toContain(`${paymentRule} | Payment terms`);
    expect(sent.user).not.toContain('Hours roll over');
    expect(sent.files).toBeUndefined();

    const terms = Object.fromEntries(review.terms.map((t: { field: string }) => [t.field, t]));
    expect(Object.keys(terms).sort()).toEqual(['currency', 'endDate', 'governingLaw', 'noticePeriodDays', 'paymentTermsDays', 'value']);
    expect(terms.value).toMatchObject({ value: 120000, verified: true, applicable: true });
    expect(terms.currency.value).toBe('USD');
    expect(terms.noticePeriodDays.verified).toBe(false);
    // Payment terms, liability cap and governing law are contract fields since AUT-304.
    expect(terms.paymentTermsDays.applicable).toBe(true);
    expect(terms.governingLaw).toMatchObject({ value: 'Laws of England', applicable: true });

    expect(review.flags.map((f: { ruleTitle: string; level: string }) => `${f.ruleTitle}:${f.level}`)).toEqual(['Payment terms:red', 'Liability cap:amber']);
    expect(review.flags[0].fallback).toBe('Invoices are payable within 30 days.');
    expect(review.changes).toHaveLength(1);
    expect(review.obligations[0]).toMatchObject({ title: 'Monthly status report', party: 'us', recurrence: 'monthly' });
    expect((await call('sam', 'GET', `/contracts/${id}/reviews`)).body.data[0]._id).toBe(reviewId);
  });

  it('needs the AI permission', async () => {
    expect((await call('vic', 'POST', `/contracts/${id}/reviews`, {})).status).toBe(403);
  });

  it('puts only the chosen terms into the contract', async () => {
    expect((await call('sam', 'POST', `/contracts/${id}/reviews/${reviewId}/apply`, { fields: ['startDate'] })).status).toBe(400);
    const applied = await call('sam', 'POST', `/contracts/${id}/reviews/${reviewId}/apply`, { fields: ['value', 'currency', 'paymentTermsDays', 'governingLaw'] });
    expect(applied.status).toBe(200);
    expect(applied.body.data).toMatchObject({ value: 120000, currency: 'USD', paymentTermsDays: 60, governingLaw: 'Laws of England' });
    const list = (await call('sam', 'GET', `/contracts/${id}/reviews`)).body.data[0];
    expect(list.terms.find((t: { field: string }) => t.field === 'value').appliedAt).toBeTruthy();
    expect(list.terms.find((t: { field: string }) => t.field === 'endDate').appliedAt).toBeUndefined();
  });

  it('sends the red flags to the red-flag approvers before activation', async () => {
    const held = await call('sam', 'PATCH', `/contracts/${id}`, { status: 'active' });
    expect(held.status).toBe(409);
    expect(held.body.message).toMatch(/1 red flag/);
    const req = await ApprovalRequest.findOne({ recordType: 'contract', recordId: id, status: 'pending' }).lean();
    expect(req).toMatchObject({ source: 'built_in', contentKey: `redflags:${reviewId}` });
    expect(req!.steps.map((s) => s.name)).toEqual(['Red-flag review']);
    expect(req!.currentApproverIds.map(String)).toEqual([ids.lena]);
    // AUT-304: the approver sees each red flag with its clause, why, and the wording to propose.
    const detail = (await approvals.getRequest(orgId, String(req!._id), { userId: ids.lena } as never)) as { redFlags?: unknown[] };
    expect(detail.redFlags).toEqual([
      { ruleTitle: 'Payment terms', clause: 'Invoices are payable within 60 days.', page: null, explanation: '60 days is more than the 45 allowed.', fallback: 'Invoices are payable within 30 days.' },
    ]);
    await expect(approvals.decide(orgId, String(req!._id), { userId: ids.sam }, 'approve')).rejects.toThrow(/your own request/);
    await approvals.decide(orgId, String(req!._id), { userId: ids.lena }, 'approve');
    const active = await call('sam', 'PATCH', `/contracts/${id}`, { status: 'active' });
    expect(active.status).toBe(200);
    expect(active.body.data.status).toBe('active');
  });

  it('sends a PDF to the model as a file', async () => {
    const pdf = await call('sam', 'POST', `/contracts/${id}/documents`, upload('acme-msa-v3.pdf', Buffer.from('%PDF-1.4 signed copy'), 'application/pdf'));
    expect(pdf.status).toBe(201);
    reply({ summary: 'Signed copy.', terms: { value: { value: 120000, quote: 'Fees: USD 120,000.', page: 2 } }, flags: [], obligations: [], changes: [] });
    const r = await call('sam', 'POST', `/contracts/${id}/reviews`, {});
    expect(r.status).toBe(201);
    const sent = lastRequest() as { files?: Array<{ mediaType: string }> };
    expect(sent.files?.map((f) => f.mediaType)).toEqual(['application/pdf']);
    expect(r.body.data.terms[0]).toMatchObject({ field: 'value', page: 2, verified: null });
    expect(r.body.data.changes).toEqual([]);
  });
});
