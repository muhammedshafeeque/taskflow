/**
 * Quick Access pins (AUT-383, AUT-384): per-user and per-workspace, idempotent, ordered and limited, and
 * filtered on every read by what the caller may open now.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Issue } from '../issues/issue.model';
import { IssueTrash } from '../issues/trash/issueTrash.model';
import { CrmLead } from '../crm/models/crmLead.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { updatePlatformEnabledModules } from '../core/core.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { Bookmark, BOOKMARK_LIMIT } from './bookmark.model';
import * as svc from './bookmarks.service';
import { parseScreenPath } from '../../shared/screenModules';
import { RECORD_TYPES, RECORD_TYPE_DEFS, type RecordType } from '../links/recordTypes';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { removeOrganizationMember } from '../organizations/organizations.service';
import { purgeWorkspace } from '../organizations/workspaceLifecycle';
import { DocSpace } from '../docs/models/docSpace.model';
import { DocPage } from '../docs/models/docPage.model';
import { Board } from '../boards/board.model';
import { Sprint } from '../sprints/sprint.model';
import { SavedFilter } from '../savedFilters/savedFilter.model';
import { CrmCampaign } from '../crm/models/crmCampaign.model';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const id: Record<string, string> = {};
const CRM = ['taskflow.crm.lead.read', 'taskflow.crm.quote.read', 'taskflow.crm.scope.all', 'taskflow.crm.lead.list'];
const HR = ['taskflow.hr.employee.read', 'taskflow.hr.scope.all'];
const ALL = [...CRM, ...HR, 'project.project.list'];

const as = (user: string, permissions: string[] = ALL, org = id.org) => ({ orgId: org, userId: id[user], role: 'user', permissions });
const titles = async (v: svc.BookmarkViewer) => (await svc.listBookmarks(v)).items.map((i) => i.title);
const status = async (p: Promise<unknown>) => p.then(() => 200, (e: { statusCode?: number; status?: number }) => e.statusCode ?? e.status);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const [ana, ben] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
  ]);
  const [org, other] = await Organization.create([
    { name: 'Studio', slug: 'studio', createdBy: ana._id },
    { name: 'Other', slug: 'other', createdBy: ana._id },
  ]);
  const [app, web] = await Project.create([
    { name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id },
    { name: 'Web', key: 'WEB', lead: ana._id, taskflowOrganizationId: org._id },
  ]);
  await ProjectMember.create([
    { project: app._id, user: ana._id },
    { project: web._id, user: ana._id },
    { project: app._id, user: ben._id },
  ]);
  const [bug, webBug] = await Issue.create([
    { title: 'Checkout crash', key: 'APP-1', project: app._id, reporter: ana._id },
    { title: 'Hero banner', key: 'WEB-1', project: web._id, reporter: ana._id },
  ]);
  const own = { taskflowOrganizationId: org._id };
  const lead = await CrmLead.create({ ...own, title: 'Bakery website', currency: 'INR' });
  const quote = await CrmQuote.create({ ...own, title: 'Bakery quote', createdBy: ana._id });
  const emp = await HrmsEmployee.create({ ...own, name: 'Nia', employeeCode: 'E1', joinedDate: new Date() });
  const foreignLead = await CrmLead.create({ taskflowOrganizationId: other._id, title: 'Foreign lead', currency: 'INR' });
  Object.assign(id, {
    ana: String(ana._id),
    ben: String(ben._id),
    org: String(org._id),
    other: String(other._id),
    app: String(app._id),
    web: String(web._id),
    bug: String(bug._id),
    webBug: String(webBug._id),
    lead: String(lead._id),
    quote: String(quote._id),
    emp: String(emp._id),
    foreignLead: String(foreignLead._id),
  });
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Bookmark.deleteMany({});
});

describe('AUT-383 pins: create, rename, reorder, unpin, limits', () => {
  it('pins records and screens, idempotently, in order', async () => {
    const ana = as('ana');
    const first = await svc.pinBookmark(ana, { kind: 'record', recordType: 'lead', recordId: id.lead });
    expect(first.created).toBe(true);
    expect(first.item).toMatchObject({ title: 'Bakery website', link: `/crm/leads/${id.lead}`, recordType: 'lead' });
    const again = await svc.pinBookmark(ana, { kind: 'record', recordType: 'lead', recordId: id.lead });
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(first.item.id);
    const screen = await svc.pinBookmark(ana, { kind: 'screen', path: '/crm/leads?status=new&token=abc#top', label: 'New leads' });
    expect(screen.item).toMatchObject({ kind: 'screen', link: '/crm/leads?status=new', label: 'New leads', moduleId: 'crm' });
    expect((await svc.pinBookmark(ana, { kind: 'screen', path: '/crm/leads?status=new' })).created).toBe(false);
    await svc.pinBookmark(ana, { kind: 'record', recordType: 'project', recordId: id.app });
    expect(await titles(ana)).toEqual(['Bakery website', 'New leads', 'App']);
    expect(await Bookmark.countDocuments()).toBe(3);
  });

  it('checks the record type and the path', async () => {
    const ana = as('ana');
    expect(await status(svc.pinBookmark(ana, { kind: 'record', recordType: 'spaceship', recordId: id.lead }))).toBe(400);
    expect(await status(svc.pinBookmark(ana, { kind: 'other' }))).toBe(400);
    for (const path of ['https://evil.example/x', '//evil.example', 'javascript:alert(1)', '/api/auth/me', 'crm/leads', '/login', '/quote/abc', `/${'x'.repeat(600)}`, '/crm\\leads']) {
      expect(await status(svc.pinBookmark(ana, { kind: 'screen', path }))).toBe(400);
    }
    expect(parseScreenPath('/projects//abc/board/')).toEqual({ path: '/projects/abc/board', moduleId: 'pm' });
    expect(parseScreenPath('/profile')).toEqual({ path: '/profile', moduleId: null });
  });

  it('renames, reorders and unpins only the caller’s own pins in this workspace', async () => {
    const ana = as('ana');
    const a = (await svc.pinBookmark(ana, { kind: 'record', recordType: 'lead', recordId: id.lead })).item;
    const b = (await svc.pinBookmark(ana, { kind: 'record', recordType: 'quote', recordId: id.quote })).item;
    const renamed = await svc.renameBookmark(ana, a.id, { label: '  Bakery  ' });
    expect(renamed).toMatchObject({ label: 'Bakery', title: 'Bakery website', customLabel: true });
    expect((await svc.renameBookmark(ana, a.id, { label: '' })).label).toBe('Bakery website');
    expect(await status(svc.renameBookmark(ana, a.id, { label: 'x'.repeat(81) }))).toBe(400);

    const listed = await svc.reorderBookmarks(ana, { ids: [b.id, a.id] });
    expect(listed.items.map((i) => i.id)).toEqual([b.id, a.id]);
    for (const ids of [[b.id], [b.id, a.id, a.id], [b.id, new mongoose.Types.ObjectId().toString()], 'x']) {
      expect(await status(svc.reorderBookmarks(ana, { ids }))).toBe(400);
    }

    // Ben and Ana in another workspace see none of it and can touch none of it.
    for (const v of [as('ben'), as('ana', ALL, id.other)]) {
      expect((await svc.listBookmarks(v)).items).toEqual([]);
      expect(await status(svc.renameBookmark(v, a.id, { label: 'mine' }))).toBe(404);
      expect(await status(svc.unpinBookmark(v, a.id))).toBe(404);
    }
    await svc.unpinBookmark(ana, a.id);
    expect(await titles(ana)).toEqual(['Bakery quote']);
  });

  it('stops at the limit', async () => {
    const ana = as('ana');
    await Bookmark.insertMany(
      Array.from({ length: BOOKMARK_LIMIT }, (_, i) => ({ user: id.ana, taskflowOrganizationId: id.org, kind: 'screen', path: `/crm/leads?page=${i}`, moduleId: 'crm', position: i }))
    );
    expect(await status(svc.pinBookmark(ana, { kind: 'record', recordType: 'lead', recordId: id.lead }))).toBe(409);
    // Another workspace has its own limit.
    expect((await svc.pinBookmark(as('ana', ALL, id.other), { kind: 'screen', path: '/profile' })).created).toBe(true);
  });
});

describe('AUT-384 permission filtering', () => {
  it('pins only what the caller can open, with the same answer as a missing record', async () => {
    expect(await status(svc.pinBookmark(as('ana', []), { kind: 'record', recordType: 'lead', recordId: id.lead }))).toBe(404);
    expect(await status(svc.pinBookmark(as('ana'), { kind: 'record', recordType: 'lead', recordId: id.foreignLead }))).toBe(404);
    expect(await status(svc.pinBookmark(as('ana'), { kind: 'record', recordType: 'lead', recordId: new mongoose.Types.ObjectId().toString() }))).toBe(404);
    // Ben is not in Web, so neither Web nor its issue can be pinned.
    expect(await status(svc.pinBookmark(as('ben'), { kind: 'record', recordType: 'project', recordId: id.web }))).toBe(404);
    expect(await status(svc.pinBookmark(as('ben'), { kind: 'record', recordType: 'issue', recordId: id.webBug }))).toBe(404);
    expect(await status(svc.pinBookmark(as('ben', []), { kind: 'screen', path: '/crm/leads' }))).toBe(403);
    expect((await svc.pinBookmark(as('ben', []), { kind: 'screen', path: '/profile' })).created).toBe(true);
  });

  it('hides what the caller lost access to, counts it, and shows it again when access comes back', async () => {
    const ana = as('ana');
    for (const [recordType, recordId] of [['lead', id.lead], ['quote', id.quote], ['project', id.web], ['issue', id.webBug], ['employee', id.emp]]) {
      await svc.pinBookmark(ana, { kind: 'record', recordType, recordId });
    }
    await svc.pinBookmark(ana, { kind: 'screen', path: '/hrms/employees', label: 'People' });
    expect(await titles(ana)).toEqual(['Bakery website', 'Bakery quote', 'Web', 'WEB-1 · Hero banner', 'Nia', 'People']);

    const noHr = as('ana', [...CRM, 'project.project.list']);
    const hiddenList = await svc.listBookmarks(noHr);
    expect(hiddenList.items.map((i) => i.title)).toEqual(['Bakery website', 'Bakery quote', 'Web', 'WEB-1 · Hero banner']);
    expect(hiddenList.hiddenCount).toBe(2);
    expect(JSON.stringify(hiddenList)).not.toContain('Nia');
    expect(JSON.stringify(hiddenList)).not.toContain(id.emp);
    expect(await svc.bookmarkState(noHr, { type: 'employee', id: id.emp })).toEqual({ pinned: false, id: null });
    expect((await svc.bookmarkState(ana, { type: 'employee', id: id.emp })).pinned).toBe(true);

    // Removed from Web: the project and its issue go, nothing is deleted.
    await ProjectMember.deleteOne({ project: id.web, user: id.ana });
    expect((await svc.listBookmarks(ana)).hiddenCount).toBe(2);
    expect(await Bookmark.countDocuments()).toBe(6);
    await ProjectMember.create({ project: id.web, user: id.ana });
    expect((await svc.listBookmarks(ana)).hiddenCount).toBe(0);

    // CRM turned off for the workspace: its records and screens are hidden.
    await updatePlatformEnabledModules({ crm: false }, id.ana, { orgId: id.org });
    try {
      const off = await svc.listBookmarks(ana);
      expect(off.items.map((i) => i.title)).toEqual(['Web', 'WEB-1 · Hero banner', 'Nia', 'People']);
      expect(off.hiddenCount).toBe(2);
    } finally {
      await updatePlatformEnabledModules({ crm: true }, id.ana, { orgId: id.org });
    }

    // "Remove them" removes exactly the hidden ones.
    expect(await svc.removeUnavailableBookmarks(noHr)).toEqual({ removed: 2 });
    expect(await titles(ana)).toEqual(['Bakery website', 'Bakery quote', 'Web', 'WEB-1 · Hero banner']);
  });

  it('drops pins of deleted records, keeps issues in the trash, and never shows another workspace’s record', async () => {
    const ana = as('ana');
    const extra = await CrmLead.create({ taskflowOrganizationId: id.org, title: 'Short-lived', currency: 'INR' });
    await svc.pinBookmark(ana, { kind: 'record', recordType: 'lead', recordId: String(extra._id) });
    await svc.pinBookmark(ana, { kind: 'record', recordType: 'issue', recordId: id.bug });
    // Put straight into the data: a pin to a record of another workspace.
    await Bookmark.create({ user: id.ana, taskflowOrganizationId: id.org, kind: 'record', recordType: 'lead', recordId: id.foreignLead, position: 9 });
    await extra.deleteOne();

    // The issue moves to the trash: hidden, not deleted.
    const issue = await Issue.findById(id.bug).lean();
    await IssueTrash.create({ project: id.app, issueId: id.bug, key: 'APP-1', title: 'Checkout crash', issueIds: [id.bug], deletedBy: id.ana, deletedAt: new Date(), purgeAt: new Date(Date.now() + 86400000) });
    await Issue.deleteOne({ _id: id.bug });
    const listed = await svc.listBookmarks(ana);
    expect(listed.items).toEqual([]);
    expect(listed.hiddenCount).toBe(1);
    expect(JSON.stringify(listed)).not.toContain('Foreign lead');
    expect(await Bookmark.countDocuments()).toBe(1);

    // Restored: it comes back.
    await Issue.create(issue as object);
    await IssueTrash.deleteMany({});
    expect(await titles(ana)).toEqual(['APP-1 · Checkout crash']);
  });
});

describe('AUT-385 cleanup', () => {
  it('removes pins when a member leaves, an account is deleted or a workspace is deleted, and keeps them on suspension', async () => {
    const carl = await User.create({ email: 'carl@example.com', name: 'Carl', mustChangePassword: false });
    id.carl = String(carl._id);
    await OrganizationMember.create([
      { organization: id.org, user: id.ana, role: 'org_admin' },
      { organization: id.org, user: id.carl, role: 'org_member' },
      { organization: id.other, user: id.carl, role: 'org_member' },
    ]);
    const here = as('carl', []);
    const there = as('carl', [], id.other);
    await svc.pinBookmark(here, { kind: 'screen', path: '/profile' });
    await svc.pinBookmark(here, { kind: 'screen', path: '/approvals' });
    await svc.pinBookmark(there, { kind: 'screen', path: '/profile' });
    await svc.pinBookmark(as('ana'), { kind: 'record', recordType: 'lead', recordId: id.lead });

    // Suspended: nothing is removed.
    await OrganizationMember.updateOne({ organization: id.org, user: id.carl }, { $set: { status: 'suspended' } });
    expect(await Bookmark.countDocuments({ user: id.carl })).toBe(3);

    await removeOrganizationMember(id.ana, id.org, id.carl);
    expect(await Bookmark.countDocuments({ user: id.carl, taskflowOrganizationId: id.org })).toBe(0);
    expect(await Bookmark.countDocuments({ user: id.carl, taskflowOrganizationId: id.other })).toBe(1);

    // Deleting the account takes the rest.
    await User.deleteOne({ _id: id.carl });
    expect(await Bookmark.countDocuments({ user: id.carl })).toBe(0);

    // Deleting a workspace takes every pin in it, and only those.
    await svc.pinBookmark(as('ana', ALL, id.other), { kind: 'screen', path: '/profile' });
    await purgeWorkspace(id.other);
    expect(await Bookmark.countDocuments({ taskflowOrganizationId: id.other })).toBe(0);
    expect(await Bookmark.countDocuments({ taskflowOrganizationId: id.org, user: id.ana })).toBe(1);
  });
});

describe('AUT-389 reorder with hidden pins', () => {
  it('orders the visible pins and keeps hidden ones in place without naming them', async () => {
    const ana = as('ana');
    const a = (await svc.pinBookmark(ana, { kind: 'record', recordType: 'lead', recordId: id.lead })).item;
    const e = (await svc.pinBookmark(ana, { kind: 'record', recordType: 'employee', recordId: id.emp })).item;
    const q = (await svc.pinBookmark(ana, { kind: 'record', recordType: 'quote', recordId: id.quote })).item;
    const noHr = as('ana', [...CRM, 'project.project.list']);
    // The hidden employee pin can't be named, and needn't be.
    expect(await status(svc.reorderBookmarks(noHr, { ids: [q.id, e.id, a.id] }))).toBe(400);
    const res = await svc.reorderBookmarks(noHr, { ids: [q.id, a.id] });
    expect(res.items.map((i) => i.id)).toEqual([q.id, a.id]);
    expect(JSON.stringify(res)).not.toContain(e.id);
    expect((await svc.listBookmarks(ana)).items.map((i) => i.id)).toEqual([q.id, e.id, a.id]);
  });
});

describe('AUT-393 more pinnable types', () => {
  it('pins doc pages and spaces, boards, sprints, saved filters and campaigns, each with its own access check', async () => {
    const org = id.org;
    const space = await DocSpace.create({ taskflowOrganizationId: org, key: 'APP', name: 'App docs', audience: 'project', projectIds: [id.app], createdBy: id.ana });
    const page = await DocPage.create({ taskflowOrganizationId: org, spaceId: space._id, title: 'Release notes', createdBy: id.ana, updatedBy: id.ana });
    const board = await Board.create({ name: 'App board', type: 'Kanban', project: id.app });
    const webBoard = await Board.create({ name: 'Web board', type: 'Kanban', project: id.web });
    const sprint = await Sprint.create({ name: 'Sprint 7', project: id.app, board: board._id });
    const filter = await SavedFilter.create({ user: id.ben, project: id.app, name: 'My open bugs', filters: {} });
    const campaign = await CrmCampaign.create({ taskflowOrganizationId: org, name: 'New year offer', code: 'NY27', currency: 'INR' });

    const ben = as('ben', ['taskflow.crm.campaign.read']);
    const pins: Array<[string, string]> = [
      ['doc_space', String(space._id)],
      ['doc_page', String(page._id)],
      ['board', String(board._id)],
      ['sprint', String(sprint._id)],
      ['saved_filter', String(filter._id)],
      ['campaign', String(campaign._id)],
    ];
    for (const [recordType, recordId] of pins) await svc.pinBookmark(ben, { kind: 'record', recordType, recordId });
    const listed = await svc.listBookmarks(ben);
    expect(listed.items.map((i) => [i.recordType, i.title, i.link])).toEqual([
      ['doc_space', 'App docs', '/docs/APP'],
      ['doc_page', 'Release notes', `/docs/APP/pages/${page._id}`],
      ['board', 'App board', `/projects/${id.app}/boards?board=${board._id}`],
      ['sprint', 'Sprint 7', `/projects/${id.app}/sprints/${sprint._id}/report`],
      ['saved_filter', 'My open bugs', `/projects/${id.app}/issues?savedFilter=${filter._id}`],
      ['campaign', 'New year offer', `/crm/campaigns/${campaign._id}`],
    ]);

    // Ben isn't in Web, Ana doesn't own Ben's saved filter, and a campaign needs a campaign permission.
    expect(await status(svc.pinBookmark(ben, { kind: 'record', recordType: 'board', recordId: String(webBoard._id) }))).toBe(404);
    expect(await status(svc.pinBookmark(as('ana'), { kind: 'record', recordType: 'saved_filter', recordId: String(filter._id) }))).toBe(404);
    expect(await status(svc.pinBookmark(as('ben', []), { kind: 'record', recordType: 'campaign', recordId: String(campaign._id) }))).toBe(404);

    // Lost access: out of App, and no campaign permission. All hidden, none deleted.
    await ProjectMember.deleteOne({ project: id.app, user: id.ben });
    const hidden = await svc.listBookmarks(as('ben', []));
    expect(hidden.items).toEqual([]);
    expect(hidden.hiddenCount).toBe(6);
    await ProjectMember.create({ project: id.app, user: id.ben });

    // A page in the trash is hidden but kept; a removed board and a removed campaign are dropped.
    await DocPage.updateOne({ _id: page._id }, { $set: { deletedAt: new Date() } });
    await Board.deleteOne({ _id: board._id });
    await CrmCampaign.deleteOne({ _id: campaign._id });
    const after = await svc.listBookmarks(ben);
    expect(after.items.map((i) => i.recordType)).toEqual(['doc_space', 'sprint', 'saved_filter']);
    expect(after.hiddenCount).toBe(1);
    expect(await Bookmark.countDocuments({ user: id.ben })).toBe(4);
  });
});

describe('AUT-395 gate: every record type, limits under load, other users', () => {
  // A record of each type, inserted as plain rows: the access rules read only the fields below.
  const seed = (org: string): Record<RecordType, Record<string, unknown>> => ({
    lead: { title: 'Seed lead', currency: 'INR' },
    deal: { title: 'Seed deal', currency: 'INR' },
    quote: { title: 'Seed quote', createdBy: new mongoose.Types.ObjectId(id.ana) },
    contract: { title: 'Seed contract', kind: 'msa', status: 'active', currency: 'INR', startDate: new Date() },
    account: { name: 'Seed account' },
    customer: { name: 'Seed customer', slug: `seed-${org}`, contactEmail: 'c@example.com' },
    project: { name: 'Seed project', key: 'SEED' },
    issue: { title: 'Seed issue', key: 'APP-9', project: new mongoose.Types.ObjectId(id.app) },
    invoice: { number: 'INV-9', currency: 'INR', issueDate: new Date(), status: 'draft' },
    ticket: { subject: 'Seed ticket' },
    employee: { name: 'Seed employee', employeeCode: 'E9', joinedDate: new Date() },
    asset: { assetTag: 'A-9', name: 'Seed laptop', currency: 'INR' },
    purchase_order: { poNumber: 'PO-9', title: 'Seed PO', currency: 'INR' },
    ci: { ciKey: 'CI-9', name: 'Seed server' },
  });
  const everyPermission = [...new Set([...RECORD_TYPES.flatMap((t) => RECORD_TYPE_DEFS[t].permissions), 'taskflow.crm.scope.all', 'taskflow.hr.scope.all', 'project.project.list'])];

  it('hides each type on lost access, shows it again, and drops it once deleted', async () => {
    const made: Array<[RecordType, string]> = [];
    for (const type of RECORD_TYPES) {
      const def = RECORD_TYPE_DEFS[type];
      const _id = new mongoose.Types.ObjectId();
      const row = { _id, ...seed(id.org)[type], ...(def.orgScoped ? { taskflowOrganizationId: new mongoose.Types.ObjectId(id.org) } : {}) };
      await def.model.collection.insertOne(row);
      if (type === 'project') await ProjectMember.create({ project: _id, user: id.ana });
      made.push([type, String(_id)]);
    }
    const full = as('ana', everyPermission);
    for (const [recordType, recordId] of made) {
      const res = await status(svc.pinBookmark(full, { kind: 'record', recordType, recordId }));
      expect([recordType, res]).toEqual([recordType, 200]);
    }
    expect((await svc.listBookmarks(full)).items.map((i) => i.recordType)).toEqual([...RECORD_TYPES]);

    for (const [type, recordId] of made) {
      const def = RECORD_TYPE_DEFS[type];
      // Lose access: the type's permissions, or project membership for projects and issues.
      const without = as('ana', everyPermission.filter((p) => !def.permissions.includes(p)));
      const projectId = type === 'project' ? recordId : type === 'issue' ? id.app : null;
      if (projectId) await ProjectMember.deleteOne({ project: projectId, user: id.ana });
      const hidden = await svc.listBookmarks(without);
      expect([type, hidden.items.some((i) => i.recordId === recordId), hidden.hiddenCount]).toEqual([type, false, 1]);
      if (projectId) await ProjectMember.create({ project: projectId, user: id.ana });
      expect([type, (await svc.listBookmarks(full)).items.some((i) => i.recordId === recordId)]).toEqual([type, true]);
    }

    // Deleted records take their pins with them.
    for (const [type, recordId] of made) await RECORD_TYPE_DEFS[type].model.collection.deleteOne({ _id: new mongoose.Types.ObjectId(recordId) });
    const after = await svc.listBookmarks(full);
    expect(after.items).toEqual([]);
    expect(await Bookmark.countDocuments({ user: id.ana })).toBe(0);
  });

  it('never goes past the limit when pins arrive at once', async () => {
    const ana = as('ana');
    await Bookmark.insertMany(
      Array.from({ length: BOOKMARK_LIMIT - 2 }, (_, i) => ({ user: id.ana, taskflowOrganizationId: id.org, kind: 'screen', path: `/crm/leads?fill=${i}`, moduleId: 'crm', position: i }))
    );
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => status(svc.pinBookmark(ana, { kind: 'screen', path: `/crm/deals?race=${i}` }))));
    expect(await Bookmark.countDocuments({ user: id.ana, taskflowOrganizationId: id.org })).toBeLessThanOrEqual(BOOKMARK_LIMIT);
    expect(results.filter((r) => r === 200)).toHaveLength(await Bookmark.countDocuments({ user: id.ana, path: /race/ }));
    expect(results.filter((r) => r === 409).length).toBeGreaterThanOrEqual(4);
  });

  it('keeps one user’s pins from another, and a CRM-only user out of other modules', async () => {
    const ana = as('ana');
    const mine = (await svc.pinBookmark(ana, { kind: 'record', recordType: 'project', recordId: id.app })).item;
    const crmOnly = as('ben', CRM);
    expect((await svc.listBookmarks(crmOnly)).items).toEqual([]);
    expect(await status(svc.renameBookmark(crmOnly, mine.id, { label: 'x' }))).toBe(404);
    expect(await status(svc.unpinBookmark(crmOnly, mine.id))).toBe(404);
    expect(await status(svc.reorderBookmarks(crmOnly, { ids: [mine.id] }))).toBe(400);
    expect(await svc.bookmarkState(crmOnly, { type: 'project', id: id.app })).toMatchObject({ pinned: false });
    expect(await status(svc.pinBookmark(crmOnly, { kind: 'record', recordType: 'employee', recordId: id.emp }))).toBe(404);
    expect(await status(svc.pinBookmark(crmOnly, { kind: 'screen', path: '/hrms/employees' }))).toBe(403);
    expect((await svc.pinBookmark(crmOnly, { kind: 'record', recordType: 'lead', recordId: id.lead })).created).toBe(true);
  });
});
