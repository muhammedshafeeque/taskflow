import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import * as domainNotify from '../notifications/domainNotify';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { invite, update as updateUser } from '../users/users.service';
import { hireCandidate, listChecklists, setTaskDone, startChecklist } from './people.service';
import { updateEmployee } from './hrms.service';
import { migrateEmployeeChecklistTasksIfNeeded } from '../../migrations/migrateEmployeeChecklistTasks';
import { migrateManagerChecklistTasksIfNeeded } from '../../migrations/migrateManagerChecklistTasks';
import { cancelAccountRequest, listAccountRequests } from './accountLink';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsCandidate, HrmsChecklist, HrmsChecklistTemplate, HrmsJobOpening } from './models/hrmsPeople.model';
import type { GrantActor } from '../auth/grantGuard';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS;
const H = T.TASKFLOW.HR;
const STAFF = [...Object.values(T.TASKFLOW.SELF).flatMap((v) => Object.values(v as Record<string, string>))];

let mongo: MongoMemoryServer;
let orgId = '';
let otherOrgId = '';
let staffRoleId = '';
let leadRoleId = '';
let jobId: mongoose.Types.ObjectId;
const ids: Record<string, string> = {};

/** People admin: adds users, changes roles, edits HR. Recruiter: hires only. */
const peopleAdmin = (): GrantActor => ({
  id: ids.admin,
  permissions: [T.AUTH.USER.CREATE, T.AUTH.USER.UPDATE, T.AUTH.USER.CHANGE_ROLE, H.EMPLOYEE.CREATE, H.EMPLOYEE.UPDATE, H.EMPLOYEE.LIST, H.SCOPE.ALL, H.RECRUITMENT.MANAGE, ...STAFF],
});
const userAdminOnly = (): GrantActor => ({ id: ids.admin, permissions: [T.AUTH.USER.CREATE, ...STAFF] });
const recruiter = (): GrantActor => ({ id: ids.recruiter, permissions: [H.RECRUITMENT.MANAGE, H.SCOPE.ALL] });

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
  await HrmsEmployee.syncIndexes();
  jest.restoreAllMocks();
  const [staff, lead] = await Role.create([
    { name: 'Staff', permissions: STAFF },
    { name: 'Team lead', permissions: STAFF },
  ]);
  staffRoleId = String(staff._id);
  leadRoleId = String(lead._id);
  const [org, other] = await Organization.create([
    { name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() },
    { name: 'Other', slug: 'other', createdBy: new mongoose.Types.ObjectId() },
  ]);
  orgId = String(org._id);
  otherOrgId = String(other._id);
  ids.admin = String(new mongoose.Types.ObjectId());
  const adminRole = await Role.create({ name: 'People admin', permissions: peopleAdmin().permissions });
  for (const name of ['admin', 'recruiter']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: name === 'admin' ? adminRole._id : staff._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    ids[name] = String(u._id);
  }
  jobId = (await HrmsJobOpening.create({ taskflowOrganizationId: org._id, title: 'Developer', department: 'Dev', stages: ['Applied', 'Hired'], currency: 'INR' , openings: 50 }))._id as mongoose.Types.ObjectId;
});

const employee = (extra: Record<string, unknown> = {}) =>
  HrmsEmployee.create({ taskflowOrganizationId: orgId, employeeCode: `E-${Math.random().toString(36).slice(2, 7)}`, name: 'Jo', email: 'jo@example.com', joinedDate: new Date(), ...extra });
const candidate = async (email = 'jo@example.com') =>
  String((await HrmsCandidate.create({ taskflowOrganizationId: orgId, jobId, name: 'Jo', email, stage: 'Applied' }))._id);
const linkedUserOf = async (employeeId: unknown) => {
  const e = await HrmsEmployee.findById(employeeId).lean();
  return e?.userId ? String(e.userId) : null;
};

describe('adding a user connects the employee record (AUT-35)', () => {
  it('links the one employee with the same email, when the inviter may edit employees', async () => {
    const emp = await employee();
    const out = await invite({ name: 'Jo', email: 'Jo@Example.com', roleId: staffRoleId }, orgId, peopleAdmin());
    expect(out.employee).toMatchObject({ status: 'linked', employeeId: String(emp._id) });
    expect(await linkedUserOf(emp._id)).toBe(String((out.user as { _id: unknown })._id));
  });

  it('only reports the match when the inviter may not edit employees', async () => {
    const emp = await employee();
    const out = await invite({ name: 'Jo', email: 'jo@example.com', roleId: staffRoleId }, orgId, userAdminOnly());
    expect(out.employee).toMatchObject({ status: 'match_found', employeeId: String(emp._id) });
    expect(await linkedUserOf(emp._id)).toBeNull();
  });

  it('can create the employee record with the account', async () => {
    const out = await invite(
      { name: 'Sam', email: 'sam@example.com', roleId: staffRoleId, employee: { mode: 'create', department: 'QA', designation: 'Tester' } },
      orgId,
      peopleAdmin()
    );
    expect(out.employee.status).toBe('created');
    const e = (await HrmsEmployee.findById(out.employee.employeeId).lean())!;
    expect(e).toMatchObject({ name: 'Sam', email: 'sam@example.com', department: 'QA', designation: 'Tester' });
    expect(String(e.userId)).toBe(String((out.user as { _id: unknown })._id));
    // Without HR create rights the account is still made, and the problem is reported.
    const denied = await invite({ name: 'Al', email: 'al@example.com', roleId: staffRoleId, employee: { mode: 'create' } }, orgId, userAdminOnly());
    expect(denied.employee).toMatchObject({ status: 'failed' });
    expect(await User.exists({ email: 'al@example.com' })).toBeTruthy();
  });

  it('links a chosen employee, but never one already linked to someone else', async () => {
    const someone = await User.create({ email: 'x@example.com', name: 'X', password: 'Passw0rd!x', mustChangePassword: false });
    const taken = await employee({ email: 'other@example.com', userId: someone._id });
    const out = await invite({ name: 'Jo', email: 'jo2@example.com', roleId: staffRoleId, employee: { mode: 'link', employeeId: String(taken._id) } }, orgId, peopleAdmin());
    expect(out.employee).toMatchObject({ status: 'failed', message: expect.stringMatching(/already linked/) });
    expect(await linkedUserOf(taken._id)).toBe(String(someone._id));
  });
});

describe('inviting someone who already has an account (AUT-35)', () => {
  async function personElsewhere() {
    const u = await User.create({ email: 'pat@example.com', name: 'Pat', password: 'Passw0rd!x', mustChangePassword: false, roleId: staffRoleId });
    await OrganizationMember.create({ organization: otherOrgId, user: u._id, role: 'org_member', status: 'active' });
    return String(u._id);
  }

  it('says clearly that the chosen role was not applied, and leaves it unchanged', async () => {
    const pat = await personElsewhere();
    const out = await invite({ name: 'Pat', email: 'pat@example.com', roleId: leadRoleId }, orgId, peopleAdmin());
    expect(out.inviteKind).toBe('workspace_join');
    expect(out.role).toMatchObject({ applied: false, requested: 'Team lead', current: 'Staff' });
    expect(out.role.message).toMatch(/was not changed to Team lead/);
    expect(String((await User.findById(pat).lean())!.roleId)).toBe(staffRoleId);
  });

  it('applies the role when asked to, by someone who may change roles', async () => {
    const pat = await personElsewhere();
    await expect(invite({ name: 'Pat', email: 'pat@example.com', roleId: leadRoleId, applyRole: true }, orgId, userAdminOnly())).rejects.toMatchObject({ statusCode: 403 });
    const out = await invite({ name: 'Pat', email: 'pat@example.com', roleId: leadRoleId, applyRole: true }, orgId, peopleAdmin());
    expect(out.role).toMatchObject({ applied: true, current: 'Team lead' });
    expect(String((await User.findById(pat).lean())!.roleId)).toBe(leadRoleId);
  });

  it('reports the same role as applied', async () => {
    await personElsewhere();
    const out = await invite({ name: 'Pat', email: 'pat@example.com', roleId: staffRoleId }, orgId, peopleAdmin());
    expect(out.role).toMatchObject({ applied: true });
  });
});

describe('hiring sets up the account (AUT-35)', () => {
  it('creates the account with the suggested role and links the new employee', async () => {
    const res = await hireCandidate(orgId, await candidate(), { account: { action: 'create', roleId: staffRoleId } }, ids.admin, peopleAdmin().permissions);
    expect(res.account).toMatchObject({ status: 'created' });
    const user = (await User.findOne({ email: 'jo@example.com' }).lean())!;
    expect(String(user.roleId)).toBe(staffRoleId);
    expect(await OrganizationMember.exists({ organization: orgId, user: user._id, status: 'active' })).toBeTruthy();
    expect(String(res.employee.userId)).toBe(String(user._id));
  });

  it('refuses to create accounts for someone who cannot add users, before hiring', async () => {
    const id = await candidate();
    await expect(hireCandidate(orgId, id, { account: { action: 'create', roleId: staffRoleId } }, ids.recruiter, recruiter().permissions)).rejects.toMatchObject({ statusCode: 403 });
    expect((await HrmsCandidate.findById(id).lean())!.status).toBe('active');
    expect(await HrmsEmployee.countDocuments()).toBe(0);
    await expect(hireCandidate(orgId, id, { account: { action: 'create' } }, ids.admin, peopleAdmin().permissions)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('asks for the account; adding the user later links it and closes the request', async () => {
    const notify = jest.spyOn(domainNotify, 'notifyUsers');
    const res = await hireCandidate(orgId, await candidate(), { account: { action: 'request', roleId: leadRoleId } }, ids.recruiter, recruiter().permissions);
    expect(res.account).toMatchObject({ status: 'requested' });
    expect(notify).toHaveBeenCalledWith(expect.arrayContaining([ids.admin]), 'hr_account_requested', expect.objectContaining({ title: expect.stringContaining('Jo') }), ids.recruiter);

    const requests = await listAccountRequests(orgId);
    expect(requests).toEqual([expect.objectContaining({ name: 'Jo', email: 'jo@example.com', roleId: leadRoleId, roleName: 'Team lead', requestedBy: 'recruiter' })]);

    const out = await invite({ name: 'Jo', email: 'jo@example.com', roleId: leadRoleId }, orgId, peopleAdmin());
    expect(out.employee.status).toBe('linked');
    expect(await listAccountRequests(orgId)).toHaveLength(0);
    expect((await HrmsEmployee.findById(res.employee._id).lean())!.accountRequest).toMatchObject({ status: 'done' });
  });

  it('links an account that already exists in this workspace instead of asking', async () => {
    const u = await User.create({ email: 'jo@example.com', name: 'Jo', password: 'Passw0rd!x', mustChangePassword: false, roleId: staffRoleId });
    await OrganizationMember.create({ organization: orgId, user: u._id, role: 'org_member', status: 'active' });
    const res = await hireCandidate(orgId, await candidate(), { account: { action: 'request' } }, ids.recruiter, recruiter().permissions);
    expect(res.account).toMatchObject({ status: 'linked', userId: String(u._id) });
    expect(String(res.employee.userId)).toBe(String(u._id));
  });

  it('hires without an account by default, and requests can be dismissed', async () => {
    const plain = await hireCandidate(orgId, await candidate('a@example.com'), {}, ids.recruiter, recruiter().permissions);
    expect(plain.account).toMatchObject({ status: 'none' });
    const asked = await hireCandidate(orgId, await candidate('b@example.com'), { account: { action: 'request' } }, ids.recruiter, recruiter().permissions);
    await cancelAccountRequest(orgId, String(asked.employee._id), ids.admin);
    expect(await listAccountRequests(orgId)).toHaveLength(0);
    await expect(cancelAccountRequest(orgId, String(asked.employee._id), ids.admin)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("the new hire's own checklist tasks follow their account (AUT-89)", () => {
  const template = () =>
    HrmsChecklistTemplate.create({
      taskflowOrganizationId: orgId,
      name: 'Staff',
      kind: 'onboarding',
      tasks: [{ title: 'Fill in your details', assignTo: 'employee' }, { title: 'Read the handbook', assignTo: 'employee' }, { title: 'Laptop', assignTo: 'hr' }, { title: 'Meet Jo', assignTo: 'manager' }],
    });
  const holders = async () => Object.fromEntries((await HrmsChecklist.findOne().lean())!.tasks.map((t) => [t.title, t.assigneeId ? String(t.assigneeId) : null]));
  const account = async (email: string) => String((await User.create({ email, name: 'x', password: 'Passw0rd!x', mustChangePassword: false, roleId: staffRoleId }))._id);

  it('are theirs once the requested account is added, and they can tick them', async () => {
    const t = await template();
    const { employee: emp } = await hireCandidate(orgId, await candidate(), { onboardingTemplateId: String(t._id), account: { action: 'request' } }, ids.recruiter, recruiter().permissions);
    expect(await holders()).toMatchObject({ 'Fill in your details': null, Laptop: ids.recruiter });

    const out = await invite({ name: 'Jo', email: 'jo@example.com', roleId: staffRoleId, employee: { mode: 'link', employeeId: String(emp._id) } }, orgId, peopleAdmin());
    const jo = String((out.user as { _id: unknown })._id);
    expect(await holders()).toEqual({ 'Fill in your details': jo, 'Read the handbook': jo, Laptop: ids.recruiter, 'Meet Jo': null });

    const [mine] = await listChecklists(orgId, { mine: '1' }, jo);
    const tick = (title: string) => setTaskDone(orgId, String(mine._id), String(mine.tasks.find((x) => x.title === title)!._id), true, { id: jo, canManage: false });
    expect((await tick('Fill in your details')).tasks[0]).toMatchObject({ done: true });
    await expect(tick('Laptop')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('are theirs when hiring creates the account', async () => {
    const t = await template();
    const res = await hireCandidate(orgId, await candidate(), { onboardingTemplateId: String(t._id), account: { action: 'create', roleId: staffRoleId } }, ids.admin, peopleAdmin().permissions);
    expect((await holders())['Fill in your details']).toBe(res.account.userId);
  });

  it('move when the link is corrected, except tasks done or handed to someone else', async () => {
    const [wrong, right] = [await account('wrong@example.com'), await account('right@example.com')];
    const emp = await employee({ userId: wrong });
    await startChecklist(orgId, { employeeId: String(emp._id), templateId: String((await template())._id) }, ids.admin);
    const cl = (await HrmsChecklist.findOne().lean())!;
    await setTaskDone(orgId, String(cl._id), String(cl.tasks[0]._id), true, { id: wrong, canManage: false });
    const link = (userId: string) => updateEmployee(String(emp._id), orgId, { userId }, peopleAdmin());
    await link('');
    expect(await holders()).toMatchObject({ 'Fill in your details': wrong, 'Read the handbook': null });
    await link(right);
    expect(await holders()).toMatchObject({ 'Fill in your details': wrong, 'Read the handbook': right, Laptop: ids.admin });
    await HrmsChecklist.updateOne({ 'tasks.title': 'Read the handbook' }, { $set: { 'tasks.$.assigneeId': ids.recruiter } });
    await link(wrong);
    expect((await holders())['Read the handbook']).toBe(ids.recruiter);
  });

  it('are repaired once for checklists started before this', async () => {
    const jo = await account('jo@example.com');
    const t = await template();
    const before = (employeeId: unknown) => HrmsChecklist.create({ taskflowOrganizationId: orgId, employeeId, templateId: t._id, kind: 'onboarding', name: 'old', startDate: new Date(), tasks: [{ title: 'Fill in your details' }, { title: 'Meet Jo' }] });
    await before((await employee({ userId: jo }))._id);
    const later = await employee({ email: 'sam@example.com' });
    await before(later._id);
    expect(await migrateEmployeeChecklistTasksIfNeeded()).toEqual({ tasks: 2 });
    expect(await holders()).toEqual({ 'Fill in your details': jo, 'Meet Jo': null });
    expect(await migrateEmployeeChecklistTasksIfNeeded()).toEqual({ tasks: 0 });

    const sam = await account('sam@example.com');
    await updateEmployee(String(later._id), orgId, { userId: sam }, peopleAdmin());
    const task = (await HrmsChecklist.findOne({ employeeId: later._id }).lean())!.tasks[0];
    expect(task.forEmployee).toBe(true);
    expect(String(task.assigneeId)).toBe(sam);
  });
});

describe("the manager's checklist tasks follow the employee's current manager (AUT-218)", () => {
  const template = () =>
    HrmsChecklistTemplate.create({
      taskflowOrganizationId: orgId,
      name: 'Staff',
      kind: 'onboarding',
      tasks: [{ title: 'Meet Jo', assignTo: 'manager' }, { title: 'Set goals', assignTo: 'manager' }, { title: 'Laptop', assignTo: 'hr' }],
    });
  const holders = async () => Object.fromEntries((await HrmsChecklist.findOne().lean())!.tasks.map((t) => [t.title, t.assigneeId ? String(t.assigneeId) : null]));
  const account = async (email: string) => String((await User.create({ email, name: 'x', password: 'Passw0rd!x', mustChangePassword: false, roleId: staffRoleId }))._id);
  const edit = (id: unknown, input: Record<string, unknown>) => updateEmployee(String(id), orgId, input, peopleAdmin());

  it('go to a manager set after the checklist starts, then move when the manager changes', async () => {
    const [ana, ben] = [await account('ana@example.com'), await account('ben@example.com')];
    const [mgrA, mgrB] = [await employee({ email: 'ana@example.com', userId: ana }), await employee({ email: 'ben@example.com', userId: ben })];
    const emp = await employee();
    await startChecklist(orgId, { employeeId: String(emp._id), templateId: String((await template())._id) }, ids.admin);
    expect(await holders()).toEqual({ 'Meet Jo': null, 'Set goals': null, Laptop: ids.admin });
    expect((await HrmsChecklist.findOne().lean())!.tasks[0].forManager).toBe(true);

    const told = jest.mocked(notifyUser);
    told.mockClear();
    await edit(emp._id, { managerId: String(mgrA._id) });
    expect(await holders()).toEqual({ 'Meet Jo': ana, 'Set goals': ana, Laptop: ids.admin });
    expect(told).toHaveBeenCalledWith(expect.objectContaining({ userId: ana, title: 'You have onboarding tasks for Jo' }));

    // Ana ticks one; the other moves to Ben with the reporting line, and HR's task stays put.
    const cl = (await HrmsChecklist.findOne().lean())!;
    await setTaskDone(orgId, String(cl._id), String(cl.tasks[0]._id), true, { id: ana, canManage: false });
    await edit(emp._id, { managerId: String(mgrB._id) });
    expect(await holders()).toEqual({ 'Meet Jo': ana, 'Set goals': ben, Laptop: ids.admin });

    // A task HR handed to someone else stays with them.
    await HrmsChecklist.updateOne({ 'tasks.title': 'Set goals' }, { $set: { 'tasks.$.assigneeId': ids.recruiter } });
    await edit(emp._id, { managerId: String(mgrA._id) });
    expect((await holders())['Set goals']).toBe(ids.recruiter);
  });

  it('go to the manager once the manager gets an account, and back to nobody when the manager is removed', async () => {
    const mgr = await employee({ email: 'ana@example.com' });
    const emp = await employee({ managerId: mgr._id });
    await startChecklist(orgId, { employeeId: String(emp._id), templateId: String((await template())._id) }, ids.admin);
    expect((await holders())['Meet Jo']).toBeNull();

    const ana = await account('ana@example.com');
    await edit(mgr._id, { userId: ana });
    expect(await holders()).toMatchObject({ 'Meet Jo': ana, 'Set goals': ana });
    const [mine] = await listChecklists(orgId, { mine: '1' }, ana);
    expect(mine.name).toContain('Jo');

    await edit(emp._id, { managerId: '' });
    expect(await holders()).toMatchObject({ 'Meet Jo': null, 'Set goals': null });
  });

  it('move on when the manager’s account is disabled, and come back when it is enabled again (AUT-354)', async () => {
    const ana = await account('ana@example.com');
    const mgr = await employee({ email: 'ana@example.com', userId: ana });
    const emp = await employee({ managerId: mgr._id });
    await startChecklist(orgId, { employeeId: String(emp._id), templateId: String((await template())._id) }, ids.admin);
    expect(await holders()).toMatchObject({ 'Meet Jo': ana, 'Set goals': ana });

    await updateUser(ana, { enabled: false }, peopleAdmin(), true);
    expect(await holders()).toMatchObject({ 'Meet Jo': null, 'Set goals': null, Laptop: ids.admin });

    await updateUser(ana, { enabled: true }, peopleAdmin(), true);
    expect(await holders()).toMatchObject({ 'Meet Jo': ana, 'Set goals': ana, Laptop: ids.admin });
  });

  it('are repaired once for checklists started before this', async () => {
    const ana = await account('ana@example.com');
    const mgr = await employee({ email: 'ana@example.com', userId: ana });
    const emp = await employee({ managerId: mgr._id });
    const t = await template();
    await HrmsChecklist.create({ taskflowOrganizationId: orgId, employeeId: emp._id, templateId: t._id, kind: 'onboarding', name: 'old', startDate: new Date(), tasks: [{ title: 'Meet Jo' }, { title: 'Set goals', done: true }, { title: 'Laptop' }] });
    expect(await migrateManagerChecklistTasksIfNeeded()).toEqual({ tasks: 1 });
    expect(await holders()).toEqual({ 'Meet Jo': ana, 'Set goals': null, Laptop: null });
    expect(await migrateManagerChecklistTasksIfNeeded()).toEqual({ tasks: 0 });
  });
});
