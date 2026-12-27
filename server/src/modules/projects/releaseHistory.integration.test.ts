import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { releaseVersionToEnvironment } from './projects.service';
import { metricsFor } from './statusReports.service';
import { Project } from './project.model';
import { ProjectMember } from './projectMember.model';
import { Issue } from '../issues/issue.model';
import { IssueHistory } from '../issues/issueHistory.model';
import { User } from '../auth/user.model';
import { flushAuditLogs } from '../auditLogs/logAudit';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./releaseNotification.service', () => ({ dispatchReleaseNotifications: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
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
});

describe('releasing a version (AUT-230)', () => {
  it('writes the status and assignee each issue gets to its history, by the person who released it', async () => {
    const [releaser, dev, qa] = await User.create([
      { email: 'rel@example.com', name: 'rel', password: 'Passw0rd!x', mustChangePassword: false },
      { email: 'dev@example.com', name: 'dev', password: 'Passw0rd!x', mustChangePassword: false },
      { email: 'qa@example.com', name: 'qa', password: 'Passw0rd!x', mustChangePassword: false },
    ]);
    const org = new mongoose.Types.ObjectId();
    const project = await Project.create({
      name: 'App',
      key: 'APP',
      lead: releaser._id,
      taskflowOrganizationId: org,
      statuses: [
        { id: 'doing', name: 'In Progress', order: 0 },
        { id: 'done', name: 'Done', order: 1, isClosed: true },
      ],
      versions: [{ id: 'v1', name: '1.0', status: 'unreleased', order: 0 }],
      environments: [{ id: 'prod', name: 'Production', order: 0 }],
      releaseRules: [{ environmentId: 'prod', statusName: 'Done', assigneeId: String(qa._id) }],
    });
    await ProjectMember.create({ project: project._id, user: qa._id });
    const [open, done] = await Issue.create([
      { key: 'APP-1', title: 'Open one', type: 'Task', status: 'In Progress', reporter: releaser._id, assignee: dev._id, project: project._id, fixVersion: ['v1'] },
      { key: 'APP-2', title: 'Already done', type: 'Task', status: 'Done', reporter: releaser._id, assignee: qa._id, project: project._id, fixVersion: ['v1'] },
    ]);

    const result = await releaseVersionToEnvironment(String(project._id), 'v1', 'prod', undefined, String(org), String(releaser._id));
    expect(result.updatedCount).toBe(2);
    expect((await Issue.findById(open._id).lean())?.status).toBe('Done');

    const rows = await IssueHistory.find({ action: 'field_change' }).sort({ field: 1 }).lean();
    // The issue that was already Done with the release assignee changes in nothing, so nothing is written for it.
    expect(rows.every((r) => String(r.issue) === String(open._id))).toBe(true);
    expect(rows.map((r) => ({ field: r.field, from: r.fromValue, to: r.toValue, author: String(r.author) }))).toEqual([
      { field: 'assignee', from: String(dev._id), to: String(qa._id), author: String(releaser._id) },
      { field: 'status', from: 'In Progress', to: 'Done', author: String(releaser._id) },
    ]);
    expect(rows.every((r) => r.activityAt instanceof Date)).toBe(true);
    expect((await Issue.findById(done._id).lean())?.status).toBe('Done');

    // The board column follows the status, and the issue the release closed counts as completed in a status report (AUT-232).
    expect((await Issue.findById(open._id).lean())?.boardColumn).toBe('Done');
    const today = { from: new Date(Date.now() - 60 * 60 * 1000), to: new Date(Date.now() + 60 * 60 * 1000) };
    expect((await metricsFor(String(project._id), today.from, today.to)).completed).toBe(1);
  });
});
