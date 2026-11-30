import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ServiceTicket } from './models/serviceTicket.model';
import { ServiceSettings, finalizeNewTicket, normalizeSupportLevels, updateServiceSettings } from './desk.service';
import { autoEscalate, escalateDefect, escalateTicket, listSupportTeams } from './escalation.service';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../webhooks/workspaceEvents', () => ({ emitWorkspaceEvent: jest.fn(), emitIssueEvent: jest.fn() }));
jest.setTimeout(120_000);

const id = () => new mongoose.Types.ObjectId();
const org = String(id());
const agent = { id: String(id()), name: 'Ana Agent' };
const l1a = String(id());
const l2a = String(id());
const l2b = String(id());
const l3a = String(id());
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await Promise.all([ServiceTicket.init(), ServiceSettings.init(), ResourceTeam.init(), Issue.init()]);
  const [t1, t2, t3] = await ResourceTeam.create([
    { taskflowOrganizationId: org, name: 'Front line', memberIds: [l1a] },
    { taskflowOrganizationId: org, name: 'Product support', memberIds: [l2a, l2b], leadId: l2a },
    { taskflowOrganizationId: org, name: 'Engineering', memberIds: [l3a] },
  ]);
  await updateServiceSettings(org, {
    escalation: {
      levels: [
        { key: 'L1', name: 'First line', teamIds: [String(t1._id)], autoBeforeBreachMinutes: 30 },
        { key: 'L2', name: 'Second line', teamIds: [String(t2._id)], autoBeforeBreachMinutes: 60 },
        { key: 'L3', name: 'Engineering', teamIds: [String(t3._id)], autoBeforeBreachMinutes: null },
      ],
    },
  });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const newTicket = async (extra: Record<string, unknown> = {}) => {
  const t = await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'Login broken', priority: 'high', ...extra });
  await finalizeNewTicket(String(t._id));
  return String(t._id);
};
const get = (ticketId: string) => ServiceTicket.findById(ticketId).lean();

describe('support level settings', () => {
  it('validates codes, duplicates and the auto window', () => {
    expect(() => normalizeSupportLevels([{ name: 'No code' }])).toThrow('short code');
    expect(() => normalizeSupportLevels([{ key: 'L1' }, { key: 'l1' }])).toThrow('used twice');
    expect(() => normalizeSupportLevels([{ key: 'L1', autoBeforeBreachMinutes: -5 }])).toThrow('between 0');
    expect(normalizeSupportLevels([{ key: 'L1', autoBeforeBreachMinutes: '' }])[0]).toEqual({ key: 'L1', name: 'L1', teamIds: [], autoBeforeBreachMinutes: null });
  });
  it('refuses a team from another workspace and lists workspace teams', async () => {
    const other = await ResourceTeam.create({ taskflowOrganizationId: id(), name: 'Elsewhere' });
    await expect(updateServiceSettings(org, { escalation: { levels: [{ key: 'L1', teamIds: [String(other._id)] }] } })).rejects.toThrow('not in this workspace');
    expect((await listSupportTeams(org)).map((t) => t.name)).toEqual(['Engineering', 'Front line', 'Product support']);
  });
  it('starts new tickets at the first level', async () => {
    expect((await get(await newTicket()))?.supportLevel).toBe('L1');
  });
});

describe('manual escalation', () => {
  it('moves to the next level, assigns the least busy member and records history', async () => {
    await ServiceTicket.create({ taskflowOrganizationId: org, subject: 'busy', assigneeId: l2a, status: 'open' });
    const tid = await newTicket({ assigneeId: l1a });
    await escalateTicket(org, tid, { reason: 'Needs product knowledge' }, agent);
    const t = await get(tid);
    expect(t?.supportLevel).toBe('L2');
    expect(String(t?.assigneeId)).toBe(l2b);
    expect(t?.escalations).toHaveLength(1);
    expect(t?.escalations[0]).toMatchObject({ kind: 'manual', fromLevel: 'L1', toLevel: 'L2', reason: 'Needs product knowledge', byName: 'Ana Agent' });
    expect(String(t?.escalations[0].fromAssigneeId)).toBe(l1a);
    expect(t?.comments.at(-1)).toMatchObject({ internal: true });
  });
  it('can hand back to a lower level, needs a reason, and stops at the top', async () => {
    const tid = await newTicket();
    await expect(escalateTicket(org, tid, { reason: ' ' }, agent)).rejects.toThrow('why');
    await escalateTicket(org, tid, { toLevel: 'L3', reason: 'Outage' }, agent);
    await expect(escalateTicket(org, tid, { reason: 'More' }, agent)).rejects.toThrow('highest support level');
    await escalateTicket(org, tid, { toLevel: 'L1', reason: 'Fixed upstream, customer follow-up' }, agent);
    const t = await get(tid);
    expect(t?.supportLevel).toBe('L1');
    expect(t?.escalations.map((e) => `${e.fromLevel}>${e.toLevel}`)).toEqual(['L1>L3', 'L3>L1']);
  });
  it('refuses closed tickets, other workspaces and workspaces without levels', async () => {
    const tid = await newTicket({ status: 'closed' });
    await expect(escalateTicket(org, tid, { reason: 'x' }, agent)).rejects.toThrow('closed');
    const open = await newTicket();
    await expect(escalateTicket(String(id()), open, { reason: 'x' }, agent)).rejects.toThrow('not set up');
  });
});

describe('automatic escalation before an SLA breach', () => {
  it('escalates one level per SLA clock, once', async () => {
    const now = new Date('2026-11-30T10:00:00Z');
    const tid = await newTicket();
    await ServiceTicket.updateOne({ _id: tid }, { $set: { firstResponseDueAt: new Date('2026-11-30T10:20:00Z'), resolutionDueAt: new Date('2026-11-30T18:00:00Z') } });

    expect(await autoEscalate(now)).toBe(1); // response due in 20 min, L1 window is 30
    let t = await get(tid);
    expect(t?.supportLevel).toBe('L2');
    expect(t?.escalations[0]).toMatchObject({ kind: 'auto', trigger: 'sla_response', fromLevel: 'L1', toLevel: 'L2' });

    // Same response clock is inside L2's 60 min window too, but it already escalated the ticket.
    expect(await autoEscalate(now)).toBe(0);

    // The resolution clock gets close: L2 → L3. L3 never escalates automatically.
    const later = new Date('2026-11-30T17:30:00Z');
    expect(await autoEscalate(later)).toBe(1);
    t = await get(tid);
    expect(t?.supportLevel).toBe('L3');
    expect(t?.escalations.map((e) => e.trigger)).toEqual(['sla_response', 'sla_resolution']);
    expect(await autoEscalate(new Date('2026-11-30T19:00:00Z'))).toBe(0);
  });
  it('ignores responded, resolved and far-off tickets, and levels without an auto window', async () => {
    const now = new Date('2026-11-30T10:00:00Z');
    const responded = await newTicket();
    await ServiceTicket.updateOne({ _id: responded }, { $set: { firstRespondedAt: now, firstResponseDueAt: now, resolutionDueAt: new Date('2026-12-02T00:00:00Z') } });
    const resolved = await newTicket({ status: 'resolved' });
    await ServiceTicket.updateOne({ _id: resolved }, { $set: { resolutionDueAt: now } });
    const l3 = await newTicket({ supportLevel: 'L3' });
    await ServiceTicket.updateOne({ _id: l3 }, { $set: { supportLevel: 'L3', resolutionDueAt: now } });
    expect(await autoEscalate(now)).toBe(0);
  });
  it('a new due time after a priority change can escalate again', async () => {
    const now = new Date('2026-11-30T10:00:00Z');
    const tid = await newTicket();
    await ServiceTicket.updateOne({ _id: tid }, { $set: { resolutionDueAt: new Date('2026-11-30T10:10:00Z') } });
    expect(await autoEscalate(now)).toBe(1);
    await escalateTicket(org, tid, { toLevel: 'L1', reason: 'Back to first line' }, agent);
    expect(await autoEscalate(now)).toBe(0);
    await ServiceTicket.updateOne({ _id: tid }, { $set: { resolutionDueAt: new Date('2026-11-30T10:05:00Z') } });
    expect(await autoEscalate(now)).toBe(1);
  });
});

describe('defect escalation', () => {
  let projectId = '';
  beforeEach(async () => {
    const p = await Project.create({ name: 'Portal', key: 'POR', lead: agent.id, taskflowOrganizationId: org });
    projectId = String(p._id);
  });
  it('creates a Bug in the project, links both ways and records it', async () => {
    const tid = await newTicket({ projectId, description: 'Cannot sign in' });
    const r = await escalateDefect(org, tid, { reason: 'Reproduced on staging' }, agent);
    expect(r.issueKey).toBe('POR-1');
    const issue = await Issue.findById(r.issueId).lean();
    expect(issue).toMatchObject({ type: 'Bug', title: 'Login broken' });
    expect(String(issue?.linkedServiceTicketId)).toBe(tid);
    const t = await get(tid);
    expect(String(t?.linkedIssueId)).toBe(r.issueId);
    expect(t?.workClassification).toBe('fix');
    expect(t?.escalations.at(-1)).toMatchObject({ kind: 'defect', issueKey: 'POR-1', fromLevel: 'L1', reason: 'Reproduced on staging' });
    await expect(escalateDefect(org, tid, {}, agent)).rejects.toThrow('already linked to POR-1');
  });
  it('links an existing issue of the project, never one from another project', async () => {
    const existing = await Issue.create({ title: 'SSO bug', key: 'POR-9', reporter: agent.id, project: projectId, type: 'Bug' });
    const tid = await newTicket();
    await expect(escalateDefect(org, tid, { issueKey: 'POR-9' }, agent)).rejects.toThrow('Choose the project');
    await expect(escalateDefect(org, tid, { projectId, issueKey: 'ZZZ-1' }, agent)).rejects.toThrow('not an issue in this project');
    const r = await escalateDefect(org, tid, { projectId, issueKey: 'por-9' }, agent);
    expect(r.issueId).toBe(String(existing._id));
    expect(String((await get(tid))?.projectId)).toBe(projectId);
  });
  it('refuses a project from another workspace', async () => {
    const other = await Project.create({ name: 'X', key: 'XX', lead: agent.id, taskflowOrganizationId: id() });
    const tid = await newTicket();
    await expect(escalateDefect(org, tid, { projectId: String(other._id) }, agent)).rejects.toThrow('Project not found');
  });
});
