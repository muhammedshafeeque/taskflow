/**
 * AUT-121: deleting an issue moves it and everything attached to it to the project trash; restore puts it all back;
 * purge removes it for good; subtasks are deleted or detached as chosen; billed time blocks the delete; bulk delete
 * follows the same rules.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../../routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { PROJECT_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { Attachment } from '../../attachments/attachment.model';
import { User } from '../../auth/user.model';
import { Comment } from '../../comments/comment.model';
import { DocPage } from '../../docs/models/docPage.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { Role } from '../../roles/role.model';
import { Watcher } from '../../watchers/watcher.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { Issue } from '../issue.model';
import { IssueHistory } from '../issueHistory.model';
import { IssueLink } from '../issueLink.model';
import { IssueTrash, IssueTrashRecord } from './issueTrash.model';
import { purgeExpiredTrash } from './issueTrash.service';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const I = PROJECT_PERMISSIONS.ISSUE.ISSUE;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let viewerToken = '';
let me = '';
let project = '';
const ids: Record<string, string> = {};

async function call(method: string, path: string, body?: unknown, as = token) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${as}` }, body: body ? JSON.stringify(body) : undefined });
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
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

/** APP-1 has a subtask APP-2 (with its own subtask APP-3), a comment, time, a watcher, an attachment, history and a link to APP-4. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const by = new mongoose.Types.ObjectId();
  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id;
  const role = await Role.create({ name: 'Member', permissions: [] });
  const users = await User.create([
    { email: 'pm@co.test', name: 'PM', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id },
    { email: 'viewer@co.test', name: 'Viewer', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id },
  ]);
  me = String(users[0]._id);
  for (const u of users) await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  token = (await createToken(me, String(org), { name: 't' })).token;
  viewerToken = (await createToken(String(users[1]._id), String(org), { name: 't' })).token;
  const p = await Project.create({ name: 'App', key: 'APP', lead: me, taskflowOrganizationId: org, issueTrashDays: 10 });
  project = String(p._id);
  await ProjectMember.create([
    { project: p._id, user: me, permissions: [I.READ, I.CREATE, I.UPDATE, I.DELETE] },
    { project: p._id, user: users[1]._id, permissions: [I.READ] },
  ]);
  const make = (key: string, parent?: string) => Issue.create({ project: p._id, key, title: `Title ${key}`, reporter: me, status: 'Todo', type: 'Task', parent: parent ?? undefined });
  ids.a1 = String((await make('APP-1'))._id);
  ids.a2 = String((await make('APP-2', ids.a1))._id);
  ids.a3 = String((await make('APP-3', ids.a2))._id);
  ids.a4 = String((await make('APP-4'))._id);
  ids.a5 = String((await make('APP-5'))._id);
  await Comment.create({ issue: ids.a1, author: me, body: 'A comment' } as never);
  await WorkLog.create({ issue: ids.a1, author: me, minutesSpent: 60, date: new Date() } as never);
  await Watcher.create({ issue: ids.a1, user: me } as never);
  await Attachment.create({ issue: ids.a1, uploadedBy: me, url: 'https://files/x', originalName: 'x.pdf', fileName: 'x.pdf', mimeType: 'application/pdf', size: 1 } as never);
  await IssueHistory.collection.insertOne({ issue: new mongoose.Types.ObjectId(ids.a1), author: new mongoose.Types.ObjectId(me), action: 'created', createdAt: new Date() });
  await IssueLink.create({ sourceIssue: ids.a1, targetIssue: ids.a4, linkType: 'blocks', createdBy: me });
  await DocPage.collection.insertOne({ title: 'Spec', issueIds: [new mongoose.Types.ObjectId(ids.a1), new mongoose.Types.ObjectId(ids.a4)], mentionedIssueIds: [] });
});

const left = async (issue: string) => ({
  issue: await Issue.countDocuments({ _id: issue }),
  comments: await Comment.countDocuments({ issue }),
  workLogs: await WorkLog.countDocuments({ issue }),
  watchers: await Watcher.countDocuments({ issue }),
  attachments: await Attachment.countDocuments({ issue }),
  history: await IssueHistory.countDocuments({ issue }),
  links: await IssueLink.countDocuments({ $or: [{ sourceIssue: issue }, { targetIssue: issue }] }),
});

describe('issue trash (AUT-121)', () => {
  it('asks what to do with subtasks, then moves the issue and everything on it to the trash and restores it whole', async () => {
    const ask = await call('DELETE', `/issues/${ids.a1}`);
    expect(ask.status).toBe(409);
    expect(ask.body.data).toMatchObject({ code: 'SUBTASKS_CHOICE', subtasks: 1 });
    expect(await Issue.countDocuments()).toBe(5);

    const del = await call('DELETE', `/issues/${ids.a1}?subtasks=delete`);
    expect(del.status).toBe(200);
    expect(del.body.data).toMatchObject({ deleted: 3, detached: 0 });
    expect(await left(ids.a1)).toEqual({ issue: 0, comments: 0, workLogs: 0, watchers: 0, attachments: 0, history: 0, links: 0 });
    expect(await Issue.countDocuments({ _id: { $in: [ids.a2, ids.a3] } })).toBe(0);
    expect(await Issue.countDocuments({ _id: ids.a4 })).toBe(1); // the other end of the link stays

    // Only people who may delete issues see the trash.
    expect((await call('GET', `/projects/${project}/trash`, undefined, viewerToken)).status).toBe(403);
    const list = await call('GET', `/projects/${project}/trash`);
    expect(list.body.data).toEqual([expect.objectContaining({ key: 'APP-1', issues: 3, deletedBy: 'PM', counts: expect.objectContaining({ comments: 1, workLogs: 1, links: 1, issues: 3 }) })]);
    const days = (new Date(list.body.data[0].purgeAt).getTime() - new Date(list.body.data[0].deletedAt).getTime()) / 86_400_000;
    expect(days).toBe(10);

    const back = await call('POST', `/projects/${project}/trash/${list.body.data[0].id}/restore`);
    expect(back.status).toBe(200);
    expect(await left(ids.a1)).toEqual({ issue: 1, comments: 1, workLogs: 1, watchers: 1, attachments: 1, history: 1, links: 1 });
    expect(String((await Issue.findById(ids.a3).lean())?.parent)).toBe(ids.a2);
    expect(await IssueTrash.countDocuments()).toBe(0);
    expect(await IssueTrashRecord.countDocuments()).toBe(0);
    // Restored issues are the same records: same id, key and dates.
    expect((await Issue.findById(ids.a1).lean())?.key).toBe('APP-1');
  });

  it('detaches subtasks when asked, and puts them back under their parent on restore', async () => {
    const del = await call('DELETE', `/issues/${ids.a1}?subtasks=detach`);
    expect(del.body.data).toMatchObject({ deleted: 1, detached: 1 });
    expect((await Issue.findById(ids.a2).lean())?.parent ?? null).toBeNull();
    expect(String((await Issue.findById(ids.a3).lean())?.parent)).toBe(ids.a2); // grandchild stays under APP-2
    const [t] = (await call('GET', `/projects/${project}/trash`)).body.data;
    await call('POST', `/projects/${project}/trash/${t.id}/restore`);
    expect(String((await Issue.findById(ids.a2).lean())?.parent)).toBe(ids.a1);
  });

  it('refuses to delete time that is approved or billed', async () => {
    await WorkLog.updateOne({ issue: ids.a1 }, { $set: { approvalStatus: 'approved' } });
    const r = await call('DELETE', `/issues/${ids.a1}?subtasks=delete`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/APP-1 has 1 time entry that is submitted, approved or billed/);
    expect(await Issue.countDocuments()).toBe(5);
    expect(await IssueTrash.countDocuments()).toBe(0);
  });

  it('bulk delete follows the same rules, and purge removes everything for good', async () => {
    expect((await call('DELETE', '/issues/bulk', { issueIds: ['APP-1', 'APP-5'] })).status).toBe(409); // APP-2 not picked: choose
    const r = await call('DELETE', '/issues/bulk', { issueIds: ['APP-1', 'APP-2', 'APP-5'] }); // subtree picked whole except APP-3
    expect(r.status).toBe(409);
    const ok = await call('DELETE', '/issues/bulk', { issueIds: ['APP-1', 'APP-2', 'APP-5'], subtasks: 'detach' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ deleted: 3, detached: 1 }); // APP-2 picked, so it goes with APP-1; APP-3 detached
    expect(await IssueTrash.countDocuments()).toBe(2); // one entry for APP-1's tree, one for APP-5
    expect((await Issue.findById(ids.a3).lean())?.parent ?? null).toBeNull();

    // Purge by hand.
    const list = (await call('GET', `/projects/${project}/trash`)).body.data as Array<{ id: string; key: string }>;
    const five = list.find((t) => t.key === 'APP-5')!;
    expect((await call('DELETE', `/projects/${project}/trash/${five.id}`)).status).toBe(200);
    // Purge when the trash days have passed; lists on other records drop the issue.
    expect(await purgeExpiredTrash(new Date(Date.now() + 11 * 86_400_000))).toBe(1);
    expect(await IssueTrash.countDocuments()).toBe(0);
    expect(await IssueTrashRecord.countDocuments()).toBe(0);
    expect(await Comment.countDocuments({ issue: ids.a1 })).toBe(0);
    // The attachment is kept, marked deleted, until the clean-up removes its file (AUT-289).
    const file = await Attachment.findOne({ issue: ids.a1 }).lean();
    expect(file?.deletedAt).toBeInstanceOf(Date);
    const page = await DocPage.collection.findOne({ title: 'Spec' });
    expect((page?.issueIds as unknown[]).map(String)).toEqual([ids.a4]);
  });

  it('a link whose other end is also in the trash waits for it and comes back with it', async () => {
    await call('DELETE', `/issues/${ids.a1}?subtasks=detach`);
    await call('DELETE', `/issues/${ids.a4}`);
    const list = (await call('GET', `/projects/${project}/trash`)).body.data as Array<{ id: string; key: string }>;
    await call('POST', `/projects/${project}/trash/${list.find((t) => t.key === 'APP-1')!.id}/restore`);
    expect(await IssueLink.countDocuments()).toBe(0);
    await call('POST', `/projects/${project}/trash/${list.find((t) => t.key === 'APP-4')!.id}/restore`);
    // APP-4's copy of the link comes back now that both ends exist.
    expect(await IssueLink.countDocuments({ sourceIssue: ids.a1, targetIssue: ids.a4 })).toBe(1);
  });
});
