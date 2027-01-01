/** AUT-378: a disabled account leaves Resources, and disabling can end their bookings. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ResourceAllocation } from './models/resourceAllocation.model';
import { activeMemberIds, addDays, today } from './planning';
import { listProfiles } from './resources.service';
import { update as updateUser } from '../users/users.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('leaves disabled accounts out of Resources, and ends their bookings when asked while disabling', async () => {
  const [admin, ann, ben] = await User.create([
    { name: 'Admin', email: 'admin@co.test', password: 'Passw0rd!x', role: 'admin' },
    { name: 'Ann', email: 'ann@co.test', password: 'Passw0rd!x', role: 'user' },
    { name: 'Ben', email: 'ben@co.test', password: 'Passw0rd!x', role: 'user' },
  ]);
  await OrganizationMember.create([admin, ann, ben].map((u) => ({ organization: org, user: u._id, role: 'org_member', status: 'active' })));
  const booking = await ResourceAllocation.create({ taskflowOrganizationId: org, userId: ben._id, projectId: new mongoose.Types.ObjectId(), percent: 50, startDate: addDays(today(), -10) });
  const otherWs = await ResourceAllocation.create({ taskflowOrganizationId: new mongoose.Types.ObjectId(), userId: ben._id, projectId: new mongoose.Types.ObjectId(), percent: 50, startDate: addDays(today(), 3) });
  const actor = { id: String(admin._id), role: 'admin', permissions: ['*'] } as never;

  const names = async () => ((await listProfiles(String(org))) as unknown as Array<{ name: string }>).map((p) => p.name).sort();
  expect(await names()).toEqual(['Admin', 'Ann', 'Ben']);

  // Disabling alone leaves the bookings; Ben is out of Resources.
  await updateUser(String(ann._id), { enabled: false }, actor, true);
  expect((await activeMemberIds(org)).map(String)).not.toContain(String(ann._id));
  expect(await names()).toEqual(['Admin', 'Ben']);

  const res = (await updateUser(String(ben._id), { enabled: false, endBookings: true } as never, actor, true)) as { bookingsEnded?: number };
  expect(res.bookingsEnded).toBe(2);
  expect((await ResourceAllocation.findById(booking._id).lean())!.endDate).not.toBeNull();
  expect(await ResourceAllocation.exists({ _id: otherWs._id })).toBeNull();
  expect(await names()).toEqual(['Admin']);

  // Enabled again, they're back.
  await updateUser(String(ann._id), { enabled: true }, actor, true);
  expect(await names()).toEqual(['Admin', 'Ann']);
});
