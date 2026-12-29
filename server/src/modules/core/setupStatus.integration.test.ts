/** AUT-97: a fresh workspace lists its missing settings, and each check clears once its setting is saved. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { errorHandler } from '../../middleware/errorHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { createToken } from '../apiTokens/apiToken.service';
import { savePolicy } from '../approvals/approvals.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { updatePayrollSettings } from '../hrms/payroll.service';
import { createHoliday, upsertLeaveType } from '../hrms/policy.service';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Role } from '../roles/role.model';
import { updateServiceSettings } from '../service-desk/desk.service';
import { SlaPolicy } from '../service-desk/models/slaPolicy.model';
import { coreRoutes } from './core.routes';
import { invalidatePlatformModuleCache, setCurrencyActive, updateCompanySettings } from './core.service';
import { Currency } from './models/currency.model';
import { PlatformModuleSettings } from './models/platformModuleSettings.model';
import { registerSetupCheck, unregisterSetupCheck, type SetupItem } from './setupRegistry';
import { listLegalEntities, updateLegalEntity } from './legalEntity.service';
import { allDataSets, loadDataSet } from './referenceData/registry';

jest.setTimeout(120_000);
const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const ADMIN = [
  T.CORE.COMPANY.UPDATE, T.CORE.CURRENCY.MANAGE, T.PLATFORM.SETTINGS.MANAGE, T.SERVICE.SETTINGS.MANAGE,
  T.HR.POLICY.MANAGE, T.HR.PAYROLL.MANAGE, T.APPROVALS.POLICY.MANAGE,
];
const ALL = [
  'core.company', 'core.entities', 'core.currencies', 'core.email', 'service.default_sla', 'service.support_levels',
  'hrms.leave_types', 'hrms.holidays', 'hrms.payroll', 'core.approval_chains',
  // AUT-248: the test server runs on localhost addresses, which the check warns about.
  'core.addresses',
  // AUT-256: the standard lists (countries, currencies, regions) are not loaded in a fresh database.
  'core.reference_data',
];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function user(name: string, permissions: string[]) {
  const role = await Role.create({ name, permissions });
  const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
  id[name] = String(u._id);
  await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  token[name] = (await createToken(id[name], org, { name: 't' })).token;
}
async function status(who = 'adam') {
  const res = await fetch(`${base}/setup-status`, { headers: { Authorization: `Bearer ${token[who]}` } });
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as { data: { items: SetupItem[]; open: number } };
  return { ...data, by: Object.fromEntries(data.items.map((i) => [i.id, i])) };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/', coreRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  invalidatePlatformModuleCache();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  await user('adam', ADMIN);
});

it('lists everything missing in a fresh workspace, with where to fix it', async () => {
  const s = await status();
  expect(s.items.map((i) => i.id).sort()).toEqual([...ALL].sort());
  expect(s.open).toBe(ALL.length);
  for (const i of s.items) {
    expect(i.message).toBeTruthy();
    // Email and the app's addresses are set in the server configuration, so they have no page to link to.
    if (i.id !== 'core.email' && i.id !== 'core.addresses') expect(i.link).toMatch(/^\//);
  }
  expect(s.by['service.default_sla']).toMatchObject({ status: 'missing', link: '/service/sla' });
});

it('clears each check once its setting is saved', async () => {
  const ok = async (check: string) => expect((await status()).by[check]).toMatchObject({ status: 'ok', message: null });

  await updateCompanySettings(org, { address: '1 High Street', country: 'India' });
  expect((await status()).by['core.company'].message).toContain('time zone');
  await updateCompanySettings(org, { timezone: 'Asia/Kolkata' });
  await ok('core.company');

  // AUT-195: the default legal entity, made from the profile, still needs its legal details.
  expect((await status()).by['core.entities'].message).toMatch(/full address, tax registration, bank account/);
  const [entity] = await listLegalEntities(org);
  await updateLegalEntity(org, entity._id, {
    legalName: 'Co Private Limited',
    address: { line1: '1 High Street', city: 'Kochi', state: 'Kerala', postalCode: '682001', country: 'India' },
    taxRegistrations: [{ type: 'GSTIN', number: '32AAACC1234F1Z5' }],
    bankAccounts: [{ bankName: 'Bank', accountName: 'Co', accountNumber: '001234567890', ifsc: 'HDFC0001234' }],
  }, id.adam);
  await ok('core.entities');

  const load = await fetch(`${base}/currencies/load-standard`, { method: 'POST', headers: { Authorization: `Bearer ${token.adam}` } });
  expect(((await load.json()) as { data: { added: number } }).data.added).toBeGreaterThan(20);
  await ok('core.currencies');
  // AUT-257: new currencies start switched off except the base currency, so turn another one on first.
  await setCurrencyActive('EUR', true);
  await setCurrencyActive('USD', false);
  expect((await status()).by['core.currencies']).toMatchObject({ status: 'warning' });

  // AUT-256: currencies added by the button above have no recorded version yet; loading the lists clears the check.
  expect((await status()).by['core.reference_data']).toMatchObject({ status: 'missing', message: expect.stringContaining('countries') });
  // Every server list (currencies, countries, regions, skills, software end-of-support dates…).
  await import('./referenceData/dataSets');
  for (const def of allDataSets().filter((d) => d.scope === 'server')) await loadDataSet(def.id, { id: '', permissions: [] }, undefined, undefined, { skipPermission: true });
  await ok('core.reference_data');

  const policy = await SlaPolicy.create({ taskflowOrganizationId: org, name: 'Standard', targets: [] });
  expect((await status()).by['service.default_sla']).toMatchObject({ status: 'missing', link: '/service/settings' });
  await updateServiceSettings(org, { defaultSlaPolicyId: String(policy._id) });
  expect((await status()).by['service.default_sla'].message).toContain('no targets');
  await SlaPolicy.updateOne({ _id: policy._id }, { targets: [{ priority: 'high', firstResponseMinutes: 60, resolutionMinutes: 480 }] });
  await ok('service.default_sla');
  await updateServiceSettings(org, { escalation: { levels: [{ key: 'l1', name: 'L1', teamIds: [] }] } });
  await ok('service.support_levels');

  await upsertLeaveType(org, { name: 'Casual', code: 'casual' });
  await ok('hrms.leave_types');
  await createHoliday(org, { name: 'Founders day', date: `${new Date().getFullYear()}-06-15` });
  // AUT-262: from November the check also wants next year's holidays.
  await createHoliday(org, { name: 'Founders day', date: `${new Date().getFullYear() + 1}-06-15` });
  await ok('hrms.holidays');
  await updatePayrollSettings(org, { workingDaysPerMonth: 21 });
  await ok('hrms.payroll');

  const before = env.isSmtpEnabled;
  (env as { isSmtpEnabled: boolean }).isSmtpEnabled = true;
  try {
    await ok('core.email');
  } finally {
    (env as { isSmtpEnabled: boolean }).isSmtpEnabled = before;
  }
});

it('wants somebody able to approve every step of the chains that are on', async () => {
  const chain = () => status().then((s) => s.by['core.approval_chains']);
  const empty = await Role.create({ name: 'Nobody has this', permissions: [] });
  const step = { name: 'Finance', kind: 'role', roleId: String(empty._id) };
  await savePolicy(org, 'invoice', { enabled: true, steps: [step] }, { userId: id.adam });
  expect(await chain()).toMatchObject({ status: 'missing', message: expect.stringContaining('(Finance)') });
  await savePolicy(org, 'invoice', { fallbackUserIds: [id.adam] }, { userId: id.adam });
  expect((await chain()).status).toBe('ok');

  await savePolicy(org, 'leave', { enabled: true, steps: [{ name: 'Manager', kind: 'manager' }] }, { userId: id.adam });
  expect(await chain()).toMatchObject({ status: 'missing', message: expect.stringContaining('(Manager)') });
  await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'E', joinedDate: new Date(), managerId: new mongoose.Types.ObjectId() });
  expect((await chain()).status).toBe('ok');
});

it('shows only checks for modules that are on, to people who can fix them', async () => {
  await user('hana', [T.HR.POLICY.MANAGE]);
  await user('dev', []);
  expect((await status('hana')).items.map((i) => i.id).sort()).toEqual(['hrms.holidays', 'hrms.leave_types']);
  expect(await status('dev')).toMatchObject({ items: [], open: 0 });
  await PlatformModuleSettings.updateOne({ key: 'default' }, { $set: { 'enabledModules.hrms': false } }, { upsert: true });
  invalidatePlatformModuleCache();
  expect((await status('hana')).items).toEqual([]);
  expect((await status()).items.some((i) => i.module === 'hrms')).toBe(false);
  expect((await fetch(`${base}/currencies/load-standard`, { method: 'POST', headers: { Authorization: `Bearer ${token.hana}` } })).status).toBe(403);
});

it('a module can register a check, and one that fails is shown without hiding the rest', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  registerSetupCheck({ id: 'test.broken', module: 'core', label: 'Broken', link: '/x', permissions: [T.CORE.COMPANY.UPDATE], run: async () => { throw new Error('boom'); } });
  try {
    const s = await status();
    expect(s.by['test.broken']).toMatchObject({ status: 'warning', label: 'Broken', link: '/x' });
    expect(s.by['test.broken'].message).not.toContain('boom');
    expect(s.items).toHaveLength(ALL.length + 1);
  } finally {
    unregisterSetupCheck('test.broken');
    error.mockRestore();
  }
});

it('loading the standard currencies again changes nothing already there', async () => {
  await Currency.create({ code: 'EUR', name: 'My euro', symbol: 'E', decimalDigits: 2, isActive: false });
  const load = async () => ((await (await fetch(`${base}/currencies/load-standard`, { method: 'POST', headers: { Authorization: `Bearer ${token.adam}` } })).json()) as { data: { added: number } }).data.added;
  expect(await load()).toBeGreaterThan(20);
  expect(await load()).toBe(0);
  expect(await Currency.findOne({ code: 'EUR' }).lean()).toMatchObject({ name: 'My euro', isActive: false });
});
