import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { autoPost } from '../ledger/ledger.service';
import { approveSettlement, cancelSettlement, editSettlement, listSettlements, mySettlement, paySettlement, prepareSettlement, settlementLetterHtml, updateSettlementRules } from './settlement.service';
import { decideLoan, recordPayout, requestLoan } from './loans.service';
import { upsertLeaveType } from './policy.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsLoan } from './models/hrmsLoan.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsSettlement } from './models/hrmsSettlement.model';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/domainNotify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../ledger/ledger.service', () => ({ ...jest.requireActual('../ledger/ledger.service'), autoPost: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';
let sam = '';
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
  await HrmsSettlement.createIndexes();
  (autoPost as jest.Mock).mockClear();
  org = new mongoose.Types.ObjectId();
  ws = String(org);
  for (const name of ['sam', 'hana', 'harry']) {
    const grant = name === 'hana' ? { permissionOverrides: { granted: [TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE] } } : {};
    u[name] = String((await User.create({ name, email: `${name}@x.test`, ...grant }))._id);
    await OrganizationMember.create({ organization: org, user: u[name], status: 'active' });
  }
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], leaveYearStartMonth: 1 });
  // 360,000 a year = 30,000 a month, all of it basic: a day of encashment is 1,000.
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  await upsertLeaveType(ws, { name: 'Earned', annualAllowance: 12, accrual: 'yearly', paid: true, encashable: true });
  await upsertLeaveType(ws, { name: 'Sick', annualAllowance: 6, accrual: 'yearly', paid: true });
  sam = String(
    (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'SAM', name: 'Sam', userId: u.sam, joinedDate: new Date('2020-01-01'), exitDate: new Date('2026-11-30'), annualCtc: 360_000, currency: 'INR' }))._id
  );
});

describe('full and final settlement (AUT-182)', () => {
  it("Sam's exit: encashment, notice recovery and a pending expense; Harry prepares, Hana approves, it is paid and posted, and Sam gets the letter", async () => {
    await HrmsPayrollAdjustment.create({ taskflowOrganizationId: org, employeeId: sam, period: '2026-11', lopDays: 4, kind: 'recovery', amount: 4000, currency: 'INR', reason: 'Notice shortfall: 4 days', source: 'notice' });
    const claim = await AccountExpense.create({ taskflowOrganizationId: org, reference: 'EXP-1', description: 'Client travel', amount: 1500, currency: 'INR', expenseDate: new Date('2026-11-20'), status: 'approved', reimbursable: true, submittedBy: u.sam });

    expect((await listSettlements(ws)).leavers.map((l) => l.name)).toEqual(['Sam']);
    const st = await prepareSettlement(ws, sam, u.harry);
    const line = (source: string) => st.lines.find((l) => l.source === source);
    expect(line('encashment')).toMatchObject({ name: 'Leave encashment: 12 days of Earned', amount: 12000, kind: 'earning' });
    expect(line('notice')).toMatchObject({ name: 'Notice shortfall: 4 days', amount: 4000, kind: 'deduction' });
    expect(line('expense')).toMatchObject({ amount: 1500, kind: 'earning', sourceId: String(claim._id) });
    expect(st.lines.some((l) => l.name.includes('Sick'))).toBe(false);
    expect(st.totals).toEqual({ earnings: 13500, deductions: 4000, net: 9500 });
    expect(st.notes[0].name).toMatch(/Final salary, Nov 2026 payroll/);
    // The notice shortfall is held by the settlement, so no payroll run takes it too.
    expect((await HrmsPayrollAdjustment.findOne({ employeeId: sam }).lean())!.payrollRunId).toEqual(st._id);

    await expect(approveSettlement(ws, idOf(st), u.harry)).rejects.toMatchObject({ statusCode: 403, message: /You prepared/ });
    await expect(approveSettlement(ws, idOf(st), u.sam)).rejects.toMatchObject({ statusCode: 403 });
    await expect(paySettlement(ws, idOf(st), { method: 'bank_transfer' }, u.harry)).rejects.toMatchObject({ statusCode: 409 });
    expect(await mySettlement(ws, { _id: sam })).toBeNull();
    const approved = await approveSettlement(ws, idOf(st), u.hana);
    expect(approved.status).toBe('approved');

    const paid = await paySettlement(ws, idOf(st), { method: 'bank_transfer', reference: 'UTR9', paidOn: '2026-12-05' }, u.harry);
    expect(paid.status).toBe('paid');
    expect((await AccountExpense.findById(claim._id).lean())!.status).toBe('paid');
    expect((await HrmsPayrollAdjustment.findOne({ employeeId: sam }).lean())!.status).toBe('applied');
    expect((autoPost as jest.Mock).mock.calls.map((c) => c[1])).toContain(`settlement ${st.number}`);

    const mine = await mySettlement(ws, { _id: sam });
    const html = settlementLetterHtml(mine as never, { name: 'Sam', employeeCode: 'SAM' }, 'Acme');
    expect(html).toContain('Net amount payable to you');
    expect(html).toContain('Leave encashment: 12 days of Earned');
  });

  it('takes what is still owed on an advance, and HR can waive a line with a reason', async () => {
    const loan = await requestLoan(ws, { employeeId: sam, amount: 6000, instalments: 3, reason: 'Rent' }, u.harry);
    await decideLoan(ws, idOf(loan), 'approved', { userId: u.hana });
    await recordPayout(ws, idOf(loan), { method: 'cash', paidOn: '2026-10-01' }, u.harry);
    const st = await prepareSettlement(ws, sam, u.harry);
    const owed = st.lines.find((l) => l.source === 'loan')!;
    expect(owed).toMatchObject({ amount: 6000, kind: 'deduction' });
    await expect(editSettlement(ws, idOf(st), { waivers: [{ key: owed.key, reason: '' }] }, u.harry)).rejects.toMatchObject({ statusCode: 400 });
    const edited = await editSettlement(ws, idOf(st), { manualLines: [{ name: 'Pay in lieu of notice', amount: 5000, kind: 'earning' }] }, u.harry);
    expect(edited.totals).toEqual({ earnings: 17000, deductions: 6000, net: 11000 });
    await approveSettlement(ws, idOf(st), u.hana);
    await paySettlement(ws, idOf(st), { method: 'cheque' }, u.harry);
    expect(await HrmsLoan.findById(idOf(loan)).lean()).toMatchObject({ status: 'closed', balance: 0 });
  });

  it('waits for the last day, adds gratuity where the rule applies, and cancelling lets go of what it held', async () => {
    await HrmsEmployee.updateOne({ _id: sam }, { $set: { exitDate: new Date(Date.now() + 10 * 86_400_000) } });
    await expect(prepareSettlement(ws, sam, u.harry)).rejects.toMatchObject({ statusCode: 400, message: /can be prepared from that day/ });
    await HrmsEmployee.updateOne({ _id: sam }, { $set: { exitDate: new Date('2026-11-30') } });
    await updateSettlementRules(ws, { gratuity: { enabled: true, minYears: 5, daysPerYear: 15, divisor: 26 } });
    await HrmsPayrollAdjustment.create({ taskflowOrganizationId: org, employeeId: sam, period: '2026-11', lopDays: 2, kind: 'recovery', amount: 2000, currency: 'INR', reason: 'Notice shortfall: 2 days', source: 'notice' });
    const st = await prepareSettlement(ws, sam, u.harry);
    // Six years and eleven months: 7 years × 15 days × 30,000 ÷ 26.
    expect(st.lines.find((l) => l.source === 'gratuity')).toMatchObject({ name: 'Gratuity: 7 years of service', amount: 121153.85 });
    await cancelSettlement(ws, idOf(st), { reason: 'Rehired' }, u.harry);
    expect((await HrmsPayrollAdjustment.findOne({ employeeId: sam }).lean())!.payrollRunId).toBeNull();
  });
});
