import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmLead } from '../models/crmLead.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { User } from '../../auth/user.model';
import { CurrencyExchangeRate } from '../../core/models/currencyExchangeRate.model';
import type { CrmReach } from '../crmScope';
import { convert, createTarget, currentPeriod, deleteTarget, listTargets, listTargetsForManager, parsePeriod, updateTarget, CrmSalesTarget } from './salesTargets.service';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.setTimeout(120_000);

const id = () => new mongoose.Types.ObjectId();
const org = id();
const ws = String(org);
let mongo: MongoMemoryServer;
let lead = '';
let ana = '';
let ben = '';
let cy = '';
let teamId = '';

/** A limited reach covering exactly these people. */
const reachOver = (...ids: string[]): CrmReach => ({ level: 'team', employeeIds: new Set(), userIds: new Set(ids), departments: [] });
const user = async (name: string) => String((await User.create({ name, email: `${name.toLowerCase()}@x.test`, password: 'Secret123!' }))._id);
const won = (ownerId: string, value: number, currency: string, wonAt: Date | null, extra: Record<string, unknown> = {}) =>
  CrmDeal.create({ taskflowOrganizationId: org, title: 'D', pipelineId: id(), stageId: id(), ownerId, value, currency, status: 'won', wonAt, ...extra });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await CrmSalesTarget.init();
  [lead, ana, ben, cy] = await Promise.all(['Lena', 'Ana', 'Ben', 'Cy'].map(user));
  teamId = String((await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Gulf sales', leadId: lead, memberIds: [ana, ben] }))._id);
  await CurrencyExchangeRate.create([
    { taskflowOrganizationId: org, currencyCode: 'AED', rateToUsd: 0.25 },
    { taskflowOrganizationId: org, currencyCode: 'EUR', rateToUsd: 1.1 },
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('periods and currency', () => {
  it('parses months and quarters', () => {
    expect(parsePeriod('2026-11')).toMatchObject({ periodType: 'month', start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') });
    expect(parsePeriod('2026-q4')).toMatchObject({ periodType: 'quarter', start: new Date('2026-10-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z'), label: '2026-Q4' });
    expect(() => parsePeriod('2026-13')).toThrow('Period');
    expect(currentPeriod('quarter', new Date('2026-05-10T00:00:00Z'))).toBe('2026-Q2');
  });
  it('converts through USD and reports missing rates', () => {
    const rates = new Map([['USD', 1], ['AED', 0.25], ['EUR', 1.1]]);
    expect(convert(400, 'AED', 'USD', rates)).toBe(100);
    expect(convert(110, 'USD', 'EUR', rates)).toBeCloseTo(100);
    expect(convert(10, 'INR', 'USD', rates)).toBeNull();
  });
});

describe('progress', () => {
  it('won value (converted), won count and new leads for a person and a team, in the period only', async () => {
    const nov = new Date('2026-11-10T00:00:00Z');
    await won(ana, 1000, 'USD', nov);
    await won(ana, 4000, 'AED', nov); // = 1000 USD
    await won(ben, 500, 'USD', nov);
    await won(ben, 999, 'INR', nov); // no rate: left out and reported
    await won(ana, 7000, 'USD', new Date('2026-10-30T00:00:00Z')); // October
    await won(cy, 3000, 'USD', nov); // not in the team
    // A deal won before wonAt existed counts by its last update.
    const legacy = await won(ben, 250, 'USD', null);
    await CrmDeal.collection.updateOne({ _id: legacy._id }, { $set: { updatedAt: nov } });
    await CrmDeal.create({ taskflowOrganizationId: org, title: 'open', pipelineId: id(), stageId: id(), ownerId: ana, value: 9999, status: 'open' });
    await CrmLead.create([
      { taskflowOrganizationId: org, title: 'L1', assigneeId: ana },
      { taskflowOrganizationId: org, title: 'L2', assigneeId: ben },
    ]);
    await CrmLead.collection.updateMany({}, { $set: { createdAt: nov } });

    const all = { id: lead, reach: null };
    await createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-11', metric: 'won_value', amount: 4000, currency: 'USD' }, all);
    await createTarget(ws, { subjectType: 'team', teamId, period: '2026-11', metric: 'won_value', amount: 2750, currency: 'USD' }, all);
    await createTarget(ws, { subjectType: 'team', teamId, period: '2026-11', metric: 'won_count', amount: 10 }, all);
    await createTarget(ws, { subjectType: 'person', userId: ben, period: '2026-11', metric: 'new_leads', amount: 2 }, all);

    const { targets } = await listTargets(ws, all, { period: '2026-11' });
    const find = (subject: string, metric: string) => targets.find((t) => (t.person?.name ?? t.team?.name) === subject && t.metric === metric)!;
    expect(find('Ana', 'won_value')).toMatchObject({ actual: 2000, percent: 50, unconvertedDeals: 0 });
    expect(find('Gulf sales', 'won_value')).toMatchObject({ actual: 2750, percent: 100, status: 'met', unconvertedDeals: 1 });
    expect(find('Gulf sales', 'won_count')).toMatchObject({ actual: 5, percent: 50 });
    expect(find('Ben', 'new_leads')).toMatchObject({ actual: 1, percent: 50 });
  });
});

describe('who sees and sets targets (AUT-29 scope)', () => {
  beforeEach(async () => {
    const all = { id: lead, reach: null };
    for (const u of [ana, ben, cy]) await createTarget(ws, { subjectType: 'person', userId: u, period: '2026-12', metric: 'won_count', amount: 3 }, all);
    await createTarget(ws, { subjectType: 'team', teamId, period: '2026-12', metric: 'won_count', amount: 9 }, all);
  });
  const names = async (viewer: { id: string; reach: CrmReach }) =>
    (await listTargets(ws, viewer, { period: '2026-12' })).targets.map((t) => t.person?.name ?? t.team?.name).sort();

  it('juniors see their own and their team, leads see their team, "all" sees everyone', async () => {
    expect(await names({ id: ana, reach: reachOver(ana) })).toEqual(['Ana', 'Gulf sales']);
    expect(await names({ id: lead, reach: reachOver(lead, ana, ben) })).toEqual(['Ana', 'Ben', 'Gulf sales']);
    expect(await names({ id: cy, reach: reachOver(cy) })).toEqual(['Cy']);
    expect(await names({ id: cy, reach: null })).toEqual(['Ana', 'Ben', 'Cy', 'Gulf sales']);
    const mine = await listTargets(ws, { id: ben, reach: null }, { period: '2026-12', onlyMine: true });
    expect(mine.targets.map((t) => t.person?.name ?? t.team?.name).sort()).toEqual(['Ben', 'Gulf sales']);
  });
  it('managers set targets only within reach, and see which ones they can edit', async () => {
    const teamLead = { id: lead, reach: reachOver(lead, ana, ben) };
    await expect(createTarget(ws, { subjectType: 'person', userId: cy, period: '2026-12', metric: 'new_leads', amount: 5 }, teamLead)).rejects.toThrow('in your reach');
    await createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-12', metric: 'new_leads', amount: 5 }, teamLead);
    await expect(createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-12', metric: 'new_leads', amount: 6 }, teamLead)).rejects.toThrow('already a target');
    const junior = { id: ana, reach: reachOver(ana) };
    const team = (await listTargets(ws, junior, { period: '2026-12' })).targets.find((t) => t.team)!;
    await expect(updateTarget(ws, team._id, { amount: 1 }, junior)).rejects.toThrow('teams you lead');
    await expect(deleteTarget(ws, team._id, junior)).rejects.toThrow('teams you lead');
    expect((await updateTarget(ws, team._id, { amount: 12 }, teamLead)).amount).toBe(12);
    const view = await listTargetsForManager(ws, { ...teamLead, canManage: true }, '2026-12');
    expect(view.targets.filter((t) => t.canManage).map((t) => t.person?.name ?? t.team?.name).sort()).toEqual(['Ana', 'Ana', 'Ben', 'Gulf sales']);
  });
  it('validates input', async () => {
    const all = { id: lead, reach: null };
    await expect(createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-12', metric: 'calls', amount: 3 }, all)).rejects.toThrow('Metric');
    await expect(createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-12', metric: 'won_count', amount: 2.5 }, all)).rejects.toThrow('whole number');
    await expect(createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-12', metric: 'won_value', amount: 0 }, all)).rejects.toThrow('more than zero');
    await expect(createTarget(ws, { subjectType: 'team', teamId: String(id()), period: '2026-12', metric: 'won_count', amount: 2 }, all)).rejects.toThrow('Team not found');
    const t = await createTarget(ws, { subjectType: 'person', userId: ana, period: '2026-Q1', metric: 'won_value', amount: 100 }, all);
    expect(t.currency).toBe('USD');
  });
});

describe('when a deal was won', () => {
  it('is recorded on winning and cleared when reopened', async () => {
    const { CrmPipeline } = await import('../models/crmPipeline.model');
    const { updateDeal } = await import('../deals/deals.service');
    const p = await CrmPipeline.create({
      taskflowOrganizationId: org,
      name: 'Sales',
      stages: [
        { name: 'Open', order: 0, probability: 20 },
        { name: 'Won', order: 1, probability: 100, isWon: true },
      ],
    });
    const d = await CrmDeal.create({ taskflowOrganizationId: org, title: 'D', pipelineId: p._id, stageId: p.stages[0]._id, ownerId: ana, value: 10, status: 'open' });
    await updateDeal(String(d._id), ws, { status: 'won' });
    const wonAt = (await CrmDeal.findById(d._id).lean())?.wonAt;
    expect(wonAt).toBeInstanceOf(Date);
    await updateDeal(String(d._id), ws, { status: 'open' });
    expect((await CrmDeal.findById(d._id).lean())?.wonAt).toBeFalsy();
  });
});
