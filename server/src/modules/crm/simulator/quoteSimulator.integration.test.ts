import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { crmRoutes } from '../crm.routes';
import { approvalsRoutes } from '../../approvals/approvals.routes';
import { resourcesRoutes } from '../../resources/resources.routes';
import { errorHandler } from '../../../middleware/errorHandler';
import { Role } from '../../roles/role.model';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { createToken } from '../../apiTokens/apiToken.service';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../../hrms/models/hrmsLeaveRequest.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { Project } from '../../projects/project.model';
import { ResourceProfile } from '../../resources/models/resourceProfile.model';
import { ResourceAllocation } from '../../resources/models/resourceAllocation.model';
import { CrmQuote } from '../models/crmQuote.model';
import { CrmDeal } from '../models/crmDeal.model';
import { ensureDefaultPipeline } from '../pipelines/pipelines.service';
import { createQuote } from '../quotes/quotes.service';
import { moveReservationsToProject, expireReservations } from './reservations';
import { clearSimulatorCache } from './quoteSimulator';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';

jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const QUOTE = [T.CRM.QUOTE.LIST, T.CRM.QUOTE.READ, T.CRM.QUOTE.CREATE, T.CRM.QUOTE.UPDATE, T.CRM.QUOTE.DELETE, T.CRM.DEAL.UPDATE, T.CRM.DEAL.LIST, T.CRM.SCOPE.ALL];

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgId = '';
let dealId = '';
let projectId = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

const oid = (s: string) => new mongoose.Types.ObjectId(s);
const utcDay = (n: number) => new Date(new Date(new Date().toISOString().slice(0, 10)).getTime() + n * 86_400_000);
const key = (d: Date) => d.toISOString().slice(0, 10);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/crm', crmRoutes);
  app.use('/api/approvals', approvalsRoutes);
  app.use('/api/resources', resourcesRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  // Alerts and automations after a win are not awaited by the request.
  await new Promise((r) => setTimeout(r, 400));
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function person(name: string, permissions: string[], hr?: { skills: string[]; rate?: number; designation?: string }) {
  const role = await Role.create({ name: `${name} role`, permissions });
  const u = await User.create({ name, email: `${name}@demo.test`, password: 'x'.repeat(20), mustChangePassword: false, roleId: role._id });
  ids[name] = String(u._id);
  await OrganizationMember.create({ organization: orgId, user: u._id, role: 'org_member', status: 'active' });
  if (permissions.length) tokens[name] = (await createToken(ids[name], orgId, { name: 't' })).token;
  if (hr) {
    await HrmsEmployee.create({ taskflowOrganizationId: orgId, userId: u._id, name, email: `${name}@demo.test`, employeeCode: name, joinedDate: new Date('2024-01-01'), status: 'active', designation: hr.designation, hourlyCostRate: hr.rate, currency: 'USD' });
    await ResourceProfile.create({ taskflowOrganizationId: orgId, userId: u._id, skills: hr.skills, capacityHoursPerWeek: 40 });
  }
}

/**
 * sally sells (no cost rights). fay also sees hourly cost. rex may reserve. mia may approve low margins. adam: CRM settings.
 * Developers: ann (React, 50/h, free), ben (React, 40/h, fully booked for 30 days), dan (React, 70/h, on leave for 14 days), cat (QA, 30/h).
 */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), OrganizationMember.syncIndexes()]);
  clearSimulatorCache();
  (notifyUser as jest.Mock).mockClear();
  for (const k of Object.keys(tokens)) delete tokens[k];
  const org = await Organization.create({ name: 'Demo', slug: 'demo', createdBy: new mongoose.Types.ObjectId() });
  orgId = String(org._id);
  await person('sally', QUOTE);
  await person('fay', [...QUOTE, T.HR.COST_RATE.MANAGE]);
  await person('rex', [...QUOTE, T.CRM.QUOTE.RESERVE_TEAM, T.RESOURCES.ALLOCATION.READ]);
  await person('mia', [T.CRM.QUOTE.READ, T.CRM.QUOTE.APPROVE_MARGIN]);
  await person('adam', [T.CRM.SETTINGS.MANAGE]);
  await person('ann', [], { skills: ['React'], rate: 50 });
  await person('ben', [], { skills: ['react'], rate: 40 });
  await person('dan', [], { skills: ['React'], rate: 70 });
  await person('cat', [], { skills: [], rate: 30, designation: 'QA engineer' });
  const project = await Project.create({ name: 'Other', key: 'OTH', lead: ids.sally, taskflowOrganizationId: orgId });
  projectId = String(project._id);
  await ResourceAllocation.create({ taskflowOrganizationId: orgId, userId: ids.ben, projectId, percent: 100, startDate: utcDay(-5), endDate: utcDay(30) });
  const dan = await HrmsEmployee.findOne({ userId: ids.dan });
  await HrmsLeaveRequest.create({ taskflowOrganizationId: orgId, employeeId: dan!._id, leaveType: 'annual', type: 'annual', startDate: utcDay(0), endDate: utcDay(14), days: 10, status: 'approved' } as never);
  const customer = await CustomerOrg.create({ name: 'Northwind', slug: 'northwind', contactEmail: 'n@demo.test', taskflowOrganizationId: orgId, createdBy: ids.sally });
  const pipeline = (await ensureDefaultPipeline(orgId)) as unknown as { _id: unknown; stages: Array<{ _id: unknown }> };
  const deal = await CrmDeal.create({ taskflowOrganizationId: orgId, title: 'Northwind shop', value: 8000, currency: 'USD', pipelineId: pipeline._id, stageId: pipeline.stages[0]._id, ownerId: ids.sally, customerOrgId: customer._id });
  dealId = String(deal._id);
});

const LINES = [
  { description: 'Shop front', skill: 'React', billingType: 'hourly', quantity: 80, unitPrice: 100 },
  { description: 'Testing', skill: 'qa', hours: 20, billingType: 'fixed', quantity: 1, unitPrice: 1500 },
];
const sim = (who: string, extra: Record<string, unknown> = {}) => call(who, 'POST', '/crm/quotes/simulate', { currency: 'USD', lineItems: LINES, ...extra });
const quote = async (lines: unknown[] = LINES, extra: Record<string, unknown> = {}) =>
  String((await createQuote(orgId, { dealId, title: 'Northwind shop', currency: 'USD', issueDate: key(utcDay(0)), lineItems: lines, ...extra }, ids.sally))._id);
const bookings = () => ResourceAllocation.find({ quoteId: { $ne: null } }).lean();

describe('simulating', () => {
  test('shows the team, the dates and the margin', async () => {
    const r = await sim('fay');
    expect(r.status).toBe(200);
    const d = r.body.data;
    const [shop, qa] = d.lines;
    // ben is booked and dan on leave: ann finishes first. cat matches by job title.
    expect(shop.team).toEqual([{ userId: ids.ann, name: 'ann', hours: 80, hourlyCost: 50 }]);
    expect(qa.team.map((t: any) => t.name)).toEqual(['cat']);
    expect(shop).toMatchObject({ price: 8000, cost: 4000, marginPercent: 50, band: 'good', issue: null });
    expect(qa).toMatchObject({ hours: 20, price: 1500, cost: 600, marginPercent: 60 });
    expect(d.totals).toMatchObject({ price: 9500, hours: 100, cost: 4600, margin: 4900, marginPercent: 51.6, uncostedLines: 0 });
    // 80 hours at 8 a day: ten working days, never starting today.
    expect(d.start > key(utcDay(0))).toBe(true);
    const span = (new Date(shop.end).getTime() - new Date(shop.start).getTime()) / 86_400_000;
    expect(span).toBeGreaterThanOrEqual(11);
    expect(span).toBeLessThanOrEqual(13);
    expect(d.end).toBe(shop.end);
    const finish = Object.fromEntries(shop.candidates.map((c: any) => [c.name, c.finish]));
    expect(finish.ann < finish.dan && finish.dan < finish.ben).toBe(true);
  });

  test('the sliders move the dates and the margin', async () => {
    const now = (await sim('fay')).body.data;
    const later = (await sim('fay', { delayWeeks: 2 })).body.data;
    expect((new Date(later.start).getTime() - new Date(now.start).getTime()) / 86_400_000).toBeGreaterThanOrEqual(12);
    const off = (await sim('fay', { extraDiscountPercent: 10 })).body.data;
    expect(off.totals).toMatchObject({ price: 8550, cost: 4600, marginPercent: 46.2 });
    await call('adam', 'PUT', '/crm/simulator-settings', { contractorHourlyCost: 90 });
    const helped = (await sim('fay', { contractors: 1 })).body.data;
    expect(helped.end < now.end).toBe(true);
    expect(helped.contractorHours).toBeGreaterThan(0);
    expect(helped.totals.cost).toBeGreaterThan(4600);
    // Two people on the line share it.
    const shared = (await sim('fay', { team: [{ line: 0, userIds: [ids.ann, ids.cat] }] })).body.data;
    expect(shared.lines[0].team).toHaveLength(2);
    expect(shared.lines[0].end < now.lines[0].end).toBe(true);
  });

  test('explains why lines fail and the margin is unknown, and lists everyone to pick from (AUT-377)', async () => {
    // ben alone, fully booked: a big React line can't be finished, and the panel says what fills his time.
    await ResourceAllocation.create({ taskflowOrganizationId: orgId, userId: ids.ben, projectId: new mongoose.Types.ObjectId(), percent: 100, startDate: utcDay(-5), notes: 'Seeded from commercial handoff' });
    const d = (await sim('fay', { lineItems: [{ description: 'Huge', skill: 'React', hours: 5000, billingType: 'fixed', quantity: 1, unitPrice: 1000 }], team: [{ line: 0, userIds: [ids.ben] }] })).body.data;
    expect(d.lines[0].issue).toBe('too_long');
    const ben = d.busy.find((b: any) => b.userId === ids.ben);
    expect(ben.bookedPercent).toBe(200);
    // A booking whose project is gone shows its note.
    expect(ben.bookings.map((b: any) => b.label).sort()).toEqual(['Other (OTH)', 'Seeded from commercial handoff']);
    // Everyone who can be picked, for one person across many lines.
    expect(d.people.map((x: any) => x.name)).toEqual(expect.arrayContaining(['ann', 'ben', 'cat', 'dan']));
    expect(d.nobodyHasSkills).toBe(false);

    // Margin unknown says why: here nobody on the plan has an hourly cost.
    await HrmsEmployee.updateMany({}, { $unset: { hourlyCostRate: 1 } });
    clearSimulatorCache();
    const m = (await sim('fay')).body.data;
    expect(m.totals.band).toBe('unknown');
    expect(m.marginMissing).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'no_hourly_cost', names: expect.arrayContaining(['ann']) })]));
    // Someone who may not see costs is told averages need at least three people with a cost.
    expect((await sim('sally')).body.data.marginMissing).toEqual([expect.objectContaining({ code: 'too_few_costs', count: 3 })]);

    // When nobody has any skills, the panel can say that once.
    await ResourceProfile.updateMany({}, { $set: { skills: [] } });
    clearSimulatorCache();
    expect((await sim('fay')).body.data.nobodyHasSkills).toBe(true);
  });

  test('says what is missing instead of guessing', async () => {
    const lines = [
      { description: 'Fixed', billingType: 'fixed', quantity: 1, unitPrice: 100 },
      { description: 'No skill', billingType: 'hourly', quantity: 8, unitPrice: 100 },
      { description: 'Cobol', skill: 'Cobol', billingType: 'hourly', quantity: 8, unitPrice: 100 },
      { description: 'Huge', skill: 'QA', billingType: 'hourly', quantity: 5000, unitPrice: 100 },
    ];
    const d = (await sim('fay', { lineItems: lines })).body.data;
    expect(d.lines.map((l: any) => l.issue)).toEqual(['no_hours', 'no_skill', 'nobody', 'too_long']);
    expect(d.end).toBeNull();
    expect(d.totals.uncostedLines).toBe(3);
  });

  test('without cost rights nobody sees rates or costs, and the colour does not depend on who is picked', async () => {
    await call('adam', 'PUT', '/crm/simulator-settings', { contractorHourlyCost: 90 });
    const r = await sim('sally', { contractors: 1 });
    expect((await sim('sally')).body.data.totals.band).toBe('good');
    expect(r.body.data.totals.band).toBe('near');
    const text = JSON.stringify(r.body);
    for (const word of ['hourlyCost', '"cost"', '"margin"', '"marginPercent"']) expect(text).not.toContain(word);
    expect((await call('sally', 'GET', '/crm/simulator-settings')).body.data).not.toHaveProperty('contractorHourlyCost');
    expect((await call('fay', 'GET', '/crm/simulator-settings')).body.data.contractorHourlyCost).toBe(90);

    // Whatever the price, picking ann (50) or dan (70) gives the same colour.
    for (const unitPrice of [55, 65, 75, 85, 95]) {
      const bands = await Promise.all(
        ['ann', 'dan'].map(async (n) => (await sim('sally', { lineItems: [{ ...LINES[0], unitPrice }], team: [{ line: 0, userIds: [ids[n]] }] })).body.data.lines[0].band)
      );
      expect(bands[0]).toBe(bands[1]);
    }
    // Too few people with a cost to hide one of them in an average: no colour at all.
    await HrmsEmployee.updateMany({ userId: { $in: [oid(ids.ben), oid(ids.dan)] } }, { $unset: { hourlyCostRate: 1 } });
    expect((await sim('sally')).body.data.totals.band).toBe('unknown');
    expect((await call('mia', 'GET', '/crm/simulator-settings')).status).toBe(403);
    expect((await call('adam', 'POST', '/crm/quotes/simulate', { lineItems: [] })).status).toBe(403);
  });

  test('skills and hours are kept on the quotation and not shown to the customer', async () => {
    const id = await quote();
    const q = await CrmQuote.findById(id).lean();
    expect(q!.lineItems.map((l) => [l.skill, l.hours])).toEqual([['React', undefined], ['qa', 20]]);
    const { quoteResponseToken, publicQuoteRoutes } = await import('../quotes/customerQuotes');
    await CrmQuote.updateOne({ _id: id }, { $set: { status: 'sent' } });
    const app = express();
    app.use('/q', publicQuoteRoutes);
    const s = app.listen(0);
    const seen = await (await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/q/${quoteResponseToken(id)}`)).text();
    s.close();
    expect(seen).toContain('Shop front');
    expect(seen).not.toContain('skill');
  });
});

describe('reserving the team', () => {
  test('tentative bookings appear in Allocations, and reserving again replaces them', async () => {
    const id = await quote();
    expect((await call('sally', 'POST', `/crm/quotes/${id}/team`, {})).status).toBe(403);
    const r = await call('rex', 'POST', `/crm/quotes/${id}/team`, {});
    expect(r.status).toBe(201);
    expect(r.body.data.map((b: any) => [b.name, b.percent, b.firm]).sort()).toEqual([['ann', 100, false], ['cat', 84, false]]);
    expect(r.body.data[0].expiresAt).toBe(key(utcDay(14)));
    const listed = (await call('rex', 'GET', '/resources/allocations')).body.data.filter((a: any) => a.quoteId);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({ softBooked: true, projectId: null, quoteId: { title: 'Northwind shop' } });
    for (const p of ['/resources/schedule', '/resources/conflicts']) expect((await call('rex', 'GET', p)).status).toBe(200);

    // Its own reservation is not in its way, but for another quotation ann is taken.
    const again = (await sim('fay', { quoteId: id })).body.data.lines[0];
    expect(again.team[0].name).toBe('ann');
    const others = (await sim('fay')).body.data.lines[0].candidates.find((c: any) => c.name === 'ann');
    expect(others.finish > again.end).toBe(true);
    const second = await call('rex', 'POST', `/crm/quotes/${id}/team`, { team: [{ line: 0, userIds: [ids.dan] }], keepUntil: key(utcDay(5)) });
    expect(second.body.data.map((b: any) => b.name).sort()).toEqual(['cat', 'dan']);
    expect(await bookings()).toHaveLength(2);
    expect((await call('rex', 'POST', `/crm/quotes/${id}/team`, { keepUntil: key(utcDay(400)) })).status).toBe(400);
    expect((await call('rex', 'DELETE', `/crm/quotes/${id}/team`)).body.data).toEqual([]);
  });

  test('a lost deal clears them', async () => {
    const id = await quote();
    await call('rex', 'POST', `/crm/quotes/${id}/team`, {});
    expect(await bookings()).toHaveLength(2);
    const r = await call('sally', 'PATCH', `/crm/deals/${dealId}`, { status: 'lost', lossReason: 'Budget' });
    expect(r.status).toBe(200);
    expect(await bookings()).toHaveLength(0);
    expect((await call('rex', 'POST', `/crm/quotes/${id}/team`, {})).status).toBe(400);
  });

  test('accepting makes the team firm, releases other quotations of the deal, and moves to the project', async () => {
    const other = await quote();
    const id = await quote();
    await call('rex', 'POST', `/crm/quotes/${other}/team`, { team: [{ line: 0, userIds: [ids.dan] }] });
    await call('rex', 'POST', `/crm/quotes/${id}/team`, {});
    expect((await call('sally', 'PATCH', `/crm/quotes/${id}`, { status: 'accepted' })).status).toBe(200);
    expect((await CrmDeal.findById(dealId))!.status).toBe('won');
    let rows = await bookings();
    expect(rows.map((b) => [String(b.quoteId), b.softBooked, b.expiresAt ?? null])).toEqual([[id, false, null], [id, false, null]]);
    await moveReservationsToProject(orgId, dealId, projectId);
    rows = await bookings();
    expect(rows.every((b) => String(b.projectId) === projectId)).toBe(true);
  });

  test('reopening a won deal makes them tentative again; losing it then clears them', async () => {
    const id = await quote();
    await call('rex', 'POST', `/crm/quotes/${id}/team`, {});
    await call('sally', 'PATCH', `/crm/deals/${dealId}`, { status: 'won' });
    expect((await bookings()).every((b) => !b.softBooked)).toBe(true);
    await call('sally', 'PATCH', `/crm/deals/${dealId}`, { status: 'open' });
    expect((await bookings()).every((b) => b.softBooked && b.expiresAt)).toBe(true);
    await call('sally', 'PATCH', `/crm/deals/${dealId}`, { status: 'lost', lossReason: 'x' });
    expect(await bookings()).toHaveLength(0);
  });

  test('rejected, deleted and lapsed quotations give the team back', async () => {
    const a = await quote();
    await call('rex', 'POST', `/crm/quotes/${a}/team`, {});
    await call('sally', 'PATCH', `/crm/quotes/${a}`, { status: 'rejected' });
    expect(await bookings()).toHaveLength(0);
    const b = await quote();
    await call('rex', 'POST', `/crm/quotes/${b}/team`, {});
    expect((await call('sally', 'DELETE', `/crm/quotes/${b}`)).status).toBe(200);
    expect(await bookings()).toHaveLength(0);
    const c = await quote();
    await call('rex', 'POST', `/crm/quotes/${c}/team`, {});
    expect(await expireReservations()).toBe(0);
    await ResourceAllocation.updateMany({ quoteId: c }, { $set: { expiresAt: utcDay(-1) } });
    expect(await expireReservations()).toBe(2);
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: ids.rex, eventKey: 'crm_reservation_ended' }));
    expect(await ResourceAllocation.countDocuments({})).toBe(1);
  });
});

describe('margin below the minimum', () => {
  const CHEAP = [{ ...LINES[0], unitPrice: 55 }];
  const send = (who: string, id: string) => call(who, 'POST', `/crm/quotes/${id}/send`, { toEmail: 'c@demo.test' });

  test('needs approval when the workspace asks for it, by someone who may approve low margins', async () => {
    const free = await quote(CHEAP);
    expect((await send('sally', free)).status).toBe(200);
    expect((await call('sally', 'PUT', '/crm/simulator-settings', { approveBelowMinimum: true })).status).toBe(403);
    expect((await call('adam', 'PUT', '/crm/simulator-settings', { minimumMarginPercent: 60, targetMarginPercent: 30 })).status).toBe(400);
    expect((await call('adam', 'PUT', '/crm/simulator-settings', { approveBelowMinimum: true })).status).toBe(200);

    expect((await send('sally', await quote())).status).toBe(200);
    const id = await quote(CHEAP);
    const held = await send('sally', id);
    expect(held.status).toBe(409);
    expect(held.body.message).toMatch(/margin is below the minimum/);
    expect(held.body.message).not.toMatch(/\d/);
    expect((await send('sally', id)).body.message).toMatch(/Waiting for margin approval/);

    const queue = (await call('mia', 'GET', '/approvals/queue')).body.data;
    expect(queue).toHaveLength(1);
    expect(queue[0].title).toMatch(/below minimum margin/);
    expect((await call('mia', 'POST', `/approvals/requests/${queue[0]._id}/decision`, { decision: 'approve' })).status).toBe(200);
    expect((await send('sally', id)).status).toBe(200);
    // Already out at this price: accepting doesn't ask again. Changing the work does.
    await call('sally', 'PATCH', `/crm/quotes/${id}`, { lineItems: [{ ...CHEAP[0], hours: 90 }] });
    expect((await call('sally', 'PATCH', `/crm/quotes/${id}`, { status: 'accepted' })).status).toBe(409);
    await call('sally', 'PATCH', `/crm/quotes/${id}`, { lineItems: CHEAP });
    expect((await call('sally', 'PATCH', `/crm/quotes/${id}`, { status: 'accepted' })).status).toBe(200);
  });
});
