/** AUT-98: the explanation names every source of a permission and always agrees with what is enforced. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { getProjectPermissionsForUser } from '../../middleware/requireProjectPermission';
import { ALL_PROJECT_PERMISSIONS, ALL_TASK_FLOW_PERMISSIONS, PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from '../projects/project.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { ProjectMember } from '../projects/projectMember.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { AccessRule } from '../roles/accessRule.model';
import { Role } from '../roles/role.model';
import { forgetAccessRules, permissionsFor } from './accessProfile';
import { User } from './user.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const CRUD = ['project.project.create', 'project.project.read', 'project.project.update', 'project.project.delete'];
const LEADS = 'taskflow.crm.lead.list';
const DEALS = 'taskflow.crm.deal.list';
const PROFILE = 'taskflow.self.profile.read';
const EDIT = PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE;
const VIEW = PROJECT_PERMISSIONS.ISSUE.ISSUE.READ;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
let northwind: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const explain = async (who: string, permission: string, projectId?: string, viewer = 'adam') =>
  call(viewer, 'GET', `/core/access/explain?userId=${id[who]}&permission=${permission}${projectId ? `&projectId=${projectId}` : ''}`);
const why = async (who: string, permission: string, projectId?: string) => {
  const r = await explain(who, permission, projectId);
  expect(r.status).toBe(200);
  return r.body.data as { allowed: boolean; needsProject: boolean; sources: Array<{ kind: string; label: string; because: Array<{ code: string }> }>; notes: string[] };
};
const labels = (r: { sources: Array<{ label: string }> }) => r.sources.map((s) => s.label);

async function person(name: string, roleId?: unknown, extra: Record<string, unknown> = {}, workspace = org) {
  const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId, ...extra });
  id[name] = String(u._id);
  await OrganizationMember.create({ organization: workspace, user: u._id, role: 'org_member', status: 'active' });
  token[name] = (await createToken(id[name], workspace, { name: 't' })).token;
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
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  forgetAccessRules();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  const employee = await Role.create({ name: 'Employee', permissions: [PROFILE] });
  const junior = await Role.create({ name: 'Dev - Junior', permissions: ['issue.issue.create'], inherits: [employee._id] });
  const pm = await Role.create({ name: 'PM', permissions: CRUD });
  const watcher = await Role.create({ name: 'Watcher', permissions: ['taskflow.project.list_all'] });
  const sales = await Role.create({ name: 'Sales', permissions: [LEADS, DEALS] });
  await person('adam', undefined, { role: 'admin' });
  await person('jo', junior._id);
  await person('pete', pm._id);
  await person('dina', watcher._id);
  await person('sara', employee._id);
  await person('reader', (await Role.create({ name: 'Auditor', permissions: ['auth.user.read', 'auth.role.read'] }))._id);

  const team = await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Sales', memberIds: [id.sara], leadId: id.sara });
  await HrmsEmployee.create({ taskflowOrganizationId: org, userId: id.sara, employeeCode: 'S', name: 'Sara', level: 'Lead', joinedDate: new Date() });
  await AccessRule.create({ taskflowOrganizationId: org, name: 'Sales team, Lead level', teamId: team._id, level: 'Lead', roleIds: [sales._id] });

  northwind = String((await Project.create({ name: 'Northwind', key: 'NW', lead: id.adam, taskflowOrganizationId: org }))._id);
  const juniorDev = await ProjectDesignation.create({ projectId: northwind, name: 'Junior Dev', code: 'junior_dev', permissions: [EDIT] });
  await ProjectMember.create({ project: northwind, user: id.jo, designationId: juniorDev._id, permissions: [EDIT] });
});

it('names the role, the inherited role and the access rule', async () => {
  expect(labels(await why('jo', PROFILE))).toEqual(['Role "Dev - Junior", which builds on "Employee"']);
  expect(labels(await why('sara', PROFILE))).toEqual(['Role "Employee"']);
  const rule = await why('sara', DEALS);
  expect(rule).toMatchObject({ allowed: true, sources: [{ kind: 'access_rule', label: 'Access rule "Sales team, Lead level": role "Sales"' }] });
  expect(rule.notes).toEqual([expect.stringContaining('only their own')]);
  expect((await why('adam', DEALS)).sources).toEqual([expect.objectContaining({ kind: 'administrator' })]);
  expect(await why('jo', DEALS)).toMatchObject({ allowed: false, sources: [], notes: [expect.stringContaining('None of their roles')] });
});

it('names who granted or took away an exception', async () => {
  expect((await call('adam', 'PATCH', `/auth/users/${id.sara}/permissions`, { granted: ['taskflow.crm.quote.list'], revoked: [LEADS], reason: 'Cover' })).status).toBe(200);
  await flushAuditLogs();
  expect(labels(await why('sara', 'taskflow.crm.quote.list'))[0]).toMatch(/^Exception granted by adam on \d{4}-\d\d-\d\d\. Reason: Cover$/);
  const taken = await why('sara', LEADS);
  expect(taken.allowed).toBe(false);
  expect(taken.notes[0]).toMatch(/Taken away .* by adam .*would have it from: Access rule "Sales team, Lead level"/);
});

it('shows why Pete can open Northwind and why Jo can edit an issue there', async () => {
  const pete = await why('pete', 'project.project.read', northwind);
  expect(pete.allowed).toBe(true);
  expect(labels(pete)).toEqual([expect.stringMatching(/Full access to every project: .*\(Role "PM"\)/)]);
  expect((await call('pete', 'GET', `/projects/${northwind}`)).status).toBe(200);

  const jo = await why('jo', EDIT, northwind);
  expect(jo).toMatchObject({ allowed: true, sources: [{ kind: 'designation', because: [] }] });
  expect(labels(jo)[0]).toMatch(/^Project designation "Junior Dev", member since /);
  // Reading comes with editing.
  expect((await why('jo', VIEW, 'NW')).sources[0].because.map((b) => b.code)).toContain(EDIT);
  expect(await why('jo', EDIT)).toMatchObject({ allowed: false, needsProject: true });

  expect(labels(await why('dina', VIEW, northwind))).toEqual(['Sees all projects without being a member (Role "Watcher")']);
  expect(await why('dina', EDIT, northwind)).toMatchObject({ allowed: false, notes: ['They are not a member of this project.'] });
  expect(await why('sara', 'project.project.read', northwind)).toMatchObject({ allowed: false });
  expect((await call('sara', 'GET', `/projects/${northwind}`)).status).toBe(403);
});

it('agrees with the enforced permissions for every person and permission, and always has a source', async () => {
  await User.updateOne({ _id: id.pete }, { permissionOverrides: { granted: ['project.*', LEADS], revoked: ['project.project.delete'] } });
  await User.updateOne({ _id: id.jo }, { permissionOverrides: { granted: ['issues:edit'], revoked: ['issue.issue.create'] } });
  for (const who of ['adam', 'jo', 'pete', 'dina', 'sara', 'reader']) {
    const enforced = await permissionsFor((await User.findById(id[who]).lean()) as never, org);
    const inProject = await getProjectPermissionsForUser(northwind, id[who], enforced, org);
    for (const [held, query] of [[enforced, ''], [inProject, `&projectId=${northwind}`]] as const) {
      const { body } = await call('adam', 'GET', `/core/access/profile?userId=${id[who]}${query}`);
      expect(body.data.permissions.map((p: any) => p.code).sort()).toEqual([...held].sort());
      for (const p of body.data.permissions) expect([who, p.code, p.sources.length > 0]).toEqual([who, p.code, true]);
    }
    for (const code of [LEADS, DEALS, PROFILE, 'auth.user.list', 'project.project.create', 'project.project.delete']) {
      expect([who, code, (await why(who, code)).allowed]).toEqual([who, code, userHasPermission(enforced, code)]);
    }
    for (const code of [VIEW, EDIT, PROJECT_PERMISSIONS.ISSUE.COMMENT.READ, PROJECT_PERMISSIONS.SPRINT.SPRINT.CREATE]) {
      const r = await why(who, code, northwind);
      expect([who, code, r.allowed, r.sources.length > 0]).toEqual([who, code, userHasPermission(inProject, code), r.allowed]);
    }
  }
  expect(ALL_PROJECT_PERMISSIONS.length + ALL_TASK_FLOW_PERMISSIONS.length).toBeGreaterThan(300);
});

it('says when a disabled account cannot use what it holds', async () => {
  await User.updateOne({ _id: id.sara }, { enabled: false });
  expect(await why('sara', DEALS)).toMatchObject({ allowed: false, notes: [expect.stringContaining('disabled'), expect.anything()] });
});

it('is limited to people who may see users and roles, their workspace, and projects they can open', async () => {
  expect((await explain('sara', DEALS, undefined, 'sara')).status).toBe(403);
  expect((await explain('sara', DEALS, undefined, 'reader')).status).toBe(200);
  expect((await explain('jo', EDIT, northwind, 'reader')).status).toBe(404);
  expect((await explain('jo', 'made.up.code')).status).toBe(400);

  const other = String((await Organization.create({ name: 'Other', slug: 'other', createdBy: new mongoose.Types.ObjectId() }))._id);
  await person('olaf', undefined, {}, other);
  const theirs = String((await Project.create({ name: 'Secret', key: 'SE', lead: id.olaf, taskflowOrganizationId: other }))._id);
  expect((await explain('olaf', DEALS)).status).toBe(404);
  expect((await call('adam', 'GET', `/core/access/profile?userId=${id.olaf}`)).status).toBe(404);
  expect((await explain('jo', EDIT, theirs)).status).toBe(404);
});
