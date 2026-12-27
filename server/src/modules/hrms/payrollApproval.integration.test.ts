import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { generatePayrollRun, setPayrollRunStatus, setPayslipAdjustments } from './payroll.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { ApprovalPolicy, ApprovalRequest } from '../approvals/approval.models';
import { CurrencyExchangeRate } from '../core/models/currencyExchangeRate.model';
import { cashPosition } from '../insights/profitability';
import { Role } from '../roles/role.model';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { migratePayrollApproveIfNeeded, payrollApproveToKeep } from '../../migrations/migrateDataScopes';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const P = TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL;
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hana = String(new mongoose.Types.ObjectId()); // prepares payroll
const farah = String(new mongoose.Types.ObjectId()); // approves payroll
const clerk = String(new mongoose.Types.ObjectId()); // manages payroll, can't approve
const approver = { permissions: [P.APPROVE] };
const manager = { permissions: [P.MANAGE] };
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 23, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ana', joinedDate: new Date('2025-01-01'), annualCtc: 120_000, currency: 'INR' });
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

const idOf = (run: unknown) => String((run as { _id: unknown })._id);

describe('payroll approval is separate from preparation (AUT-43)', () => {
  it('records who prepared the run, and they cannot approve it', async () => {
    const run = await generatePayrollRun(ws, '2026-12', hana);
    expect(String((await HrmsPayrollRun.findById(idOf(run)).lean())!.preparedBy)).toBe(hana);
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', hana, { permissions: [P.MANAGE, P.APPROVE] })).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/You prepared this payroll run/),
    });
  });

  it('needs the approve permission to finalize', async () => {
    const run = await generatePayrollRun(ws, '2026-12', hana);
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', clerk, manager)).rejects.toMatchObject({ statusCode: 403, message: expect.stringMatching(/approve payroll permission/) });
    const done = await setPayrollRunStatus(ws, idOf(run), 'finalized', farah, approver);
    expect(done).toMatchObject({ status: 'finalized' });
    expect(String(done!.finalizedBy)).toBe(farah);
    // Paying out an approved run is a payroll manager's job.
    expect(await setPayrollRunStatus(ws, idOf(run), 'paid', hana, manager)).toMatchObject({ status: 'paid' });
  });

  it('whoever changes the draft last counts as its preparer', async () => {
    const run = await generatePayrollRun(ws, '2026-12', hana);
    const emp = (await HrmsEmployee.findOne({ name: 'Ana' }).lean())!;
    // Farah adjusts a payslip, so she has now prepared it and can no longer approve it.
    await setPayslipAdjustments(ws, idOf(run), String(emp._id), [{ name: 'Bonus', amount: 500, kind: 'earning' }], farah);
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', farah, approver)).rejects.toMatchObject({ statusCode: 403 });
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', hana, approver)).resolves.toMatchObject({ status: 'finalized' });
  });

  it('with a payroll approval chain on, the chain does the approving', async () => {
    // The chain's approver must be an active member of the workspace.
    await User.create({ _id: farah, email: 'farah@example.com', name: 'Farah', password: 'Passw0rd!x', mustChangePassword: false });
    await OrganizationMember.create({ organization: org, user: farah, role: 'org_member', status: 'active' });
    await ApprovalPolicy.create({ taskflowOrganizationId: org, recordType: 'payroll', enabled: true, steps: [{ name: 'Finance', kind: 'users', userIds: [farah] }] });
    const run = await generatePayrollRun(ws, '2026-12', hana);
    // The first try sends it to the chain instead of finalizing.
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', hana, manager)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Sent for approval/) });
    expect((await HrmsPayrollRun.findById(idOf(run)).lean())!.status).toBe('draft');
  });

  it('existing payroll roles get the approve permission once', async () => {
    expect(payrollApproveToKeep([P.MANAGE])).toEqual([P.APPROVE]);
    expect(payrollApproveToKeep([P.READ])).toEqual([]);
    expect(payrollApproveToKeep([P.MANAGE, P.APPROVE])).toEqual([]);
    const payrollRole = await Role.create({ name: 'Payroll', permissions: [P.MANAGE] });
    const reader = await Role.create({ name: 'Reader', permissions: [P.READ] });
    expect((await migratePayrollApproveIfNeeded()).roles).toBe(1);
    expect((await Role.findById(payrollRole._id).lean())!.permissions).toContain(P.APPROVE);
    expect((await Role.findById(reader._id).lean())!.permissions).not.toContain(P.APPROVE);
    expect(await migratePayrollApproveIfNeeded()).toEqual({ roles: 0, users: 0 });
  });
});

describe('a run that pays in several currencies is weighed as a whole (AUT-220)', () => {
  const cfo = String(new mongoose.Types.ObjectId());
  const member = async (id: string, email: string) => {
    await User.create({ _id: id, email, name: email, password: 'Passw0rd!x', mustChangePassword: false });
    await OrganizationMember.create({ organization: org, user: id, role: 'org_member', status: 'active' });
  };
  beforeEach(async () => {
    // Ana and Bo are paid in INR (the main currency), Cy is paid far more in USD, the workspace's base currency.
    await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E2', name: 'Bo', joinedDate: new Date('2025-01-01'), annualCtc: 120_000, currency: 'INR' });
    await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E3', name: 'Cy', joinedDate: new Date('2025-01-01'), annualCtc: 1_200_000, currency: 'USD' });
  });
  const nets = async (runId: string) => {
    const run = (await HrmsPayrollRun.findById(runId).lean())!;
    const of = (c: string) => run.totalsByCurrency.find((t) => t.currency === c)!.net!;
    return { run, inr: of('INR'), usd: of('USD') };
  };

  it('the approval amount counts every currency, so a step above an amount applies, and the title lists each', async () => {
    await member(farah, 'farah@example.com');
    await member(cfo, 'cfo@example.com');
    await CurrencyExchangeRate.create({ taskflowOrganizationId: org, currencyCode: 'INR', rateToUsd: 0.012 });
    await ApprovalPolicy.create({
      taskflowOrganizationId: org,
      recordType: 'payroll',
      enabled: true,
      steps: [{ name: 'Finance', kind: 'users', userIds: [farah] }, { name: 'CFO', kind: 'users', userIds: [cfo], aboveAmount: 50_000 }],
    });
    const run = await generatePayrollRun(ws, '2026-12', hana);
    const { run: saved, inr, usd } = await nets(idOf(run));
    // The main currency alone is well under the CFO's amount.
    expect(saved.totals?.currency).toBe('INR');
    expect(saved.totals?.net).toBeLessThan(50_000);

    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', hana, manager)).rejects.toMatchObject({ statusCode: 409 });
    const req = (await ApprovalRequest.findOne({ recordType: 'payroll' }).lean())!;
    expect(req.currency).toBe('USD');
    expect(req.amount).toBeCloseTo(usd + inr * 0.012, 1);
    expect(req.steps.map((st) => st.name)).toEqual(['Finance', 'CFO']);
    expect(req.title).toMatch(/^Payroll 2026-12 \(INR [\d,.]+ \+ USD [\d,.]+\)$/);
  });

  it('says which exchange rate is missing instead of weighing part of the run', async () => {
    await member(farah, 'farah@example.com');
    await ApprovalPolicy.create({ taskflowOrganizationId: org, recordType: 'payroll', enabled: true, steps: [{ name: 'Finance', kind: 'users', userIds: [farah] }] });
    const run = await generatePayrollRun(ws, '2026-12', hana);
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', hana, manager)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/exchange rate for INR to USD/) });
    expect(await ApprovalRequest.countDocuments()).toBe(0);
  });

  it('the cash forecast counts every currency of the last run, and lists any it could not convert', async () => {
    const run = await generatePayrollRun(ws, '2026-12', hana);
    await setPayrollRunStatus(ws, idOf(run), 'finalized', farah, approver);
    const { inr, usd } = await nets(idOf(run));

    const without = (await cashPosition(ws)).next30;
    expect(without.payrollEstimate).toBe(usd);
    expect(without.payrollCurrenciesWithoutRate).toEqual(['INR']);

    await CurrencyExchangeRate.create({ taskflowOrganizationId: org, currencyCode: 'INR', rateToUsd: 0.012 });
    const withRate = (await cashPosition(ws)).next30;
    expect(withRate.payrollEstimate).toBeCloseTo(usd + inr * 0.012, 1);
    expect(withRate.expectedOut).toBeCloseTo(usd + inr * 0.012, 1);
    expect(withRate.payrollByCurrency.map((r) => r.currency)).toEqual(['INR', 'USD']);
    expect(withRate.payrollCurrenciesWithoutRate).toEqual([]);
  });
});
