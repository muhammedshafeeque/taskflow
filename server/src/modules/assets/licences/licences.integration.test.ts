import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));

import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { ApprovalRequest } from '../../approvals/approval.models';
import { decide as decideApproval } from '../../approvals/approvals.service';
import { AssetLicense } from '../models/assetLicense.model';
import { createLicense } from '../assets.service';
import { LicenseRenewalDecision } from './licences.models';
import * as lic from './licences.service';
import { Role } from '../../roles/role.model';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';

const LIC = TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS.LICENSE;

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let org: mongoose.Types.ObjectId;
const id: Record<string, string> = {};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  ws = String(org);
  // IT holds the licence manager right, so the built-in approval step has someone to ask.
  const itRole = await Role.create({ name: 'IT', permissions: [LIC.LIST, LIC.MANAGE] });
  for (const name of ['it', 'boss', 'dev', 'sam']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, ...(name === 'it' ? { roleId: itRole._id } : {}) });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  }
  id.devEmp = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: id.dev, employeeCode: 'E1', name: 'Dev', joinedDate: new Date('2026-12-01'), department: 'Engineering', designation: 'Software Engineer' }))._id);
  id.samEmp = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: id.sam, employeeCode: 'E2', name: 'Sam', joinedDate: new Date('2025-01-01'), department: 'Engineering' }))._id);
  id.team = String((await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Platform', memberIds: [id.dev, id.sam] }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const licence = (name: string, extra: Record<string, unknown> = {}) => createLicense(ws, { name, seatsTotal: 10, seatCost: 100, billingPeriod: 'monthly', currency: 'USD', ...extra });

describe('licence lifecycle (AUT-213)', () => {
  it('gives a new developer IDE and Git seats from the rules, and takes rule seats back when the job changes', async () => {
    const ide = await licence('IDE');
    const git = await licence('Git hosting', { seatsTotal: 1 });
    await lic.saveRule(ws, { licenseId: String(ide._id), name: 'Developers', designations: ['Software Engineer'] }, id.it);
    await lic.saveRule(ws, { licenseId: String(git._id), name: 'Engineering', departments: ['engineering'] }, id.it);
    await expect(lic.saveRule(ws, { licenseId: String(ide._id), name: 'Everyone' }, id.it)).rejects.toThrow('at least one');

    expect(await lic.syncEmployeeSeats(org, id.devEmp, 'Dev joined', id.it)).toEqual({ given: 2, asked: 0, taken: 0 });
    // Git hosting has one seat, so Sam's rule asks IT instead.
    expect(await lic.syncEmployeeSeats(org, id.samEmp, 'Rules applied', id.it)).toEqual({ given: 0, asked: 1, taken: 0 });
    expect((await AssetLicense.findById(git._id).lean())!).toMatchObject({ seatsUsed: 1 });

    // Dev moves to sales: the rule seats go back; a seat given by hand stays.
    const crm = await licence('CRM');
    await lic.giveSeat(ws, String(crm._id), id.dev, id.it);
    await HrmsEmployee.updateOne({ _id: id.devEmp }, { $set: { department: 'Sales', designation: 'Account Executive' } });
    await ResourceTeam.updateOne({ _id: id.team }, { $pull: { memberIds: new mongoose.Types.ObjectId(id.dev) } });
    expect(await lic.syncEmployeeSeats(org, id.devEmp, 'Job change', id.it)).toEqual({ given: 0, asked: 0, taken: 2 });
    expect((await AssetLicense.findById(crm._id).lean())!.assignedUserIds.map(String)).toEqual([id.dev]);
  });

  it("returns Sam's seats to the pool at exit, and never gives more seats than were bought", async () => {
    const ide = await licence('IDE', { seatsTotal: 1 });
    await lic.giveSeat(ws, String(ide._id), id.sam, id.it);
    await expect(lic.giveSeat(ws, String(ide._id), id.dev, id.it)).rejects.toThrow('Every seat');
    expect(await lic.releaseAllSeats(org, id.sam, 'Access closed at exit')).toBe(1);
    expect((await AssetLicense.findById(ide._id).lean())!).toMatchObject({ seatsUsed: 0, assignedUserIds: [] });
  });

  it('suggests reclaiming an unused seat, warns first and takes it back a week later', async () => {
    const ide = await licence('IDE', { seatsTotal: 2 });
    await lic.giveSeat(ws, String(ide._id), id.sam, id.it);
    await AssetLicense.updateOne({ _id: ide._id }, { $set: { 'seats.0.assignedAt': new Date('2026-01-01') } });
    await lic.recordUsage(ws, String(ide._id), [{ email: 'sam@example.com', lastUsedAt: '2026-06-01' }, { email: 'dev@example.com', lastUsedAt: '2026-12-01' }], 'vendor', id.it);
    const [s] = await lic.reclaimSuggestions(ws, new Date('2026-12-27'));
    expect(s).toMatchObject({ licence: 'IDE', name: 'sam', yearlySaving: 1200 });
    await expect(lic.reclaimSeat(ws, String(ide._id), id.sam, id.it)).rejects.toThrow('Warn');
    await lic.warnReclaim(ws, String(ide._id), id.sam, id.it);
    await expect(lic.reclaimSeat(ws, String(ide._id), id.sam, id.it)).rejects.toThrow('a week');
    await lic.reclaimSeat(ws, String(ide._id), id.sam, id.it, new Date(Date.now() + 8 * 86_400_000));
    expect((await AssetLicense.findById(ide._id).lean())!.seatsUsed).toBe(0);
  });

  it('asks the owner before renewal, and a reduction above the threshold goes through approval', async () => {
    const ide = await licence('IDE', { renewalDate: new Date(Date.now() + 20 * 86_400_000).toISOString() });
    for (const u of ['dev', 'sam']) await lic.giveSeat(ws, String(ide._id), id[u], id.it);
    await lic.updateLicencePolicy(ws, String(ide._id), { ownerUserId: id.boss }, id.it);
    await lic.updateSettings(ws, { licenceApprovalAbove: 1000 }, id.it);
    expect(await lic.openRenewalDecisions()).toBe(1);
    expect(await lic.openRenewalDecisions()).toBe(0);
    const d = (await LicenseRenewalDecision.findOne({ licenseId: ide._id }).lean())!;
    // 2 of 10 seats used: reducing to 2 saves 8 × 1,200 a year.
    expect(d.snapshot).toMatchObject({ utilisationPercent: 20, suggestedSeats: 2, suggestedSaving: 9600 });
    await expect(lic.decide(ws, String(d._id), { choice: 'reduce', newSeats: 1 }, id.boss)).rejects.toThrow('reclaim');
    const pending = await lic.decide(ws, String(d._id), { choice: 'reduce', newSeats: 2 }, id.boss);
    expect(pending).toMatchObject({ status: 'pending_approval', annualChange: -9600 });
    const req = (await ApprovalRequest.findOne({ recordType: 'license_renewal', recordId: d._id }))!;
    await decideApproval(ws, String(req._id), { userId: id.it, permissions: [LIC.MANAGE] }, 'approve');
    const after = (await AssetLicense.findById(ide._id).lean())!;
    expect(after.seatsTotal).toBe(2);
    expect(new Date(after.renewalDate!).getTime()).toBeGreaterThan(new Date(d.renewalDate).getTime());
  });

  it('shows over-licensed products and yearly cost per team', async () => {
    const ide = await licence('IDE');
    for (const u of ['dev', 'sam']) await lic.giveSeat(ws, String(ide._id), id[u], id.it);
    const c = await lic.compliance(ws);
    expect(c.products).toEqual([expect.objectContaining({ name: 'IDE', bought: 10, assigned: 2, status: 'over', unusedYearlyCost: 9600 })]);
    expect(c.perTeam).toEqual([expect.objectContaining({ team: 'Platform', seats: 2, yearlyCost: [{ currency: 'USD', amount: 2400 }] })]);
  });
});
