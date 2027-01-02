/**
 * Issue templates per type and recurring issues (AUT-129), over HTTP and MCP.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.PA_API_URL = 'off';
process.env.PA_DEFAULT_ORG_ID = '';

import app from '../../../app';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { Issue } from '../issue.model';
import { RecurringIssue } from './recurringIssue.model';
import { runDueSeries } from './recurringIssues.service';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { createToken } from '../../apiTokens/apiToken.service';
import { createDefaultDesignations } from '../../projects/projectDesignation.service';
import { ensureUserIsDefaultProjectMember } from '../../projects/projectInvitations.service';
import { ALL_PROJECT_PERMISSIONS } from '../../../shared/constants/permissions';

jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
const t: Record<string, string> = {};
const id: Record<string, string> = {};

type Json = { success?: boolean; message?: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
async function req(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${t[who]}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

async function mcp(who: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${t[who]}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result?: { content: Array<{ text: string }>; isError?: boolean } };
  const text = body.result?.content?.[0]?.text ?? '';
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text.startsWith('{') || text.startsWith('[') ? text : 'null'), text };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_LOOPBACK_URL = `${base}/api`;
  const [ana, ben] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  await OrganizationMember.create([ana, ben].map((u) => ({ organization: org._id, user: u._id, role: 'org_member', status: 'active' })));
  const p = await Project.create({
    name: 'Ops',
    key: 'OPS',
    lead: ana._id,
    taskflowOrganizationId: org._id,
    customFields: [{ id: 'cf-env', key: 'env', label: 'Environment', fieldType: 'text', required: false, order: 0 }],
  });
  await createDefaultDesignations(String(p._id));
  for (const u of [ana, ben]) await ensureUserIsDefaultProjectMember(String(p._id), String(u._id));
  await ProjectMember.updateOne({ project: p._id, user: ana._id }, { $set: { permissions: [...ALL_PROJECT_PERMISSIONS] } });
  Object.assign(id, { project: String(p._id), ana: String(ana._id), ben: String(ben._id) });
  t.ana = (await createToken(String(ana._id), String(org._id), { name: 'a' })).token;
  t.ben = (await createToken(String(ben._id), String(org._id), { name: 'b' })).token;
});

afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('issue templates (AUT-129)', () => {
  it('pre-fills new issues from the default template for the type, a named one, or none', async () => {
    const bug = await req('ana', 'POST', `/projects/${id.project}/issue-templates`, {
      name: 'Bug report',
      issueType: 'Bug',
      isDefault: true,
      description: '## Steps to reproduce\n\n## Expected\n\n## Actual',
      checklist: ['Reproduced', 'Root cause noted'],
      labels: ['triage'],
      priority: 'High',
      customFieldValues: { env: 'production' },
    });
    expect(bug.status).toBe(201);
    expect((await req('ana', 'POST', `/projects/${id.project}/issue-templates`, { name: 'Release', issueType: 'Task', description: 'Release steps', timeEstimateMinutes: 120, storyPoints: 2 })).status).toBe(201);
    // Members can't change templates, but can list them.
    expect((await req('ben', 'POST', `/projects/${id.project}/issue-templates`, { name: 'Mine' })).status).toBe(403);
    expect((await req('ben', 'GET', `/projects/${id.project}/issue-templates`)).body.data).toHaveLength(2);
    expect((await req('ana', 'POST', `/projects/${id.project}/issue-templates`, { name: 'Bug report' })).status).toBe(409);
    expect((await req('ana', 'POST', `/projects/${id.project}/issue-templates`, { name: 'X', issueType: 'Spaceship' })).status).toBe(400);
    expect((await req('ana', 'POST', `/projects/${id.project}/issue-templates`, { name: 'Y', customFieldValues: { nope: 1 } })).status).toBe(400);

    const filled = await req('ben', 'POST', '/issues', { project: id.project, title: 'Login fails', type: 'Bug', labels: ['web'] });
    expect(filled.status).toBe(201);
    const a = await Issue.findById(filled.body.data._id).lean();
    expect(a).toMatchObject({ priority: 'High', description: expect.stringContaining('Steps to reproduce'), labels: ['web', 'triage'] });
    expect(a!.checklist.map((c) => c.text)).toEqual(['Reproduced', 'Root cause noted']);
    expect((a!.customFieldValues as Record<string, unknown>).env).toBe('production');

    // What the request gives wins; "none" skips the default.
    const own = await req('ben', 'POST', '/issues', { project: id.project, title: 'Typo', type: 'Bug', priority: 'Low', description: 'Just a typo' });
    expect(await Issue.findById(own.body.data._id).lean()).toMatchObject({ priority: 'Low', description: 'Just a typo' });
    const none = await req('ben', 'POST', '/issues', { project: id.project, title: 'Bare', type: 'Bug', template: 'none' });
    expect((await Issue.findById(none.body.data._id).lean())?.checklist).toHaveLength(0);

    // A named template, by name; a template for another type is refused.
    const named = await req('ben', 'POST', '/issues', { project: id.project, title: 'Ship 2.0', template: 'Release' });
    expect(await Issue.findById(named.body.data._id).lean()).toMatchObject({ type: 'Task', description: 'Release steps', timeEstimateMinutes: 120, storyPoints: 2 });
    expect((await req('ben', 'POST', '/issues', { project: id.project, title: 'Bad', type: 'Task', template: 'Bug report' })).status).toBe(400);
    expect((await req('ben', 'POST', '/issues', { project: id.project, title: 'Bad', template: 'Missing' })).status).toBe(400);

    // Only one default per type.
    const second = await req('ana', 'POST', `/projects/${id.project}/issue-templates`, { name: 'Bug, short', issueType: 'Bug', isDefault: true });
    const list = (await req('ana', 'GET', `/projects/${id.project}/issue-templates`)).body.data as Array<{ name: string; isDefault: boolean }>;
    expect(list.filter((x) => x.isDefault).map((x) => x.name)).toEqual(['Bug, short']);
    expect((await req('ana', 'DELETE', `/projects/${id.project}/issue-templates/${second.body.data._id}`)).status).toBe(200);
    expect((await req('ana', 'PATCH', `/projects/${id.project}/issue-templates/${bug.body.data._id}`, { isDefault: true, title: 'Bug: ' })).status).toBe(200);

    // MCP create uses the type's default and can name one.
    const viaMcp = await mcp('ben', 'create_issue', { project: 'OPS', title: 'From Claude', type: 'Bug' });
    expect(viaMcp.isError).toBe(false);
    const made = await Issue.findOne({ title: 'From Claude' }).lean();
    expect(made?.labels).toContain('triage');
    const listed = await mcp('ben', 'list_issue_templates', { project: 'OPS' });
    expect(listed.data.map((x: { name: string }) => x.name)).toEqual(expect.arrayContaining(['Bug report', 'Release']));
  });
});

describe('recurring issues (AUT-129)', () => {
  it('makes an issue each time the rule fires, linked to the series, with the due date offset', async () => {
    const created = await req('ana', 'POST', `/projects/${id.project}/recurring-issues`, {
      fields: { title: 'Weekly client report {date}', type: 'Task', assignee: id.ben, labels: ['report'], checklist: ['Collect numbers', 'Send'] },
      dueOffsetDays: 2,
      rule: { frequency: 'weekly', weekdays: [1], time: '09:00', timeZone: 'Asia/Kolkata' },
      startDate: '2049-02-25',
      endDate: '2049-03-16',
    });
    expect([created.status, created.body.message]).toEqual([201, undefined]);
    const s = created.body.data;
    // Monday 1 March, 09:00 in Kolkata. The dates are years ahead, as 1 March is a Monday in 2049 too, so the series
    // is never in the past on the day the tests run (AUT-420).
    expect(s.nextRunAt).toBe('2049-03-01T03:30:00.000Z');
    expect(s.upcoming).toEqual(['2049-03-01T03:30:00.000Z', '2049-03-08T03:30:00.000Z', '2049-03-15T03:30:00.000Z']);

    expect(await runDueSeries(new Date('2049-03-01T03:00:00Z'))).toBe(0);
    expect(await runDueSeries(new Date('2049-03-01T03:31:00Z'))).toBe(1);
    // Running again in the same minute makes nothing more.
    expect(await runDueSeries(new Date('2049-03-01T03:32:00Z'))).toBe(0);
    const issue = await Issue.findOne({ recurrence: s._id }).lean();
    expect(issue).toMatchObject({ title: 'Weekly client report 2049-03-01', labels: ['report'] });
    expect(String(issue!.assignee)).toBe(id.ben);
    expect(issue!.dueDate?.toISOString().slice(0, 10)).toBe('2049-03-03');
    expect(issue!.checklist.map((c) => c.text)).toEqual(['Collect numbers', 'Send']);

    // Pause, resume (runs missed while paused are not made), stop; each is logged.
    expect((await req('ben', 'POST', `/projects/${id.project}/recurring-issues/${s._id}/pause`, { note: 'Client on holiday' })).status).toBe(200);
    expect(await runDueSeries(new Date('2049-03-08T04:00:00Z'))).toBe(0);
    const resumed = await req('ana', 'POST', `/projects/${id.project}/recurring-issues/${s._id}/resume`);
    expect(resumed.body.data.status).toBe('active');
    expect(new Date(resumed.body.data.nextRunAt).getTime()).toBeGreaterThan(Date.now() - 1000 * 86_400_000);
    await RecurringIssue.updateOne({ _id: s._id }, { $set: { nextRunAt: new Date('2049-03-15T03:30:00Z') } });
    expect(await runDueSeries(new Date('2049-03-15T03:31:00Z'))).toBe(1);
    const after = (await req('ana', 'GET', `/projects/${id.project}/recurring-issues`)).body.data[0];
    // The 15th was the last Monday before the end date.
    expect(after).toMatchObject({ status: 'ended', nextRunAt: null, createdCount: 2 });
    expect(after.history.map((h: { action: string }) => h.action)).toEqual(['ended', 'issue_created', 'resumed', 'paused', 'issue_created', 'created']);
    expect(after.history.find((h: { action: string }) => h.action === 'paused').note).toBe('Client on holiday');
    expect((await req('ana', 'POST', `/projects/${id.project}/recurring-issues/${s._id}/stop`)).body.data.status).toBe('stopped');
    expect((await req('ana', 'POST', `/projects/${id.project}/recurring-issues/${s._id}/resume`)).status).toBe(409);
    await flushAuditLogs();
    expect(await AuditLog.countDocuments({ resourceType: 'recurring_issue', resourceId: s._id })).toBe(4);
  });

  it('uses a cron rule and a template, and pauses itself when the person who set it up leaves', async () => {
    const s = (
      await req('ana', 'POST', `/projects/${id.project}/recurring-issues`, {
        fields: { title: 'Patch servers', type: 'Bug', template: 'Bug report' },
        rule: { frequency: 'cron', cron: '0 6 1 * *', timeZone: 'UTC' },
        // A start date well ahead of today, so the first run is always this one.
        startDate: '2031-01-01',
      })
    ).body.data;
    expect(s.nextRunAt).toBe('2031-01-01T06:00:00.000Z');
    expect(await runDueSeries(new Date('2031-01-01T06:00:30Z'))).toBe(1);
    const issue = await Issue.findOne({ recurrence: s._id }).lean();
    expect(issue?.labels).toContain('triage');
    expect(issue?.description).toContain('Steps to reproduce');

    await ProjectMember.deleteOne({ project: id.project, user: id.ana });
    await RecurringIssue.updateOne({ _id: s._id }, { $set: { nextRunAt: new Date('2031-02-01T06:00:00Z') } });
    expect(await runDueSeries(new Date('2031-02-01T06:01:00Z'))).toBe(0);
    const paused = await RecurringIssue.findById(s._id).lean();
    expect(paused?.status).toBe('paused');
    expect(paused?.history[paused.history.length - 1]).toMatchObject({ action: 'paused', note: expect.stringMatching(/no longer in the project/) });
    await ProjectMember.create({ project: id.project, user: id.ana, permissions: [...ALL_PROJECT_PERMISSIONS] });
  });

  it('checks the rule, the fields and the permission', async () => {
    const path = `/projects/${id.project}/recurring-issues`;
    expect((await req('ana', 'POST', path, { fields: { title: 'x' }, rule: { frequency: 'cron', cron: 'bad' } })).status).toBe(400);
    expect((await req('ana', 'POST', path, { fields: { title: 'x' }, rule: { frequency: 'daily', time: '25:00' } })).status).toBe(400);
    expect((await req('ana', 'POST', path, { fields: { title: 'x', type: 'Spaceship' }, rule: { frequency: 'daily' } })).status).toBe(400);
    expect((await req('ana', 'POST', path, { fields: { title: 'x', assignee: new mongoose.Types.ObjectId().toString() }, rule: { frequency: 'daily' } })).status).toBe(400);
    expect((await req('ana', 'POST', path, { fields: { title: 'x' }, rule: { frequency: 'daily' }, startDate: '2027-02-10', endDate: '2027-02-01' })).status).toBe(400);
    expect((await req('ana', 'POST', path, { fields: { title: 'x' }, rule: { frequency: 'monthly', monthDay: 30, time: '09:00' }, startDate: '2027-02-01', endDate: '2027-02-20' })).status).toBe(400);
    expect((await req('ana', 'POST', path, { rule: { frequency: 'daily' } })).status).toBe(400);
  });
});
