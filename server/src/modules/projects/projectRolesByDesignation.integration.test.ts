import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Project } from './project.model';
import { ProjectMember } from './projectMember.model';
import { ProjectDesignation } from './projectDesignation.model';
import { ProjectInvitation } from './projectInvitation.model';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { createDefaultDesignations } from './projectDesignation.service';
import { acceptInvitation, downgradeToProjectMemberIfHasLeadRole, ensureUserHasFullProjectAccess, inviteToProject } from './projectInvitations.service';
import { migrateProjectRolesToDesignationsIfNeeded } from '../../migrations/migrateProjectRolesToDesignations';
import { DEFAULT_PROJECT_MEMBER_PERMISSION_CODES, FULL_PROJECT_ROLE_PERMISSION_CODES } from '../../constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockReturnValue('')) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let projectId = '';
let owner = '';
let ana = '';

const user = async (name: string) => String((await User.create({ name, email: `${name.toLowerCase()}@x.test`, password: 'Secret123!' }))._id);
const designation = (code: string) => ProjectDesignation.findOne({ projectId, code }).lean();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  owner = await user('Owner');
  ana = await user('Ana');
  const p = await Project.create({ name: 'Portal', key: 'POR', lead: owner, taskflowOrganizationId: new mongoose.Types.ObjectId() });
  projectId = String(p._id);
  await createDefaultDesignations(projectId);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('project membership never uses global roles found by name (AUT-53)', () => {
  it('leaves admin roles called "Project Lead" / "Project Member" alone and creates no roles', async () => {
    const lead = await Role.create({ name: 'Project Lead', permissions: ['taskflow.crm.lead.read'] });
    const member = await Role.create({ name: 'Project Member', permissions: ['taskflow.crm.lead.read'] });
    await ensureUserHasFullProjectAccess(projectId, owner);
    const inv = (await inviteToProject(projectId, 'ana@x.test', owner)) as { _id: unknown };
    await acceptInvitation(String(inv._id), ana);
    await downgradeToProjectMemberIfHasLeadRole(projectId, owner);
    expect((await Role.findById(lead._id).lean())?.permissions).toEqual(['taskflow.crm.lead.read']);
    expect((await Role.findById(member._id).lean())?.permissions).toEqual(['taskflow.crm.lead.read']);
    expect(await Role.countDocuments()).toBe(2);
  });

  it('invites and accepts through the project member designation, with no role', async () => {
    const inv = (await inviteToProject(projectId, 'ana@x.test', owner)) as { _id: unknown };
    const stored = await ProjectInvitation.findById(inv._id).lean();
    expect(stored?.role ?? null).toBeNull();
    expect(String(stored?.designationId)).toBe(String((await designation('project_member'))?._id));
    await acceptInvitation(String(inv._id), ana);
    const m = await ProjectMember.findOne({ project: projectId, user: ana }).lean();
    expect(String(m?.designationId)).toBe(String((await designation('project_member'))?._id));
    expect(m?.permissions).toEqual((await designation('project_member'))?.permissions);
  });

  it('moves the previous lead to the member designation, and recreates missing system designations', async () => {
    await ensureUserHasFullProjectAccess(projectId, owner);
    expect(String((await ProjectMember.findOne({ project: projectId, user: owner }).lean())?.designationId)).toBe(String((await designation('project_lead'))?._id));
    await downgradeToProjectMemberIfHasLeadRole(projectId, owner);
    expect(String((await ProjectMember.findOne({ project: projectId, user: owner }).lean())?.designationId)).toBe(String((await designation('project_member'))?._id));

    await ProjectDesignation.deleteMany({ projectId });
    await ensureUserHasFullProjectAccess(projectId, ana);
    expect(await designation('project_lead')).toBeTruthy();
    expect(await designation('project_member')).toBeTruthy();
  });
});

describe('migration of the old auto roles', () => {
  it('moves members and pending invitations to designations, ignores look-alike admin roles, runs once', async () => {
    const autoMember = await Role.create({ name: 'Project Member', permissions: [...DEFAULT_PROJECT_MEMBER_PERMISSION_CODES] });
    const autoLead = await Role.create({ name: 'Project Lead', permissions: [...FULL_PROJECT_ROLE_PERMISSION_CODES] });
    const custom = await Role.create({ name: 'Project Member', permissions: ['taskflow.crm.lead.read'] });
    const bob = await user('Bob');
    const cara = await user('Cara');
    await ProjectMember.create([
      { project: projectId, user: owner, role: autoLead._id, permissions: ['project.project.read'] },
      { project: projectId, user: ana, role: autoMember._id, permissions: [] },
      { project: projectId, user: cara, role: custom._id, permissions: ['issue.issue.read'] },
    ]);
    await ProjectInvitation.create({ project: projectId, user: bob, invitedBy: owner, role: autoMember._id, status: 'pending' });

    expect(await migrateProjectRolesToDesignationsIfNeeded()).toEqual({ members: 2, invitations: 1 });
    const lead = await designation('project_lead');
    const member = await designation('project_member');
    const o = await ProjectMember.findOne({ user: owner }).lean();
    expect([String(o?.designationId), o?.role ?? null, o?.permissions]).toEqual([String(lead?._id), null, ['project.project.read']]);
    const a = await ProjectMember.findOne({ user: ana }).lean();
    expect([String(a?.designationId), a?.permissions]).toEqual([String(member?._id), member?.permissions]);
    const c = await ProjectMember.findOne({ user: cara }).lean();
    expect([c?.designationId ?? null, String(c?.role)]).toEqual([null, String(custom._id)]);
    const inv = await ProjectInvitation.findOne({ user: bob }).lean();
    expect([String(inv?.designationId), inv?.role ?? null]).toEqual([String(member?._id), null]);
    expect(await Role.countDocuments()).toBe(3);

    // Accepting the migrated invitation lands in the member designation.
    await acceptInvitation(String(inv!._id), bob);
    expect(String((await ProjectMember.findOne({ user: bob }).lean())?.designationId)).toBe(String(member?._id));

    expect(await migrateProjectRolesToDesignationsIfNeeded()).toEqual({ members: 0, invitations: 0 });
  });
});
