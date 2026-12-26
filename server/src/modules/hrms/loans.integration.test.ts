import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { changeRecovery, decideLoan, myLoans, outstandingLoans, recordPayout, requestLoan } from './loans.service';
import { generatePayrollRun, setPayrollRunStatus, updatePayrollSettings } from './payroll.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsLoan } from './models/hrmsLoan.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsSettings } from './models/hrmsPolicy.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../ledger/ledger.service', () => ({ ...jest.requireActual('../ledger/ledger.service'), autoPost: jest.fn() }));
jest.setTimeout(120_000);

const APPROVE = { permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE] };
let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';
let jo = '';
const u: Record<string, string> = {};
const idOf = (doc: unknown) => String((doc as { _id: unknown })._id);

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
  // Hana approves payroll; Harry runs it.
  for (const name of ['jo', 'hana', 'harry']) {
    const grant = name === 'hana' ? { permissionOverrides: { granted: [TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE] } } : {};
    u[name] = String((await User.create({ name, email: `${name}@x.test`, ...grant }))._id);
    await OrganizationMember.create({ organization: org, user: u[name], status: 'active' });
  }
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], leaveYearStartMonth: 1 });
  // 360,000 a year = 30,000 a month, all of it basic.
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  jo = String((await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'JO', name: 'Jo', userId: u.jo, joinedDate: new Date('2020-01-01'), annualCtc: 360_000, currency: 'INR' }))._id);
});

async function runMonth(period: string) {
  const draft = await generatePayrollRun(ws, period, u.harry);
  await setPayrollRunStatus(ws, idOf(draft), 'finalized', u.hana, APPROVE);
  return HrmsPayrollRun.findById(idOf(draft)).lean();
}

describe('salary advances and loans (AUT-187)', () => {
  it('Jo asks for a 3-instalment advance, Hana approves, and the next three payrolls take it back', async () => {
    const asked = await requestLoan(ws, { employeeId: jo, kind: 'advance', amount: 9000, instalments: 3, reason: 'Moving house' }, u.jo);
    expect(asked).toMatchObject({ status: 'pending', number: 'LN-0001', amount: 9000, instalmentAmount: 3000, balance: 9000, currency: 'INR' });
    // Jo cannot approve her own.
    await expect(decideLoan(ws, idOf(asked), 'approved', { userId: u.jo })).rejects.toMatchObject({ statusCode: 403 });
    const approved = await decideLoan(ws, idOf(asked), 'approved', { userId: u.hana });
    expect(approved?.status).toBe('approved');
    await expect(recordPayout(ws, idOf(asked), { method: 'nope' }, u.harry)).rejects.toMatchObject({ statusCode: 400 });
    const paid = await recordPayout(ws, idOf(asked), { method: 'bank_transfer', reference: 'UTR123', paidOn: '2026-01-10' }, u.harry);
    expect(paid).toMatchObject({ status: 'active', startPeriod: '2026-02' });

    // January was paid before: nothing taken.
    const jan = await generatePayrollRun(ws, '2026-01', u.harry);
    expect(jan?.payslips[0].loanRecoveries).toEqual([]);

    for (const [period, balance] of [['2026-02', 6000], ['2026-03', 3000], ['2026-04', 0]] as const) {
      const run = await runMonth(period);
      const slip = run!.payslips[0];
      expect(slip.loanRecoveries).toEqual([expect.objectContaining({ number: 'LN-0001', amount: 3000 })]);
      expect(slip.deductions).toEqual(expect.arrayContaining([{ name: 'Advance recovery LN-0001', amount: 3000 }]));
      expect(slip.net).toBe(27000);
      expect((await HrmsLoan.findById(idOf(asked)).lean())!.balance).toBe(balance);
    }
    const done = await HrmsLoan.findById(idOf(asked)).lean();
    expect(done).toMatchObject({ status: 'closed', balance: 0 });
    expect(done!.recoveries.map((r) => [r.period, r.status])).toEqual([['2026-02', 'recovered'], ['2026-03', 'recovered'], ['2026-04', 'recovered']]);
    // May has nothing left to take.
    expect((await generatePayrollRun(ws, '2026-05', u.harry))?.payslips[0].loanRecoveries).toEqual([]);
  });

  it('keeps to the policy: the limit, probation and the most instalments', async () => {
    // One month of net pay (30,000) by default.
    await expect(requestLoan(ws, { employeeId: jo, amount: 30001, instalments: 2, reason: 'Car' }, u.jo)).rejects.toMatchObject({ statusCode: 400, message: /over the limit/ });
    await requestLoan(ws, { employeeId: jo, amount: 20000, instalments: 2, reason: 'Car' }, u.jo);
    await expect(requestLoan(ws, { employeeId: jo, amount: 15000, instalments: 2, reason: 'More' }, u.jo)).rejects.toMatchObject({ message: /up to 10000/ });
    await expect(requestLoan(ws, { employeeId: jo, amount: 100, instalments: 13, reason: 'Long' }, u.jo)).rejects.toMatchObject({ message: /At most 12 instalments/ });
    await updatePayrollSettings(ws, { loans: { limits: [{ level: '', maxMonthsOfPay: 1 }, { level: 'Senior', maxMonthsOfPay: 3 }] } });
    await HrmsEmployee.updateOne({ _id: jo }, { $set: { level: 'Senior' } });
    expect((await myLoans(ws, (await HrmsEmployee.findById(jo).lean())!)).policy).toMatchObject({ monthsOfPay: 3, limit: 90000, available: 70000 });
    await HrmsEmployee.updateOne({ _id: jo }, { $set: { status: 'probation' } });
    await expect(requestLoan(ws, { employeeId: jo, amount: 100, instalments: 1, reason: 'x' }, u.jo)).rejects.toMatchObject({ message: /probation/ });
  });

  it('whoever asked for someone cannot approve it, and the approver may change the terms', async () => {
    await updatePayrollSettings(ws, { loans: { interestRate: 12, limits: [{ level: '', maxMonthsOfPay: 2 }] } });
    const asked = await requestLoan(ws, { employeeId: jo, kind: 'loan', amount: 12000, instalments: 6, reason: 'Course fees' }, u.harry);
    expect(asked).toMatchObject({ interestRate: 12, interest: 720, totalRepayable: 12720, instalmentAmount: 2120 });
    await expect(decideLoan(ws, idOf(asked), 'approved', { userId: u.harry })).rejects.toMatchObject({ statusCode: 403, message: /someone else/ });
    const approved = await decideLoan(ws, idOf(asked), 'approved', { userId: u.hana }, { instalments: 12, interestRate: 0 });
    expect(approved).toMatchObject({ instalments: 12, interest: 0, totalRepayable: 12000, instalmentAmount: 1000, balance: 12000 });
  });

  it('HR can pause recovery with a reason, and what is left shows for the final settlement', async () => {
    const l = await requestLoan(ws, { employeeId: jo, amount: 6000, instalments: 2, reason: 'Medical' }, u.jo);
    await decideLoan(ws, idOf(l), 'approved', { userId: u.hana });
    await recordPayout(ws, idOf(l), { method: 'cash', paidOn: '2026-01-05' }, u.harry);
    await expect(changeRecovery(ws, idOf(l), { paused: true }, u.harry)).rejects.toMatchObject({ message: /reason/ });
    await changeRecovery(ws, idOf(l), { paused: true, reason: 'Jo is on unpaid leave' }, u.harry);
    expect((await generatePayrollRun(ws, '2026-02', u.harry))?.payslips[0].loanRecoveries).toEqual([]);
    await changeRecovery(ws, idOf(l), { paused: false, instalmentAmount: 1500, reason: 'Back at work, smaller instalments' }, u.harry);
    // A draft holds the instalment, so the settlement sees it as held.
    await generatePayrollRun(ws, '2026-03', u.harry);
    expect(await outstandingLoans(org, jo)).toEqual([expect.objectContaining({ number: 'LN-0001', balance: 6000, held: 1500 })]);
    const changes = (await HrmsLoan.findById(idOf(l)).lean())!.changes.map((c) => c.what);
    expect(changes).toEqual(['Recovery paused', 'Recovery restarted; Instalment 3000 → 1500']);
  });

  it('refuses to finalize when a held instalment changed after the draft', async () => {
    const l = await requestLoan(ws, { employeeId: jo, amount: 6000, instalments: 2, reason: 'Rent deposit' }, u.jo);
    await decideLoan(ws, idOf(l), 'approved', { userId: u.hana });
    await recordPayout(ws, idOf(l), { method: 'other', paidOn: '2026-01-05' }, u.harry);
    const draft = await generatePayrollRun(ws, '2026-02', u.harry);
    await changeRecovery(ws, idOf(l), { paused: true, reason: 'Hold for now' }, u.harry);
    await expect(setPayrollRunStatus(ws, idOf(draft), 'finalized', u.hana, APPROVE)).rejects.toMatchObject({ statusCode: 409, message: /Advances or loans changed/ });
  });
});
