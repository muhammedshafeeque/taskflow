/** AUT-94: a project can let some people change only the issues assigned to them. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { Issue } from '../issues/issue.model';
import { WorkLog } from '../workLogs/workLog.model';
import * as issues from '../issues/issues.service';
import * as workLogs from '../workLogs/workLogs.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), appUrl: () => '' }));
jest.setTimeout(120_000);

const PERMS: string[] = [PROJECT_PERMISSIONS.ISSUE.ISSUE.READ, PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE, PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG.CREATE];
const MESSAGE = 'You can only change issues assigned to you';
let mongo: MongoMemoryServer;
let project: mongoose.Types.ObjectId;
const jo = new mongoose.Types.ObjectId();
const dev = new mongoose.Types.ObjectId();
const org = new mongoose.Types.ObjectId();

const rule = (trigger: 'issue.updated' | 'worklog.creating', who: { field: string; op: 'in'; value: string[] }) => ({
  id: trigger, name: 'Own issues', enabled: true, order: 0, mode: 'enforce' as const, trigger,
  conditions: [{ field: 'actor.isAssignee', op: 'eq' as const, value: false }, who],
  actions: [{ type: 'deny' as const, message: MESSAGE }],
});
const setRules = (who: { field: string; op: 'in'; value: string[] }) =>
  Project.updateOne({ _id: project }, { $set: { projectRules: [rule('issue.updated', who), rule('worklog.creating', who)] } });
const issue = async (key: string, assignee?: mongoose.Types.ObjectId) =>
  String((await Issue.create({ title: key, key, project, reporter: dev, status: 'Todo', assignee }))._id);
const edit = (id: string, body: object, who = jo) => issues.update(id, body as never, String(who));
const log = (id: string, who = jo) => workLogs.create(id, String(who), 30, new Date(), undefined, { memberPermissions: PERMS });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  project = (await Project.create({ name: 'App', key: 'APP', lead: new mongoose.Types.ObjectId(), taskflowOrganizationId: org }))._id as mongoose.Types.ObjectId;
  const [junior, senior] = await ProjectDesignation.create([
    { projectId: project, name: 'Junior', code: 'junior_dev', permissions: PERMS },
    { projectId: project, name: 'Senior', code: 'senior_dev', permissions: PERMS },
  ]);
  await ProjectMember.create([
    { project, user: jo, designationId: junior._id, permissions: PERMS },
    { project, user: dev, designationId: senior._id, permissions: PERMS },
  ]);
  await setRules({ field: 'actor.designation', op: 'in', value: ['intern', 'junior_dev'] });
});

it('a junior changes their own issues but not someone else\'s, by any route', async () => {
  const own = await issue('APP-1', jo);
  const other = await issue('APP-2', dev);

  await edit(own, { status: 'In Progress' });
  expect((await Issue.findById(own).lean())!.status).toBe('In Progress');
  await log(own);

  await expect(edit(other, { title: 'Mine now' })).rejects.toMatchObject({ statusCode: 403, message: MESSAGE });
  await expect(edit(other, { status: 'In Progress' })).rejects.toMatchObject({ statusCode: 403 });
  // Taking it over, or clearing a field, is a change to someone else's issue as well.
  await expect(edit(other, { assignee: String(jo) })).rejects.toMatchObject({ statusCode: 403 });
  await expect(edit(other, { assignee: null })).rejects.toMatchObject({ statusCode: 403 });
  await expect(log(other)).rejects.toMatchObject({ statusCode: 403, message: MESSAGE });
  expect(await Issue.findById(other).lean()).toMatchObject({ title: 'APP-2', status: 'Todo', assignee: dev });
  expect(await WorkLog.countDocuments()).toBe(1);
});

it('a bulk edit with one of someone else\'s issues changes nothing and names it', async () => {
  const own = await issue('APP-1', jo);
  const other = await issue('APP-2', dev);
  await expect(issues.bulkUpdate([own, other], { priority: 'High' }, String(jo), { permissions: [], organizationId: String(org) })).rejects.toMatchObject({
    statusCode: 403,
    message: expect.stringContaining(`APP-2: ${MESSAGE}`),
  });
  expect((await Issue.findById(own).lean())!.priority).not.toBe('High');
  expect((await issues.bulkUpdate([own], { priority: 'High' }, String(jo), { permissions: [], organizationId: String(org) })).updated).toBe(1);
});

it('people with other designations are not affected', async () => {
  const other = await issue('APP-1', jo);
  await edit(other, { title: 'Reviewed' }, dev);
  await log(other, dev);
  expect((await Issue.findById(other).lean())!.title).toBe('Reviewed');
});

it('can use the HR level instead', async () => {
  await setRules({ field: 'actor.level', op: 'in', value: ['Junior'] });
  const id = await issue('APP-1');
  await edit(id, { title: 'No level yet' });
  await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'J', name: 'Jo', joinedDate: new Date('2024-01-01'), userId: jo, level: 'Junior' });
  await expect(edit(id, { title: 'Again' })).rejects.toMatchObject({ statusCode: 403, message: MESSAGE });
});
