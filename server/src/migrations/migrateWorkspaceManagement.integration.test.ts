/** AUT-351: the migration fills workspace roles, owners, audit workspaces and names, and changes nobody's access. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../modules/auth/user.model';
import { Role } from '../modules/roles/role.model';
import { Organization } from '../modules/organizations/organization.model';
import { OrganizationMember } from '../modules/organizations/organizationMember.model';
import { AuditLog } from '../modules/auditLogs/auditLog.model';
import { Project } from '../modules/projects/project.model';
import { CoreCompanySettings } from '../modules/core/models/coreCompanySettings.model';
import { migrateWorkspaceManagement } from './migrateWorkspaceManagement';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const id: Record<string, mongoose.Types.ObjectId> = {};

beforeAll(async () => {
  delete process.env.WORKSPACE_ROLES;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  delete process.env.WORKSPACE_ROLES;
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeAll(async () => {
  id.template = (await Role.create({ name: 'Template', permissions: ['issue.issue.read'], isSystem: true }))._id;
  id.dev = (await Role.create({ name: 'Developer', permissions: ['issue.issue.read', 'issue.issue.create'] }))._id;
  id.hr = (await Role.create({ name: 'HR', permissions: ['issue.issue.read'] }))._id;
  const mk = async (name: string, roleId: mongoose.Types.ObjectId, extra: Record<string, unknown> = {}) =>
    (await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId, ...extra }))._id;
  id.amy = await mk('amy', id.dev, { permissionOverrides: { granted: ['issue.issue.delete'], revoked: [] } });
  id.ben = await mk('ben', id.dev);
  id.cat = await mk('cat', id.hr);
  id.gone = await mk('gone', id.template);
  // Alpha: creator Gone is no longer an admin, so the oldest admin (Amy) becomes owner. Beta: creator Ben stays.
  id.a = (await Organization.create({ name: 'Alpha', slug: 'alpha', createdBy: id.gone }))._id;
  id.b = (await Organization.create({ name: 'Beta', slug: 'beta', createdBy: id.ben }))._id;
  await OrganizationMember.create({ organization: id.a, user: id.gone, role: 'org_member' });
  await OrganizationMember.create({ organization: id.a, user: id.amy, role: 'org_admin' });
  await OrganizationMember.create({ organization: id.a, user: id.cat, role: 'org_admin' });
  await OrganizationMember.create({ organization: id.b, user: id.ben, role: 'org_admin' });
  await OrganizationMember.create({ organization: id.b, user: id.amy, role: 'org_member' });
  await CoreCompanySettings.create({ taskflowOrganizationId: id.a, companyName: 'Alpha Pvt Ltd', logoUrl: '/uploads/a.png' });
  id.p = (await Project.create({ name: 'P', key: 'PP', lead: id.amy, createdBy: id.amy, taskflowOrganizationId: id.a }))._id;
  await AuditLog.collection.insertMany([
    { userId: id.amy, action: 'issue.update', resourceType: 'issue', projectId: id.p, createdAt: new Date() },
    { userId: id.ben, action: 'x', resourceType: 'x', meta: { workspaceId: String(id.b) }, createdAt: new Date() },
    { userId: id.ben, action: 'login', resourceType: 'auth', createdAt: new Date() },
  ]);
});

it('dry run counts and changes nothing', async () => {
  const r = await migrateWorkspaceManagement({ dryRun: true });
  expect(r).toMatchObject({ membershipRoles: 5, membershipGrants: 2, owners: 1, rolesMoved: 1, rolesCopied: 1, auditEntries: 2, workspaceNames: 1, differences: [] });
  expect(await OrganizationMember.countDocuments({ roleId: { $ne: null } })).toBe(0);
  expect((await Organization.findById(id.a).lean())?.name).toBe('Alpha');
});

it('applies, keeps everyone’s permissions, and a second run changes nothing', async () => {
  const r = await migrateWorkspaceManagement();
  expect(r.differences).toEqual([]);
  expect(r).toMatchObject({ membershipRoles: 5, owners: 1, rolesMoved: 1, rolesCopied: 1, membershipsRepointed: 2, auditEntries: 2, workspaceNames: 1 });

  const alpha = await Organization.findById(id.a).lean();
  expect([String(alpha?.createdBy), alpha?.name, alpha?.logoUrl]).toEqual([String(id.amy), 'Alpha Pvt Ltd', '/uploads/a.png']);
  expect(String((await Organization.findById(id.b).lean())?.createdBy)).toBe(String(id.ben));

  // Developer is used in both workspaces: one keeps it, the other gets a copy. HR moves into Alpha. The template stays shared.
  const devs = await Role.find({ name: 'Developer' }).lean();
  expect(devs.map((d) => String(d.taskflowOrganizationId)).sort()).toEqual([String(id.a), String(id.b)].sort());
  expect(String((await Role.findById(id.hr).lean())?.taskflowOrganizationId)).toBe(String(id.a));
  expect((await Role.findById(id.template).lean())?.taskflowOrganizationId ?? null).toBeNull();
  const amyInB = await OrganizationMember.findOne({ organization: id.b, user: id.amy }).lean();
  const devInB = devs.find((d) => String(d.taskflowOrganizationId) === String(id.b));
  expect(String(amyInB?.roleId)).toBe(String(devInB?._id));
  expect(amyInB?.permissionOverrides).toMatchObject({ granted: ['issue.issue.delete'], revoked: [] });

  const audit = await AuditLog.find().sort({ action: 1 }).lean();
  expect(audit.map((e) => [e.action, e.taskflowOrganizationId === undefined ? 'none' : String(e.taskflowOrganizationId)])).toEqual([
    ['issue.update', String(id.a)],
    ['login', 'none'],
    ['x', String(id.b)],
  ]);

  const again = await migrateWorkspaceManagement();
  expect(again).toMatchObject({ membershipRoles: 0, membershipGrants: 0, owners: 0, rolesMoved: 0, rolesCopied: 0, auditEntries: 0, workspaceNames: 0, differences: [] });
});
