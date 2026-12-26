import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { decideChange, employeeDetails, listChanges, myDetails, requestChange } from './myDetails.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsBankAccount } from './models/hrmsBank.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../uploads/files.service', () => ({ saveUpload: jest.fn().mockResolvedValue({ key: 'uploads/proof.pdf', originalName: 'statement.pdf', mimeType: 'application/pdf', size: 10 }) }));
jest.setTimeout(120_000);

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';
let jo: InstanceType<typeof HrmsEmployee>;
const u: Record<string, string> = {};
const idOf = (doc: unknown) => String((doc as { _id: unknown })._id);
const proof = { buffer: Buffer.from('%PDF-1.4'), originalName: 'statement.pdf', mimeType: 'application/pdf' };
const hana = () => ({ userId: u.hana, permissions: [H.EMPLOYEE.UPDATE, H.PAYROLL.MANAGE] });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  org = new mongoose.Types.ObjectId();
  ws = String(org);
  for (const name of ['jo', 'hana']) {
    const grant = name === 'hana' ? { permissionOverrides: { granted: [H.EMPLOYEE.UPDATE, H.PAYROLL.MANAGE] } } : {};
    u[name] = String((await User.create({ name, email: `${name}@x.test`, ...grant }))._id);
    await OrganizationMember.create({ organization: org, user: u[name], status: 'active' });
  }
  jo = await HrmsEmployee.create({ taskflowOrganizationId: org, userId: u.jo, employeeCode: 'E1', name: 'Jo', joinedDate: new Date('2024-01-01') });
});

describe('my details (AUT-184)', () => {
  it('saves an emergency contact at once and keeps it in the history', async () => {
    const c = await requestChange(ws, jo, { section: 'emergencyContact', value: { name: 'Sam', relationship: 'Brother', phone: '+91 98765 43210' } }, null, u.jo);
    expect(c!.state).toBe('applied');
    const mine = await myDetails(ws, jo);
    expect(mine.details.emergencyContact).toMatchObject({ name: 'Sam' });
    expect(mine.changes[0]).toMatchObject({ section: 'emergencyContact', mode: 'direct', from: '—', to: 'Sam (Brother) +91 98765 43210' });
  });

  it('holds an address change for HR, who cannot be the person themselves', async () => {
    const c = await requestChange(ws, jo, { section: 'address', value: { line1: '12 Main St', city: 'Kochi', country: 'India' } }, null, u.jo);
    expect(c!.state).toBe('pending');
    expect((await myDetails(ws, jo)).details.address).toBeNull();
    await expect(decideChange(ws, idOf(c), 'approved', { userId: u.jo, permissions: [H.EMPLOYEE.UPDATE] }, { as: 'hr' })).rejects.toThrow('your own details');
    await decideChange(ws, idOf(c), 'approved', hana(), { as: 'hr' });
    expect((await myDetails(ws, jo)).details.address).toMatchObject({ city: 'Kochi' });
  });

  it('needs proof for a bank change, flags it near payroll and pays the old account until approved', async () => {
    await HrmsBankAccount.create({ taskflowOrganizationId: org, employeeId: jo._id, accountName: 'Jo', accountNumberEnc: 'x', last4: '1111', routingType: 'other' });
    await HrmsPayrollRun.create({ taskflowOrganizationId: org, period: '2026-11', status: 'draft' });
    const bank = { accountName: 'Jo', accountNumber: '000022223333', routingType: 'ifsc', routingCode: 'HDFC0001234', bankName: 'HDFC' };
    await expect(requestChange(ws, jo, { section: 'bank', value: bank }, null, u.jo)).rejects.toThrow('Attach proof');
    const c = await requestChange(ws, jo, { section: 'bank', value: JSON.stringify(bank) }, proof, u.jo);
    expect(c).toMatchObject({ state: 'pending', from: expect.stringContaining('••••1111'), to: expect.stringContaining('••••3333') });
    expect(c!.nearPayroll).toContain('being prepared');
    expect((await HrmsBankAccount.findOne({ employeeId: jo._id }).lean())!.last4).toBe('1111');
    await expect(decideChange(ws, idOf(c), 'approved', { userId: u.hana, permissions: [H.EMPLOYEE.UPDATE] }, { as: 'hr' })).rejects.toThrow('salary or payroll');
    await decideChange(ws, idOf(c), 'approved', hana(), { as: 'hr' });
    expect((await HrmsBankAccount.findOne({ employeeId: jo._id }).lean())!.last4).toBe('3333');
    expect(await listChanges(ws, { state: 'pending' })).toHaveLength(0);
  });

  it('keeps ID numbers masked unless HR reveals them', async () => {
    const c = await requestChange(ws, jo, { section: 'idNumbers', value: [{ type: 'PAN', number: 'ABCDE1234F' }] }, null, u.jo);
    await decideChange(ws, idOf(c), 'approved', hana(), { as: 'hr' });
    expect((await myDetails(ws, jo)).details.idNumbers).toEqual([{ type: 'PAN', number: '••••234F' }]);
    const full = await employeeDetails(ws, String(jo._id), null, { reveal: true, actorId: u.hana });
    expect(full.details.idNumbers).toEqual([{ type: 'PAN', number: 'ABCDE1234F' }]);
  });

  it('lets the person cancel a waiting change and refuses HR-only sections', async () => {
    const { updateHrSettings } = await import('./policy.service');
    await updateHrSettings(ws, { detailPolicy: { legalName: 'hr_only' } });
    await expect(requestChange(ws, jo, { section: 'legalName', value: 'Jo Lee' }, null, u.jo)).rejects.toThrow('changed by HR');
    const c = await requestChange(ws, jo, { section: 'maritalStatus', value: 'married' }, null, u.jo);
    const done = await decideChange(ws, idOf(c), 'cancelled', { userId: u.jo }, { as: 'self', employeeId: jo._id });
    expect(done!.state).toBe('cancelled');
  });
});
