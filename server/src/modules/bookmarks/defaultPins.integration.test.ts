/**
 * Workspace default Quick Access pins (AUT-394): admins only, screens and records only, at most ten; copied once
 * into the pins of people who join afterwards, only what each may open, and never pushed into a list later.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { CrmLead } from '../crm/models/crmLead.model';
import { SavedFilter } from '../savedFilters/savedFilter.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { Bookmark } from './bookmark.model';
import { DefaultPin, DEFAULT_PIN_LIMIT } from './defaultPin.model';
import * as svc from './bookmarks.service';
import * as defaults from './defaultPins.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const id: Record<string, string> = {};
const CRM = ['taskflow.crm.lead.read', 'taskflow.crm.scope.all', 'taskflow.crm.lead.list'];
const ALL = [...CRM, 'project.project.list'];
const PM = ['project.project.list'];

const as = (user: string, permissions: string[] = ALL, org = id.org) => ({ orgId: org, userId: id[user], role: 'user', permissions });
const status = async (p: Promise<unknown>) => p.then(() => 200, (e: { statusCode?: number; status?: number }) => e.statusCode ?? e.status);
const titles = async (v: svc.BookmarkViewer) => (await svc.listBookmarks(v)).items.map((i) => i.label);

/** Someone joins the workspace now. */
async function join(user: string, role: 'org_admin' | 'org_member' = 'org_member') {
  await OrganizationMember.create({ organization: id.org, user: id[user], role, status: 'active' });
}

const standard = () => [
  { kind: 'record', recordType: 'project', recordId: id.app },
  { kind: 'record', recordType: 'project', recordId: id.web, label: 'Website' },
  { kind: 'record', recordType: 'lead', recordId: id.lead },
  { kind: 'screen', path: '/crm/leads?status=new', label: 'New leads' },
  { kind: 'screen', path: '/profile', label: 'My profile' },
];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const [ana, ben, cai, dev] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
    { email: 'cai@example.com', name: 'Cai', mustChangePassword: false },
    { email: 'dev@example.com', name: 'Dev', mustChangePassword: false },
  ]);
  const [org, other] = await Organization.create([
    { name: 'Studio', slug: 'studio', createdBy: ana._id },
    { name: 'Other', slug: 'other', createdBy: ana._id },
  ]);
  const [app, web] = await Project.create([
    { name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id },
    { name: 'Web', key: 'WEB', lead: ana._id, taskflowOrganizationId: org._id },
  ]);
  const lead = await CrmLead.create({ taskflowOrganizationId: org._id, title: 'Bakery website', currency: 'INR' });
  const foreignLead = await CrmLead.create({ taskflowOrganizationId: other._id, title: 'Foreign lead', currency: 'INR' });
  const filter = await SavedFilter.create({ user: ana._id, project: app._id, name: 'My bugs', filters: {} });
  Object.assign(id, {
    ana: String(ana._id),
    ben: String(ben._id),
    cai: String(cai._id),
    dev: String(dev._id),
    org: String(org._id),
    other: String(other._id),
    app: String(app._id),
    web: String(web._id),
    lead: String(lead._id),
    foreignLead: String(foreignLead._id),
    filter: String(filter._id),
  });
  await OrganizationMember.create({ organization: org._id, user: ana._id, role: 'org_admin', status: 'active' });
  await ProjectMember.create([
    { project: app._id, user: ana._id },
    { project: web._id, user: ana._id },
    { project: app._id, user: ben._id },
    { project: app._id, user: cai._id },
    { project: web._id, user: cai._id },
  ]);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Bookmark.deleteMany({});
  await DefaultPin.deleteMany({});
  await OrganizationMember.deleteMany({ user: { $ne: id.ana } });
  await Organization.updateOne({ _id: id.org }, { $set: { defaultPinsSince: null } });
});

describe('AUT-394 setting the defaults', () => {
  it('lets a workspace admin set and read them, in order, and no one else', async () => {
    const saved = await defaults.setDefaultPins(as('ana'), { items: standard() });
    expect(saved.items.map((i) => i.label)).toEqual(['App', 'Website', 'Bakery website', 'New leads', 'My profile']);
    expect(saved.limit).toBe(DEFAULT_PIN_LIMIT);
    expect((await defaults.listDefaultPins(as('ana'))).items).toHaveLength(5);
    expect((await Organization.findById(id.org).lean())?.defaultPinsSince).toBeInstanceOf(Date);

    await join('ben');
    expect(await status(defaults.listDefaultPins(as('ben')))).toBe(403);
    expect(await status(defaults.setDefaultPins(as('ben'), { items: [] }))).toBe(403);
    // Ana is no admin in the other workspace.
    expect(await status(defaults.listDefaultPins(as('ana', ALL, id.other)))).toBe(403);
  });

  it('takes only screens and records the admin can open, at most ten, each once', async () => {
    const ana = as('ana');
    expect(await status(defaults.setDefaultPins(ana, { items: 'x' }))).toBe(400);
    expect(await status(defaults.setDefaultPins(ana, { items: [{ kind: 'other' }] }))).toBe(400);
    expect(await status(defaults.setDefaultPins(ana, { items: [{ kind: 'record', recordType: 'saved_filter', recordId: id.filter }] }))).toBe(400);
    expect(await status(defaults.setDefaultPins(ana, { items: [{ kind: 'record', recordType: 'lead', recordId: id.foreignLead }] }))).toBe(404);
    expect(await status(defaults.setDefaultPins(as('ana', PM), { items: [{ kind: 'record', recordType: 'lead', recordId: id.lead }] }))).toBe(404);
    expect(await status(defaults.setDefaultPins(ana, { items: [{ kind: 'screen', path: 'https://evil.example' }] }))).toBe(400);
    const twice = [{ kind: 'screen', path: '/profile' }, { kind: 'screen', path: '/profile/' }];
    expect(await status(defaults.setDefaultPins(ana, { items: twice }))).toBe(400);
    const eleven = Array.from({ length: DEFAULT_PIN_LIMIT + 1 }, (_, i) => ({ kind: 'screen', path: `/crm/leads?page=${i}` }));
    expect(await status(defaults.setDefaultPins(ana, { items: eleven }))).toBe(400);
    expect((await defaults.setDefaultPins(ana, { items: eleven.slice(0, DEFAULT_PIN_LIMIT) })).items).toHaveLength(DEFAULT_PIN_LIMIT);
    // Nothing from the refused saves was kept, and an empty list clears them.
    expect((await defaults.setDefaultPins(ana, { items: [] })).items).toEqual([]);
    expect(await DefaultPin.countDocuments()).toBe(0);
  });
});

describe('AUT-394 copying the defaults to new members', () => {
  it('gives someone who joins afterwards a copy, once, that is then theirs', async () => {
    await defaults.setDefaultPins(as('ana'), { items: standard() });
    await join('cai');
    const cai = as('cai');
    expect(await defaults.applyDefaultPins(cai)).toBe(5);
    expect(await titles(cai)).toEqual(['App', 'Website', 'Bakery website', 'New leads', 'My profile']);
    expect(await defaults.applyDefaultPins(cai)).toBe(0);

    // Theirs to change: an unpinned default doesn't come back.
    const web = (await svc.listBookmarks(cai)).items.find((i) => i.label === 'Website')!;
    await svc.unpinBookmark(cai, web.id);
    expect(await defaults.applyDefaultPins(cai)).toBe(0);
    expect(await titles(cai)).toEqual(['App', 'Bakery website', 'New leads', 'My profile']);
  });

  it('keeps what they pinned before and adds the defaults after it, without doubles', async () => {
    await defaults.setDefaultPins(as('ana'), { items: standard() });
    await join('cai');
    const cai = as('cai');
    await svc.pinBookmark(cai, { kind: 'record', recordType: 'lead', recordId: id.lead, label: 'My bakery' });
    expect(await defaults.applyDefaultPins(cai)).toBe(4);
    expect(await titles(cai)).toEqual(['My bakery', 'App', 'Website', 'New leads', 'My profile']);
  });

  it('copies only what each person may open, and the read still checks', async () => {
    await defaults.setDefaultPins(as('ana'), { items: standard() });
    await join('ben');
    // Ben is only in App and has no CRM permission.
    const ben = as('ben', PM);
    expect(await defaults.applyDefaultPins(ben)).toBe(2);
    const list = await svc.listBookmarks(ben);
    expect(list.items.map((i) => i.label)).toEqual(['App', 'My profile']);
    expect(list.hiddenCount).toBe(0);
    expect(JSON.stringify(list)).not.toContain('Bakery');
    expect(JSON.stringify(list)).not.toContain(id.web);

    // A copied pin they lose access to is hidden like any other.
    await ProjectMember.deleteOne({ project: id.app, user: id.ben });
    const after = await svc.listBookmarks(ben);
    expect(after.items.map((i) => i.label)).toEqual(['My profile']);
    expect(after.hiddenCount).toBe(1);
    await ProjectMember.create({ project: id.app, user: id.ben });
  });

  it('never changes the lists of people already here when the defaults change', async () => {
    await join('dev');
    // Dev was here before there were any defaults.
    await OrganizationMember.collection.updateOne({ organization: new mongoose.Types.ObjectId(id.org), user: new mongoose.Types.ObjectId(id.dev) }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    await defaults.setDefaultPins(as('ana'), { items: standard().slice(0, 1) });
    expect(await defaults.applyDefaultPins(as('dev'))).toBe(0);
    expect(await titles(as('dev'))).toEqual([]);

    await join('cai');
    const cai = as('cai');
    await defaults.applyDefaultPins(cai);
    expect(await titles(cai)).toEqual(['App']);
    // New defaults later: Cai's list stays as it is, and Dev still gets none.
    await defaults.setDefaultPins(as('ana'), { items: standard().slice(1) });
    expect(await defaults.applyDefaultPins(cai)).toBe(0);
    expect(await defaults.applyDefaultPins(as('dev'))).toBe(0);
    expect(await titles(cai)).toEqual(['App']);
    expect(await titles(as('dev'))).toEqual([]);
    // Someone who joins now gets the new list (Ben is not in Web, so not that one).
    await join('ben');
    await defaults.applyDefaultPins(as('ben', ALL));
    expect(await titles(as('ben', ALL))).toEqual(['Bakery website', 'New leads', 'My profile']);
  });

  it('does nothing for a workspace without defaults, or for someone who is no member', async () => {
    await join('cai');
    expect(await defaults.applyDefaultPins(as('cai'))).toBe(0);
    await defaults.setDefaultPins(as('ana'), { items: standard() });
    // Cai's one chance was the first load; Dev is not in the workspace at all.
    expect(await defaults.applyDefaultPins(as('cai'))).toBe(0);
    expect(await defaults.applyDefaultPins(as('dev'))).toBe(0);
    expect(await Bookmark.countDocuments()).toBe(0);
  });

  it('stays within each person’s pin limit', async () => {
    await defaults.setDefaultPins(as('ana'), { items: standard() });
    await join('cai');
    await Bookmark.insertMany(
      Array.from({ length: 48 }, (_, i) => ({ user: id.cai, taskflowOrganizationId: id.org, kind: 'screen', path: `/crm/leads?page=${i}`, moduleId: 'crm', position: i }))
    );
    expect(await defaults.applyDefaultPins(as('cai'))).toBe(2);
    expect(await Bookmark.countDocuments({ user: id.cai })).toBe(50);
  });
});
