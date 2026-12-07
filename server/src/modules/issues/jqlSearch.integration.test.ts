/**
 * JQL search end to end (AUT-79): != and NOT IN exclude the value, project keys resolve under !=,
 * "me" works inside AND, and text search keeps working next to a project key.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Issue } from './issue.model';
import { findByJql, resolveJqlProjects } from './issues.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let me = '';
let other = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const [a, b] = await User.create([
    { email: 'a@example.com', name: 'A', mustChangePassword: false },
    { email: 'b@example.com', name: 'B', mustChangePassword: false },
  ]);
  me = String(a._id);
  other = String(b._id);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: a._id });
  const [aut, web] = await Project.create([
    { name: 'Autrium', key: 'AUT', lead: a._id, taskflowOrganizationId: org._id },
    { name: 'Web', key: 'WEB', lead: a._id, taskflowOrganizationId: org._id },
  ]);
  await ProjectMember.create([{ project: aut._id, user: a._id }, { project: web._id, user: a._id }]);
  const base = { reporter: a._id };
  await Issue.create([
    { ...base, project: aut._id, key: 'AUT-1', title: 'Login fails', status: 'Done', assignee: a._id, labels: ['bug'] },
    { ...base, project: aut._id, key: 'AUT-2', title: 'Search page', status: 'To Do', assignee: a._id },
    { ...base, project: aut._id, key: 'AUT-3', title: 'Login copy', status: 'In Progress', assignee: b._id, labels: ['bug'] },
    { ...base, project: web._id, key: 'WEB-1', title: 'Login banner', status: 'To Do' },
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function keys(jql: string): Promise<string[]> {
  const res = await findByJql({ jql, userId: me, limit: 100 });
  return (res.data as Array<{ key: string }>).map((i) => i.key).sort();
}

describe('JQL search (AUT-79)', () => {
  it('status != Done leaves out Done issues', async () => {
    expect(await keys('project = AUT AND status != Done')).toEqual(['AUT-2', 'AUT-3']);
    expect(await keys('status not in (Done, "In Progress")')).toEqual(['AUT-2', 'WEB-1']);
  });

  it('project != KEY resolves the key', async () => {
    expect(await keys('project != AUT')).toEqual(['WEB-1']);
  });

  it('assignee = me works inside AND, and assignee != id excludes that person', async () => {
    expect(await keys('project = AUT AND assignee = me')).toEqual(['AUT-1', 'AUT-2']);
    expect(await keys(`project = AUT AND assignee != ${other}`)).toEqual(['AUT-1', 'AUT-2']);
    expect(await keys('assignee is empty')).toEqual(['WEB-1']);
  });

  it('labels != excludes issues carrying the label', async () => {
    expect(await keys('project = AUT AND labels != bug')).toEqual(['AUT-2']);
  });

  it('text search still works next to a project key', async () => {
    expect(await keys('project = AUT AND text ~ login')).toEqual(['AUT-1', 'AUT-3']);
  });

  it('project key plus text search returns the matches, not a 500 (AUT-80)', async () => {
    expect(await keys('project = AUT AND text ~ "login"')).toEqual(['AUT-1', 'AUT-3']);
    expect(await keys('project in (AUT, WEB) AND text ~ banner')).toEqual(['WEB-1']);
  });

  it('the project rewrite keeps RegExps, Dates and ids as they are (AUT-80)', async () => {
    const projects = await Project.find().select('_id key').lean();
    const aut = projects.find((p) => p.key === 'AUT')!._id;
    const since = new Date('2026-01-01T00:00:00Z');
    const id = new mongoose.Types.ObjectId();
    const out = await resolveJqlProjects(
      { $and: [{ project: 'AUT' }, { title: /login/i }, { createdAt: { $gte: since } }, { assignee: id }] },
      projects.map((p) => p._id)
    );
    const parts = (out as { $and: Array<Record<string, any>> }).$and;
    expect(String(parts[0].project)).toBe(String(aut));
    expect(parts[1].title).toBeInstanceOf(RegExp);
    expect(parts[1].title.source).toBe('login');
    expect(parts[2].createdAt.$gte).toBeInstanceOf(Date);
    expect(parts[2].createdAt.$gte.getTime()).toBe(since.getTime());
    expect(parts[3].assignee).toBe(id);
  });

  it('an unsupported operator is a 400', async () => {
    await expect(findByJql({ jql: 'created > 2026-01-01', userId: me })).rejects.toMatchObject({ statusCode: 400 });
  });
});
