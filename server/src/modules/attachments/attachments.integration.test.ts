/**
 * AUT-289: deleting an attachment marks it deleted and hides it; the uploader can restore it for 30 days; after
 * that the clean-up removes the file, then the record, unless another record still uses the file; a one-off job
 * finds files no record mentions.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { setStorageForTests, type StorageDriver } from '../../services/storage';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Comment } from '../comments/comment.model';
import { Issue } from '../issues/issue.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Role } from '../roles/role.model';
import { Attachment } from './attachment.model';
import { cleanupDeletedAttachments, findOrphanFiles, removeOrphanFiles } from './attachmentCleanup';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const DAY = 86_400_000;
const I = PROJECT_PERMISSIONS.ISSUE.ISSUE;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let otherToken = '';
let me = '';
let issue = '';

/** Storage in memory, with a modified time per file. */
function memoryStorage() {
  const files = new Map<string, { body: Buffer; at: Date }>();
  const driver: StorageDriver = {
    name: 'local',
    async put(key, body) {
      files.set(key, { body, at: new Date() });
    },
    async get(key) {
      const f = files.get(key);
      return f ? { stream: Readable.from(f.body), size: f.body.length } : null;
    },
    async head(key) {
      const f = files.get(key);
      return f ? { size: f.body.length } : null;
    },
    async remove(key) {
      files.delete(key);
    },
    async *list() {
      for (const [key, f] of files) yield { key, size: f.body.length, lastModified: f.at };
    },
  };
  return { driver, files, putOld: (key: string) => files.set(key, { body: Buffer.from('x'), at: new Date(Date.now() - 60 * DAY) }) };
}
let storage = memoryStorage();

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
  setStorageForTests(null);
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  storage = memoryStorage();
  setStorageForTests(storage.driver);
  const by = new mongoose.Types.ObjectId();
  const org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: by }))._id;
  const role = await Role.create({ name: 'Member', permissions: [] });
  const users = await User.create([
    { email: 'pm@co.test', name: 'PM', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id },
    { email: 'other@co.test', name: 'Other', password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id },
  ]);
  me = String(users[0]._id);
  for (const u of users) await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  token = (await createToken(me, String(org), { name: 't' })).token;
  otherToken = (await createToken(String(users[1]._id), String(org), { name: 't' })).token;
  const p = await Project.create({ name: 'App', key: 'APP', lead: me, taskflowOrganizationId: org });
  await ProjectMember.create([
    { project: p._id, user: me, permissions: [I.READ, I.CREATE, I.UPDATE] },
    { project: p._id, user: users[1]._id, permissions: [I.READ, I.CREATE, I.UPDATE] },
  ]);
  issue = String((await Issue.create({ project: p._id, key: 'APP-1', title: 'One', reporter: me, status: 'Todo', type: 'Task' }))._id);
});

async function attach(key: string) {
  await storage.driver.put(key, Buffer.from('file'), 'application/pdf');
  const r = await call('POST', `/issues/${issue}/attachments`, { url: `/api/uploads/${key}`, originalName: key, mimeType: 'application/pdf', size: 4 });
  expect(r.status).toBe(201);
  return String(r.body.data._id);
}
const ageDelete = (id: string, days: number) => Attachment.updateOne({ _id: id }, { $set: { deletedAt: new Date(Date.now() - days * DAY) } });

describe('attachment soft delete (AUT-289)', () => {
  it('hides a deleted attachment, lists it as deleted for its uploader, and restores it', async () => {
    const id = await attach('1700000000000-aaaaaaaaaaaaaaaa.pdf');
    expect((await call('DELETE', `/issues/${issue}/attachments/${id}`)).status).toBe(200);
    expect((await call('GET', `/issues/${issue}/attachments`)).body.data).toHaveLength(0);
    expect(await Attachment.countDocuments({ _id: id })).toBe(1);
    expect(storage.files.size).toBe(1);

    const deleted = await call('GET', `/issues/${issue}/attachments/deleted`);
    expect(deleted.body.data.map((a: { _id: string }) => a._id)).toEqual([id]);
    expect(new Date(deleted.body.data[0].restoreUntil).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
    expect((await call('GET', `/issues/${issue}/attachments/deleted`, undefined, otherToken)).body.data).toHaveLength(0);

    expect((await call('POST', `/issues/${issue}/attachments/${id}/restore`, undefined, otherToken)).status).toBe(403);
    expect((await call('DELETE', `/issues/${issue}/attachments/${id}`)).status).toBe(404); // already deleted
    const back = await call('POST', `/issues/${issue}/attachments/${id}/restore`);
    expect(back.status).toBe(200);
    expect((await call('GET', `/issues/${issue}/attachments`)).body.data.map((a: { _id: string }) => a._id)).toEqual([id]);
  });

  it('cannot be restored after 30 days', async () => {
    const id = await attach('1700000000001-bbbbbbbbbbbbbbbb.pdf');
    await call('DELETE', `/issues/${issue}/attachments/${id}`);
    await ageDelete(id, 31);
    expect((await call('POST', `/issues/${issue}/attachments/${id}/restore`)).status).toBe(410);
    expect((await call('GET', `/issues/${issue}/attachments/deleted`)).body.data).toHaveLength(0);
  });

  it('removes the file and the record after 30 days, keeping a file another record still uses', async () => {
    const gone = '1700000000002-cccccccccccccccc.pdf';
    const shared = '1700000000003-dddddddddddddddd.pdf';
    const linked = '1700000000004-eeeeeeeeeeeeeeee.pdf';
    const recent = '1700000000005-ffffffffffffffff.pdf';
    const a = await attach(gone);
    const b = await attach(shared);
    const c = await attach(linked);
    const d = await attach(recent);
    // A copy of b (as issue copy makes) still uses the same file.
    await Attachment.create({ issue, url: `/api/uploads/${shared}`, originalName: shared, mimeType: 'application/pdf', size: 4, uploadedBy: me });
    // A comment links to c's file.
    await Comment.create({ issue, author: me, body: `See <a href="/api/uploads/${linked}">this</a>` } as never);
    for (const id of [a, b, c, d]) await call('DELETE', `/issues/${issue}/attachments/${id}`);
    for (const id of [a, b, c]) await ageDelete(id, 31);

    expect(await cleanupDeletedAttachments()).toBe(3);
    expect([...storage.files.keys()].sort()).toEqual([shared, linked, recent].sort());
    expect(await Attachment.countDocuments({ _id: { $in: [a, b, c] } })).toBe(0);
    expect(await Attachment.countDocuments({ _id: d })).toBe(1);
  });

  it('finds files that no record mentions, leaving new ones and mentioned ones', async () => {
    await attach('1700000000006-1111111111111111.pdf');
    storage.putOld('1700000000006-1111111111111111.pdf');
    storage.putOld('1700000000007-2222222222222222.pdf'); // orphan
    storage.putOld('1700000000008-3333333333333333.png'); // mentioned in a description
    await storage.driver.put('1700000000009-4444444444444444.pdf', Buffer.from('new'), 'application/pdf'); // too new
    await Issue.updateOne({ _id: issue }, { $set: { description: '<img src="/api/uploads/1700000000008-3333333333333333.png">' } });

    const orphans = await findOrphanFiles({ drivers: [storage.driver] });
    expect(orphans.map((f) => f.key)).toEqual(['1700000000007-2222222222222222.pdf']);
    expect(await removeOrphanFiles(orphans, [storage.driver])).toBe(1);
    expect(storage.files.has('1700000000007-2222222222222222.pdf')).toBe(false);
    expect(storage.files.size).toBe(3);
  });
});
