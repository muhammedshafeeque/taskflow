/**
 * AUT-195: legal entities with their own tax registrations, address and bank details; documents take the right
 * entity by default; and regional formats with a person's own choice over the workspace's.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Role } from '../roles/role.model';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { LegalEntity } from './models/legalEntity.model';
import { Project } from '../projects/project.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { PurchaseOrder } from '../procurement/models/purchaseOrder.model';
import { HrmsPayrollRun } from '../hrms/models/hrmsPayroll.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
const token: Record<string, string> = {};
const id: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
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
  await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  org = String((await Organization.create({ name: 'Infaz', slug: 'infaz', createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Infaz', address: 'MG Road', city: 'Kochi', country: 'India', taxId: '32ABCDE1234F1Z5', baseCurrencyCode: 'INR' });
  const reader = await Role.create({ name: 'Reader', permissions: ['taskflow.core.company.read'] });
  for (const [name, extra] of [['ana', { role: 'admin' }], ['rob', { roleId: reader._id }]] as const) {
    const u = await User.create({ email: `${name}@infaz.test`, name, password: 'Passw0rd!x', mustChangePassword: false, ...extra });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
});

describe('legal entities (AUT-195)', () => {
  it('starts with a default entity from the company profile and adds a branch with its own details', async () => {
    const [first] = (await call('ana', 'GET', '/core/entities')).body.data;
    expect(first).toMatchObject({ name: 'Infaz', isDefault: true, defaultCurrencyCode: 'INR', address: { line1: 'MG Road', city: 'Kochi' } });

    expect((await call('ana', 'POST', '/core/entities', { name: 'Dubai branch', taxRegistrations: [{ type: 'GSTIN', number: 'NOT-A-GSTIN' }] })).status).toBe(400);
    const made = await call('ana', 'POST', '/core/entities', {
      name: 'Dubai branch',
      legalName: 'Infaz FZE',
      address: { line1: 'Office 4', city: 'Dubai', postalCode: '00000', country: 'United Arab Emirates' },
      taxRegistrations: [{ type: 'TRN', number: '100 123 456 700 003' }],
      bankAccounts: [{ bankName: 'Emirates NBD', accountName: 'Infaz FZE', accountNumber: '1012 3456 7890', iban: 'AE07 0331 2345 6789 0123 456', swift: 'ebiladax', currencyCode: 'aed', isDefault: true }],
      defaultCurrencyCode: 'aed',
    });
    expect(made.status).toBe(201);
    const branch = made.body.data;
    expect(branch).toMatchObject({ legalName: 'Infaz FZE', defaultCurrencyCode: 'AED', taxRegistrations: [{ type: 'TRN', number: '100123456700003' }] });
    expect(branch.bankAccounts[0]).toMatchObject({ accountLast4: '7890', accountNumberMasked: '•••• 7890', swift: 'EBILADAX', iban: 'AE070331234567890123456' });
    expect(branch.bankAccounts[0].accountNumber).toBeUndefined();
    expect(JSON.stringify(await LegalEntity.findById(branch._id).lean())).not.toContain('101234567890');

    // The full number only for someone who manages the company, and only when asked.
    const full = (await call('ana', 'GET', '/core/entities?reveal=true')).body.data.find((e: { _id: string }) => e._id === branch._id);
    expect(full.bankAccounts[0].accountNumber).toBe('101234567890');
    const shown = (await call('rob', 'GET', '/core/entities?reveal=true')).body.data.find((e: { _id: string }) => e._id === branch._id);
    expect(shown.bankAccounts[0].accountNumber).toBeUndefined();
    expect((await call('rob', 'POST', '/core/entities', { name: 'X' })).status).toBe(403);

    // Editing keeps the saved account number when none is typed, and one default stays.
    await call('ana', 'PATCH', `/core/entities/${branch._id}`, { isDefault: true, bankAccounts: [{ _id: branch.bankAccounts[0]._id, bankName: 'ENBD' }] });
    const again = (await call('ana', 'GET', '/core/entities?reveal=true')).body.data;
    expect(again.filter((e: { isDefault: boolean }) => e.isDefault).map((e: { name: string }) => e.name)).toEqual(['Dubai branch']);
    expect(again[0].bankAccounts[0]).toMatchObject({ bankName: 'ENBD', accountNumber: '101234567890' });
    expect((await call('ana', 'PATCH', `/core/entities/${branch._id}`, { archived: true })).status).toBe(400);

    await flushAuditLogs();
    const audit = await AuditLog.find({ action: { $in: ['core.entity.create', 'core.entity.update'] } }).lean();
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit)).not.toContain('101234567890');
  });

  it('gives new documents the project entity, then the account entity, then the default', async () => {
    const [main] = (await call('ana', 'GET', '/core/entities')).body.data;
    const branch = (await call('ana', 'POST', '/core/entities', { name: 'Branch' })).body.data;
    const project = await Project.create({ name: 'App', key: 'APP', lead: id.ana, taskflowOrganizationId: org });
    const vendor = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Vendor', ownerId: id.ana });
    expect((await call('ana', 'PUT', `/core/entities/${branch._id}/assign`, { kind: 'project', id: String(project._id) })).status).toBe(200);

    const po = (n: string, extra: Record<string, unknown>) => PurchaseOrder.create({ taskflowOrganizationId: org, poNumber: n, title: n, vendorAccountId: vendor._id, createdBy: id.ana, ...extra });
    expect(String((await po('PO-1', { projectId: project._id })).get('legalEntityId'))).toBe(branch._id);
    expect(String((await po('PO-2', {})).get('legalEntityId'))).toBe(main._id);
    const chosen = await po('PO-3', { projectId: project._id, legalEntityId: main._id });
    expect(String(chosen.get('legalEntityId'))).toBe(main._id);
    const run = await HrmsPayrollRun.create({ taskflowOrganizationId: org, period: '2026-12' });
    expect(String(run.get('legalEntityId'))).toBe(main._id);
  });
});

describe('regional formats (AUT-195)', () => {
  it('uses the workspace defaults and lets each person choose their own', async () => {
    expect((await call('rob', 'GET', '/core/regional')).body.data.effective).toEqual({ dateFormat: 'DD/MM/YYYY', numberFormat: '1,234,567.89', weekStart: 1, language: 'en' });
    expect((await call('rob', 'PUT', '/core/regional', { numberFormat: '12,34,567.89' })).status).toBe(403);
    expect((await call('ana', 'PUT', '/core/regional', { numberFormat: '12,34,567.89', language: 'en-IN' })).status).toBe(200);
    expect((await call('ana', 'PUT', '/core/regional', { dateFormat: 'nonsense' })).status).toBe(400);
    expect((await call('rob', 'PUT', '/core/regional/me', { dateFormat: 'YYYY-MM-DD', weekStart: 0 })).body.data.effective).toEqual({ dateFormat: 'YYYY-MM-DD', numberFormat: '12,34,567.89', weekStart: 0, language: 'en-IN' });
    expect((await call('rob', 'PUT', '/core/regional/me', { dateFormat: null })).body.data.effective.dateFormat).toBe('DD/MM/YYYY');
    expect((await call('ana', 'GET', '/core/regional')).body.data.effective.weekStart).toBe(1);
  });
});

describe('company date format (AUT-214)', () => {
  it('is set and returned on the company profile, defaults from the country, and unknown fields are refused', async () => {
    // India writes day first; the workspace chose no date format yet in this test (AUT-195 set only numbers and language).
    expect((await call('ana', 'GET', '/core/company')).body.data.dateFormat).toBe('DD/MM/YYYY');
    expect((await call('ana', 'PATCH', '/core/company', { country: 'United States' })).body.data.dateFormat).toBe('MM/DD/YYYY');
    expect((await call('ana', 'PATCH', '/core/company', { country: 'India' })).body.data.dateFormat).toBe('DD/MM/YYYY');

    const set = await call('ana', 'PATCH', '/core/company', { dateFormat: 'DD-MMM-YYYY' });
    expect(set.status).toBe(200);
    expect(set.body.data.dateFormat).toBe('DD-MMM-YYYY');
    expect((await call('ana', 'GET', '/core/company')).body.data.dateFormat).toBe('DD-MMM-YYYY');
    expect((await call('ana', 'GET', '/core/regional')).body.data.workspace.dateFormat).toBe('DD-MMM-YYYY');
    // A chosen format stays when the country changes.
    expect((await call('ana', 'PATCH', '/core/company', { country: 'United States' })).body.data.dateFormat).toBe('DD-MMM-YYYY');

    expect((await call('ana', 'PATCH', '/core/company', { dateFormat: 'DD/MM/YY' })).status).toBe(400);
    const name = (await call('ana', 'GET', '/core/company')).body.data.companyName;
    const unknown = await call('ana', 'PATCH', '/core/company', { companyName: 'Changed', dateFormt: 'DD/MM/YYYY' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toMatch(/dateFormt/);
    expect((await call('ana', 'GET', '/core/company')).body.data.companyName).toBe(name);
    // What GET returns can be sent back unchanged.
    const company = (await call('ana', 'GET', '/core/company')).body.data;
    const { regionalFormats: _formats, ...roundTrip } = company;
    expect((await call('ana', 'PATCH', '/core/company', roundTrip)).status).toBe(200);
    expect((await call('rob', 'PATCH', '/core/company', { dateFormat: 'YYYY-MM-DD' })).status).toBe(403);
  });
});

