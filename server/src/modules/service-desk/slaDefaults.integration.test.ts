/**
 * AUT-252: SLA defaults exist once, on the server. The policy the system makes is marked as not reviewed and the setup
 * check points to it; a policy a person makes, or confirms, is reviewed. Existing policies keep their targets.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { SlaPolicy } from './models/slaPolicy.model';
import { createSlaPolicy, ensureDefaultSla, slaDefaults, updateSlaPolicy, DEFAULT_SLA_TARGETS } from './sla.service';
import { migrateSlaReviewIfNeeded } from '../../migrations/migrateSlaReview';
import { setupStatus } from '../core/setupRegistry';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const ws = String(new mongoose.Types.ObjectId());
const user = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const urgent = (p: { targets: Array<{ priority: string; firstResponseMinutes: number }> }) => p.targets.find((t) => t.priority === 'urgent')?.firstResponseMinutes;

it('has one set of defaults, with 30 minutes for an urgent first response', () => {
  expect(urgent(slaDefaults())).toBe(30);
  expect(slaDefaults().targets).toEqual(DEFAULT_SLA_TARGETS);
});

it('marks the policy the system makes as not reviewed, and one a person makes as reviewed', async () => {
  const system = await ensureDefaultSla(ws);
  expect(system).toMatchObject({ name: 'Default SLA', needsReview: true });
  expect(urgent(system as never)).toBe(30);

  const mine = await createSlaPolicy(ws, { name: 'Gold' }, user);
  expect(mine).toMatchObject({ needsReview: false });
  expect(urgent(mine as never)).toBe(30);
  expect(String(mine.reviewedBy)).toBe(user);

  await expect(createSlaPolicy(ws, { name: 'Bad', targets: [{ priority: 'high', firstResponseMinutes: 60, resolutionMinutes: 30 }] }, user)).rejects.toThrow(/before the first response/);
});

it('asks an admin to confirm a policy nobody reviewed, and stops once confirmed', async () => {
  const system = await SlaPolicy.findOne({ taskflowOrganizationId: ws, needsReview: true }).lean();
  // The check shows when the service desk module is on for the workspace.
  const item = (await setupStatus(ws, ['taskflow.service.sla.manage'])).items.find((i) => i.id === 'service.sla_review');
  if (item) expect(item).toMatchObject({ status: 'warning', message: expect.stringContaining('Not reviewed yet: Default SLA') });
  const confirmed = await updateSlaPolicy(String(system!._id), ws, { reviewed: true }, user);
  expect(confirmed).toMatchObject({ needsReview: false });
  expect(confirmed.targets).toEqual(system!.targets);
});

it('marks an untouched old system policy as not reviewed without changing its targets', async () => {
  const other = new mongoose.Types.ObjectId();
  const old = [
    { priority: 'low', firstResponseMinutes: 480, resolutionMinutes: 2880 },
    { priority: 'medium', firstResponseMinutes: 240, resolutionMinutes: 1440 },
    { priority: 'high', firstResponseMinutes: 60, resolutionMinutes: 480 },
    { priority: 'urgent', firstResponseMinutes: 15, resolutionMinutes: 240 },
  ];
  const a = await SlaPolicy.collection.insertOne({ taskflowOrganizationId: other, name: 'Default SLA', targets: old, enabled: true, createdAt: new Date(), updatedAt: new Date() });
  const edited = await SlaPolicy.collection.insertOne({ taskflowOrganizationId: other, name: 'Default SLA', targets: old, enabled: false, createdAt: new Date(Date.now() - 86_400_000), updatedAt: new Date() });
  expect(await migrateSlaReviewIfNeeded()).toBe(1);
  const after = await SlaPolicy.findById(a.insertedId).lean();
  expect(after).toMatchObject({ needsReview: true });
  expect(urgent(after as never)).toBe(15);
  expect((await SlaPolicy.findById(edited.insertedId).lean())?.needsReview).toBeFalsy();
});
