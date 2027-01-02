/**
 * AUT-443: the edits the new screens send. A test cycle changes only its own fields and can't be moved to
 * another plan, a cycle is deleted only from its own plan, and plans and roadmaps hold only their project's
 * test cases and milestones.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ProjectMember } from '../projects/projectMember.model';
import { TestPlan } from './testPlan.model';
import { TestCycle } from './testCycle.model';
import { TestRun } from './testRun.model';
import { TestCase } from '../testCases/testCase.model';
import { Milestone } from '../milestones/milestone.model';
import { deleteTestCycle, updateTestCycle, updateTestPlan } from './testPlans.service';
import * as roadmaps from '../roadmaps/roadmaps.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const user = new mongoose.Types.ObjectId();
const project = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await ProjectMember.create({ project, user });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const P = String(project);
const U = String(user);

describe('test plan and roadmap edits (AUT-443)', () => {
  it('changes a cycle name, dates and status, clears a date, and ignores other fields', async () => {
    const plan = await TestPlan.create({ project, name: 'Release' });
    const otherPlan = await TestPlan.create({ project, name: 'Other' });
    const cycle = await TestCycle.create({ testPlan: plan._id, name: 'C1', startDate: new Date('2027-01-01') });
    const out = (await updateTestCycle(P, String(plan._id), String(cycle._id), { name: ' Cycle 1 ', endDate: '2027-01-10', status: 'in_progress', testPlan: String(otherPlan._id) } as never, U)) as Record<string, unknown>;
    expect(out).toMatchObject({ name: 'Cycle 1', status: 'in_progress' });
    expect(String(out.testPlan)).toBe(String(plan._id));
    expect((out.endDate as Date).toISOString().slice(0, 10)).toBe('2027-01-10');

    const cleared = (await updateTestCycle(P, String(plan._id), String(cycle._id), { startDate: null }, U)) as Record<string, unknown>;
    expect(cleared.startDate).toBeUndefined();
    await expect(updateTestCycle(P, String(plan._id), String(cycle._id), { status: 'lost' as never }, U)).rejects.toMatchObject({ statusCode: 400 });
    await expect(updateTestCycle(P, String(plan._id), String(cycle._id), { startDate: '2027-02-01' }, U)).rejects.toMatchObject({ statusCode: 400 });
    await expect(updateTestCycle(P, String(plan._id), String(cycle._id), { name: '  ' }, U)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('deletes a cycle and its results only from its own plan', async () => {
    const plan = await TestPlan.create({ project, name: 'A' });
    const planB = await TestPlan.create({ project, name: 'B' });
    const cycle = await TestCycle.create({ testPlan: planB._id, name: 'B1' });
    const tc = await TestCase.create({ project, title: 'Login' });
    await TestRun.create({ testCycle: cycle._id, testCase: tc._id, status: 'pass' });
    expect(await deleteTestCycle(P, String(plan._id), String(cycle._id), U)).toBe(false);
    expect(await TestRun.countDocuments({ testCycle: cycle._id })).toBe(1);
    expect(await deleteTestCycle(P, String(planB._id), String(cycle._id), U)).toBe(true);
    expect(await TestRun.countDocuments({ testCycle: cycle._id })).toBe(0);
  });

  it("keeps only the project's own test cases and milestones", async () => {
    const mine = await TestCase.create({ project, title: 'Mine' });
    const theirs = await TestCase.create({ project: other, title: 'Theirs' });
    const plan = await TestPlan.create({ project, name: 'P' });
    const saved = (await updateTestPlan(P, String(plan._id), { testCaseIds: [String(mine._id), String(theirs._id), 'nope'] }, U)) as { testCaseIds: unknown[] };
    expect(saved.testCaseIds.map(String)).toEqual([String(mine._id)]);

    const m1 = await Milestone.create({ project, name: 'M1' });
    const m2 = await Milestone.create({ project: other, name: 'M2' });
    const r = (await roadmaps.create(P, { name: 'Road', milestoneIds: [String(m1._id), String(m2._id)] }, U)) as { _id: unknown; milestoneIds: unknown[] };
    expect(r.milestoneIds.map(String)).toEqual([String(m1._id)]);
    const r2 = (await roadmaps.update(String(r._id), P, { milestoneIds: [String(m2._id)] }, U)) as { milestoneIds: unknown[] };
    expect(r2.milestoneIds).toEqual([]);
  });
});
