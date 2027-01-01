/** AUT-373: a deleted project's bookings stop counting. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Project } from '../projects/project.model';
import { remove as removeProject } from '../projects/projects.service';
import { ResourceAllocation } from './models/resourceAllocation.model';
import { addDays, dayKey, today } from './planning';
import { endOrphanBookings } from './projectBookings';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const lead = new mongoose.Types.ObjectId();
const person = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const book = (projectId: unknown, start: Date, end: Date | null, softBooked = true) =>
  ResourceAllocation.create({ taskflowOrganizationId: org, userId: person, projectId, ...(projectId ? {} : { quoteId: new mongoose.Types.ObjectId() }), percent: 50, startDate: start, endDate: end, softBooked });

it('ends running bookings, drops ones not started and keeps the past when a project is deleted', async () => {
  const now = today();
  const p = await Project.create({ name: 'Super 20', key: 'S20', lead, taskflowOrganizationId: org });
  const keep = await Project.create({ name: 'Other', key: 'OTH', lead, taskflowOrganizationId: org });
  const running = await book(p._id, addDays(now, -30), null);
  const future = await book(p._id, addDays(now, 10), addDays(now, 40));
  const past = await book(p._id, addDays(now, -60), addDays(now, -40));
  const other = await book(keep._id, addDays(now, -30), null);

  expect(await removeProject(String(p._id), String(org))).toBe(true);
  expect(dayKey((await ResourceAllocation.findById(running._id).lean())!.endDate!)).toBe(dayKey(addDays(now, -1)));
  expect(await ResourceAllocation.exists({ _id: future._id })).toBeNull();
  expect(dayKey((await ResourceAllocation.findById(past._id).lean())!.endDate!)).toBe(dayKey(addDays(now, -40)));
  expect((await ResourceAllocation.findById(other._id).lean())!.endDate).toBeNull();
});

it('ends bookings already left behind by a deleted project', async () => {
  const now = today();
  const gone = new mongoose.Types.ObjectId();
  const live = await Project.create({ name: 'Live', key: 'LIV', lead, taskflowOrganizationId: org });
  const orphans = await Promise.all([book(gone, addDays(now, -100), null), book(gone, addDays(now, -100), null)]);
  const fine = await book(live._id, addDays(now, -100), null);
  const unplaced = await book(null, addDays(now, -5), null); // a quotation's reservation, no project yet

  expect(await endOrphanBookings()).toBe(2);
  for (const o of orphans) expect((await ResourceAllocation.findById(o._id).lean())!.endDate).not.toBeNull();
  expect((await ResourceAllocation.findById(fine._id).lean())!.endDate).toBeNull();
  expect((await ResourceAllocation.findById(unplaced._id).lean())!.endDate).toBeNull();
  expect(await endOrphanBookings()).toBe(0);
});
