/** AUT-102: importing employees from a CSV file. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { EMPLOYEE_IMPORT_TEMPLATE } from '../../shared/employeeImport';
import type { GrantActor } from '../auth/grantGuard';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Role } from '../roles/role.model';
import { reachOf } from './dataScope';
import { importAmount, importDate, importEmployees, listEmployeeImports, previewEmployeeImport } from './employeeImport.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsEmployeeImport } from './models/hrmsEmployeeImport.model';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const T = TASK_FLOW_PERMISSIONS;
const H = T.TASKFLOW.HR;
const FULL = [H.EMPLOYEE.CREATE, H.EMPLOYEE.UPDATE, H.EMPLOYEE.LIST, H.PAYROLL.MANAGE, H.SCOPE.ALL, T.AUTH.USER.CREATE, T.TASKFLOW.RESOURCES.TEAM.MANAGE, ...Object.values(T.TASKFLOW.SELF).flatMap((v) => Object.values(v as Record<string, string>))];
let mongo: MongoMemoryServer;
let org = '';
let adminId = '';
const actor = (permissions: string[] = FULL): GrantActor => ({ id: adminId, permissions });

const HEAD = EMPLOYEE_IMPORT_TEMPLATE.trim();
type Cells = Partial<Record<'name' | 'email' | 'code' | 'dept' | 'title' | 'level' | 'type' | 'joined' | 'manager' | 'pay' | 'currency' | 'location' | 'teams' | 'role', string>>;
const line = (c: Cells) =>
  [c.name ?? c.email?.split('@')[0] ?? '', c.email, c.code, c.dept, c.title, c.level, c.type, c.joined ?? '2025-04-01', c.manager, c.pay, c.currency, c.location, c.teams, c.role].map((v) => `"${v ?? ''}"`).join(',');
const csv = (...rows: Cells[]) => [HEAD, ...rows.map(line)].join('\n');
const preview = (text: string, a = actor(), reach: Parameters<typeof previewEmployeeImport>[3] = null) => previewEmployeeImport(org, { csv: text }, a, reach);
const run = (text: string, a = actor(), reach: Parameters<typeof previewEmployeeImport>[3] = null) => importEmployees(org, { csv: text, fileName: 'staff.csv' }, a, reach);
const problemsOf = async (text: string, a = actor()) => (await preview(text, a)).rows.map((r) => r.problems.join(' / '));
const byEmail = async (email: string) => (await HrmsEmployee.findOne({ email }).lean())!;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([HrmsEmployee.syncIndexes(), HrmsEmployeeImport.syncIndexes()]);
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Co', baseCurrencyCode: 'INR' });
  const role = await Role.create({ name: 'HR', permissions: FULL });
  await Role.create([{ name: 'Staff', permissions: [] }, { name: 'Boss', permissions: [T.AUTH.USER.CHANGE_ROLE] }]);
  const admin = await User.create({ email: 'hr@co.test', name: 'Hana', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
  adminId = String(admin._id);
  await OrganizationMember.create({ organization: org, user: admin._id, role: 'org_member', status: 'active' });
  await ResourceTeam.create([{ taskflowOrganizationId: org, name: 'Dev', memberIds: [adminId] }, { taskflowOrganizationId: org, name: 'QA' }]);
});

it('imports a 46-person company in one go: managers in any order, codes, pay history, teams and accounts', async () => {
  // The chief is last; everyone reports up through leads who are themselves further down the file.
  const people: Cells[] = Array.from({ length: 41 }, (_, i) => ({ email: `p${i}@co.test`, manager: `lead${i % 4}@co.test`, dept: 'Engineering', level: 'junior', pay: '12,00,000', ...(i < 3 ? { teams: 'dev; QA', role: 'staff' } : {}) }));
  const file = csv(...people, ...[0, 1, 2, 3].map((i) => ({ email: `lead${i}@co.test`, manager: 'CEO-1', dept: 'engineering', pay: '3000000', currency: 'usd' })), { email: 'ceo@co.test', code: 'CEO-1', type: 'Full time', joined: '05/01/2020' });
  expect(await preview(file)).toMatchObject({ total: 46, ready: 46, errors: 0, invites: 3, newDepartments: ['Engineering'] });
  expect(await HrmsEmployee.countDocuments()).toBe(0);

  const out = await run(file);
  expect(out).toMatchObject({ rows: 46, created: 46, skipped: 0, failed: 0, problems: [] });
  const [ceo, lead, p0] = [await byEmail('ceo@co.test'), await byEmail('lead0@co.test'), await byEmail('p0@co.test')];
  expect([String(lead.managerId), String(p0.managerId)]).toEqual([String(ceo._id), String(lead._id)]);
  expect(ceo.employeeCode).toBe('CEO-1');
  expect(ceo.joinedDate.toISOString().slice(0, 10)).toBe('2020-01-05');
  expect(p0).toMatchObject({ annualCtc: 1200000, currency: 'INR', level: 'Junior', department: 'Engineering' });
  expect(lead).toMatchObject({ annualCtc: 3000000, currency: 'USD', department: 'Engineering' });
  const codes = await HrmsEmployee.distinct('employeeCode');
  expect(codes).toHaveLength(46);
  expect(codes.filter((c) => /^EMP-\d{4}$/.test(String(c)))).toHaveLength(45);

  const pay = await mongoose.connection.collection('hrmspaychanges').find({ employeeId: p0._id }).toArray();
  expect(pay).toHaveLength(1);
  expect(pay[0].effectiveDate.toISOString().slice(0, 10)).toBe('2025-04-01');

  const user = (await User.findOne({ email: 'p0@co.test' }).lean())!;
  expect(String(p0.userId)).toBe(String(user._id));
  const teams = await ResourceTeam.find().sort({ name: 1 }).lean();
  expect(teams.map((t) => t.memberIds.length)).toEqual([4, 3]);

  // The same file again adds nobody.
  expect(await preview(file)).toMatchObject({ ready: 0, exists: 46, errors: 0 });
  await expect(run(file)).rejects.toMatchObject({ statusCode: 400 });
  expect(await HrmsEmployee.countDocuments()).toBe(46);
  expect((await listEmployeeImports(org)).map((h) => [h.status, h.created])).toEqual([['failed', 0], ['done', 46]]);
});

it('leaves out bad rows and everyone under them, and imports the rest', async () => {
  const file = csv({ email: 'ok@co.test' }, { email: 'bad@co.test', level: 'Wizard' }, { email: 'under@co.test', manager: 'bad@co.test' }, { email: 'deeper@co.test', manager: 'under@co.test' });
  const out = await run(file);
  expect(out).toMatchObject({ created: 1, failed: 3 });
  expect(out.problems.map((p) => [p.row, p.created])).toEqual([[3, false], [4, false], [5, false]]);
  expect(await HrmsEmployee.distinct('email')).toEqual(['ok@co.test']);
  // Fixed and sent again: the first person is skipped, the others go in.
  expect(await run(csv({ email: 'ok@co.test' }, { email: 'bad@co.test', level: 'Lead' }, { email: 'under@co.test', manager: 'bad@co.test' }))).toMatchObject({ created: 2, skipped: 1, failed: 0 });
});

it('explains each kind of problem', async () => {
  await HrmsEmployee.create([
    { taskflowOrganizationId: org, employeeCode: 'E1', name: 'Old', email: 'old@co.test', joinedDate: new Date() },
    { taskflowOrganizationId: org, employeeCode: 'E2', name: 'Gone', email: 'gone@co.test', joinedDate: new Date(), status: 'terminated' },
  ]);
  const expected: Array<[Cells, RegExp]> = [
    [{ name: 'x', email: 'nope' }, /Email is not valid/],
    [{ email: 'dup@co.test' }, /more than once/],
    [{ email: 'dup@co.test' }, /more than once/],
    [{ email: 'code@co.test', code: 'e1' }, /already in use/],
    [{ email: 'old@co.test' }, /Already in HR as E1$/],
    [{ email: 'gone@co.test' }, /has left/],
    [{ email: 'm1@co.test', manager: 'who@co.test' }, /Unknown manager/],
    [{ email: 'm2@co.test', manager: 'gone@co.test' }, /Gone has left/],
    [{ email: 'self@co.test', manager: 'self@co.test' }, /report to themselves/],
    [{ email: 'a@co.test', manager: 'b@co.test' }, /circle: a → b → a/],
    [{ email: 'b@co.test', manager: 'a@co.test' }, /circle/],
    [{ email: 'c@co.test', manager: 'b@co.test' }, /cannot be imported/],
    [{ email: 'd1@co.test', joined: '31/02/2026' }, /Unreadable joining date/],
    [{ email: 'd2@co.test', joined: ' ' }, /No joining date/],
    [{ email: 'p1@co.test', pay: '1200,50' }, /Unreadable pay/],
    [{ email: 't1@co.test', teams: 'Nope', role: 'Staff' }, /Unknown team "Nope"/],
    [{ email: 't2@co.test', teams: 'Dev' }, /Teams need a sign-in account/],
    [{ email: 'r1@co.test', role: 'Nope' }, /Unknown role/],
    [{ email: 'r2@co.test', role: 'Boss' }, /may not give out/],
    [{ email: 'ty@co.test', type: 'robot' }, /Unknown employment type/],
    [{ email: 'cu@co.test', currency: 'rupees' }, /Unknown currency/],
    [{ email: 'hr@co.test', teams: 'QA' }, /^$/],
  ];
  const got = await problemsOf(csv(...expected.map(([c]) => c)));
  expected.forEach(([, re], i) => expect(got[i]).toMatch(re));
  await expect(preview('Name,Email\nA,a@co.test')).rejects.toThrow('Missing column: Joining date');
  await expect(preview(HEAD)).rejects.toThrow('no people');
});

it('checks pay, invite and team rights', async () => {
  const basic = actor([H.EMPLOYEE.CREATE, H.SCOPE.ALL]);
  expect(await problemsOf(csv({ email: 'a@co.test', pay: '5' }, { email: 'b@co.test', role: 'Staff' }, { email: 'c@co.test', teams: 'Dev', role: 'Staff' }, { email: 'd@co.test' }), basic)).toEqual([
    expect.stringMatching(/set pay/),
    expect.stringMatching(/invite people/),
    expect.stringMatching(/change teams/),
    '',
  ]);
});

it('someone with team access can only add people below themselves', async () => {
  const lead = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'L1', name: 'Lead', email: 'lead@co.test', joinedDate: new Date(), userId: adminId });
  await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'O1', name: 'Other', email: 'other@co.test', joinedDate: new Date() });
  const reach = await reachOf(new mongoose.Types.ObjectId(org), adminId, 'team');
  const out = await run(csv({ email: 'deep@co.test', manager: 'new@co.test' }, { email: 'new@co.test', manager: 'L1' }, { email: 'x@co.test', manager: 'other@co.test' }, { email: 'y@co.test' }), actor(), reach);
  expect(out).toMatchObject({ created: 2, failed: 2 });
  expect(String((await byEmail('new@co.test')).managerId)).toBe(String(lead._id));
});

it('links an existing member without touching their role, and keeps automatic codes clear of given ones', async () => {
  const out = await run(csv({ email: 'auto@co.test' }, { email: 'given@co.test', code: 'EMP-0001' }, { email: 'hr@co.test', teams: 'QA' }));
  expect(out).toMatchObject({ created: 3, problems: [] });
  expect((await byEmail('given@co.test')).employeeCode).toBe('EMP-0001');
  expect(String((await byEmail('hr@co.test')).userId)).toBe(adminId);
});

it('two imports of the same file at once add everyone only once', async () => {
  const file = csv({ email: 'a@co.test' }, { email: 'b@co.test' });
  const results = await Promise.allSettled([run(file), run(file)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await HrmsEmployee.countDocuments()).toBe(2);
});

it('an account that cannot be created is reported, and the person is still in HR', async () => {
  process.env.MAX_USERS = '2';
  try {
    expect(await problemsOf(csv({ email: 'a@co.test', role: 'Staff' }, { email: 'b@co.test', role: 'Staff' }))).toEqual(['', expect.stringMatching(/User limit/)]);
  } finally {
    delete process.env.MAX_USERS;
  }
});

it('reads dates and amounts strictly', () => {
  expect([importDate('1/2/2026', 'DMY'), importDate('1/2/2026', 'MDY'), importDate('2026-2-1', 'MDY'), importDate('1/2/26', 'DMY')]).toEqual(['2026-02-01', '2026-01-02', '2026-02-01', null]);
  expect(['12,00,000', '1,200,000.50', '1200', '1.200', '-5', '1200,50', '₹5'].map(importAmount)).toEqual([1200000, 1200000.5, 1200, null, null, null, null]);
});
