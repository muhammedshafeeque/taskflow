/**
 * AUT-401: company holidays in Me. Anyone with a self-service permission sees the year ahead, the company-wide
 * holidays and those for their own location, with optional ones marked; other workspaces' holidays never show.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { authMiddleware } from '../../middleware/auth.middleware';
import { errorHandler } from '../../middleware/errorHandler';
import { selfServiceRouter } from './selfService.routes';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsHoliday } from '../hrms/models/hrmsPolicy.model';
import { holidayDay, upcomingHolidaysFor } from '../hrms/policy.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
let other: mongoose.Types.ObjectId;
const token: Record<string, string> = {};
const call = async (who: string, path: string) => {
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${token[who]}` } });
  return { status: res.status, body: (await res.json()) as { message?: string; data?: Array<{ date: string; name: string; optional: boolean; toBeConfirmed: boolean; location: string | null }> } };
};
const DAY = 86_400_000;
const dayFromNow = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const utc = (d: string) => new Date(`${d}T00:00:00.000Z`);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/me/hr', authMiddleware, selfServiceRouter);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  other = (await Organization.create({ name: 'Other', slug: 'other', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  // Only a self-service permission: no HR permission at all.
  const staff = await Role.create({ name: 'Staff', permissions: ['taskflow.self.profile.read'] });
  const none = await Role.create({ name: 'Guest', permissions: [] });
  for (const [name, location, roleId] of [['jo', 'Kochi', staff._id], ['sam', 'Pune', staff._id], ['guest', '', none._id]] as const) {
    const user = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId });
    await OrganizationMember.create({ organization: org, user: user._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(user._id), String(org), { name: 't' })).token;
    await HrmsEmployee.create({ taskflowOrganizationId: org, userId: user._id, employeeCode: name, name, location: location || undefined, joinedDate: new Date('2025-01-01'), status: 'active', annualCtc: 120000, currency: 'INR' });
  }
  await HrmsHoliday.create([
    { taskflowOrganizationId: org, date: utc(dayFromNow(-3)), name: 'Past day' },
    { taskflowOrganizationId: org, date: utc(dayFromNow(0)), name: 'Today holiday' },
    // Saved at local midnight in India (the evening before in UTC): still its own day.
    { taskflowOrganizationId: org, date: new Date(utc(dayFromNow(20)).getTime() - 5.5 * 3_600_000), name: 'Republic Day' },
    { taskflowOrganizationId: org, date: utc(dayFromNow(10)), name: 'Onam', optional: true, location: 'Kochi' },
    { taskflowOrganizationId: org, date: utc(dayFromNow(12)), name: 'Ganesh Chaturthi', location: 'Pune' },
    { taskflowOrganizationId: org, date: utc(dayFromNow(30)), name: 'Eid', toBeConfirmed: true, type: 'optional' },
    { taskflowOrganizationId: org, date: utc(dayFromNow(400)), name: 'Too far' },
    { taskflowOrganizationId: other, date: utc(dayFromNow(5)), name: 'Other company day' },
  ]);
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('holidays in Me (AUT-401)', () => {
  it('shows the year ahead to someone with only self-service, with their location and optional ones marked', async () => {
    const res = await call('jo', '/me/hr/holidays');
    expect(res.status).toBe(200);
    expect(res.body.data!.map((h) => h.name)).toEqual(['Today holiday', 'Onam', 'Republic Day', 'Eid']);
    expect(res.body.data![1]).toMatchObject({ date: dayFromNow(10), optional: true, location: 'Kochi' });
    expect(res.body.data![2].date).toBe(dayFromNow(20));
    expect(res.body.data![3]).toMatchObject({ optional: true, toBeConfirmed: true });
    const sam = await call('sam', '/me/hr/holidays');
    expect(sam.body.data!.map((h) => h.name)).toEqual(['Today holiday', 'Ganesh Chaturthi', 'Republic Day', 'Eid']);
  });

  it('needs a self-service permission', async () => {
    expect((await call('guest', '/me/hr/holidays')).status).toBe(403);
  });

  it('is empty for a workspace without holidays', async () => {
    const empty = (await Organization.create({ name: 'Empty', slug: 'empty', createdBy: new mongoose.Types.ObjectId() }))._id;
    expect(await upcomingHolidaysFor(String(empty), 'Kochi')).toEqual([]);
  });
});

describe('holidayDay', () => {
  it('keeps a date saved at local midnight on its own day, east or west of UTC', () => {
    expect(holidayDay(new Date('2027-01-25T18:30:00.000Z'))).toBe('2027-01-26');
    expect(holidayDay(new Date('2027-01-26T05:00:00.000Z'))).toBe('2027-01-26');
    expect(holidayDay('2027-01-26T00:00:00.000Z')).toBe('2027-01-26');
  });
});
