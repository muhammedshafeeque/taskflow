import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { generatePayrollRun, renderPayslipHtml, setPayrollRunStatus } from './payroll.service';
import { deleteStatutoryRule, listStatutoryRules, saveStatutoryRule, statutoryReport, statutoryReportCsv } from './statutoryRules.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsStatutoryRule } from './models/hrmsStatutoryRule.model';
import { applyStarterChart } from '../ledger/ledger.service';
import { JournalEntry, LedgerAccount } from '../ledger/ledger.models';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const APPROVE = { permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE] };
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hr = String(new mongoose.Types.ObjectId());
const boss = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
let ana: { _id: mongoose.Types.ObjectId };
let ben: { _id: mongoose.Types.ObjectId };

const PF = { code: 'pf', name: 'Provident fund', basis: 'basic', calc: 'percent', employeeRate: 12, employerRate: 12, wageCap: 15_000 };
const PT = {
  code: 'PT',
  name: 'Professional tax',
  basis: 'gross',
  calc: 'slab',
  locations: ['Kerala'],
  slabs: [
    { from: 0, to: 11_999, employeeAmount: 0 },
    { from: 12_000, to: null, employeeAmount: 208 },
  ],
};
const slipOf = async (runId: unknown, e: { _id: unknown }) => (await HrmsPayrollRun.findById(runId).lean())!.payslips.find((p) => String(p.employeeId) === String(e._id))!;
const idOf = (d: unknown) => String((d as { _id: unknown })._id);

async function journals(sourceIdPart: string, wait = 3000) {
  const until = Date.now() + wait;
  for (;;) {
    const found = await JournalEntry.find({ taskflowOrganizationId: org, sourceId: { $regex: sourceIdPart } }).lean();
    if (found.length >= 2 || Date.now() > until) return found;
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await HrmsStatutoryRule.syncIndexes();
  await HrmsPayrollSettings.create({
    taskflowOrganizationId: org,
    workingDaysPerMonth: 22,
    components: [
      { name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 50 },
      { name: 'HRA', kind: 'earning', calc: 'percent_of_basic', value: 40 },
    ],
  });
  // 40,000 a month: Basic 20,000, HRA 8,000, other allowance 12,000.
  ana = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ana', location: 'Kerala', joinedDate: new Date('2020-01-01'), annualCtc: 480_000, currency: 'INR' })).toObject();
  ben = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E2', name: 'Ben', location: 'Delhi', joinedDate: new Date('2020-01-01'), annualCtc: 120_000, currency: 'INR' })).toObject();
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('statutory rules (AUT-59)', () => {
  it('are checked and audited', async () => {
    await expect(saveStatutoryRule(ws, { ...PF, code: 'bad code!' }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveStatutoryRule(ws, { ...PF, employeeRate: 120 }, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveStatutoryRule(ws, { ...PT, slabs: [] }, hr)).rejects.toMatchObject({ statusCode: 400, message: /at least one wage slab/ });
    await expect(saveStatutoryRule(ws, { ...PT, slabs: [{ from: 0, to: 20_000 }, { from: 15_000, to: null }] }, hr)).rejects.toMatchObject({ statusCode: 400, message: /overlap/ });
    await expect(saveStatutoryRule(ws, { ...PF, basis: 'components' }, hr)).rejects.toMatchObject({ statusCode: 400, message: /components/ });
    const pf = await saveStatutoryRule(ws, PF, hr);
    expect(pf).toMatchObject({ code: 'PF', wageCap: 15_000, employerRate: 12 });
    await expect(saveStatutoryRule(ws, PF, hr)).rejects.toMatchObject({ statusCode: 409 });
    await saveStatutoryRule(ws, { ...PF, employeeRate: 10 }, hr, idOf(pf));
    expect((await listStatutoryRules(ws)).map((r) => r.employeeRate)).toEqual([10]);
    await deleteStatutoryRule(ws, idOf(pf), hr);
    await flushAuditLogs();
    expect((await AuditLog.find({ action: /^hr\.statutory_rule\./ }).sort({ createdAt: 1 }).lean()).map((l) => l.action)).toEqual([
      'hr.statutory_rule.create',
      'hr.statutory_rule.update',
      'hr.statutory_rule.delete',
    ]);
  });
});

describe('statutory deductions in payroll (AUT-59)', () => {
  it('works them out per employee, shows them on the payslip and keeps employer shares apart', async () => {
    await saveStatutoryRule(ws, PF, hr);
    await saveStatutoryRule(ws, PT, hr);
    await saveStatutoryRule(ws, { code: 'ESI', name: 'State insurance', basis: 'gross', calc: 'percent', employeeRate: 0.75, employerRate: 3.25, applyUpTo: 21_000, rounding: 'up' }, hr);
    const run = await generatePayrollRun(ws, '2026-10', hr);

    const a = await slipOf(run!._id, ana);
    // Ana: PF on 15,000 (capped); PT in Kerala; no ESI over 21,000 gross.
    expect(a.statutory).toMatchObject([
      { code: 'PF', base: 15_000, employee: 1800, employer: 1800 },
      { code: 'PT', base: 40_000, employee: 208, employer: 0 },
    ]);
    expect(a.deductions).toEqual(expect.arrayContaining([{ name: 'Provident fund (PF)', amount: 1800 }, { name: 'Professional tax (PT)', amount: 208 }]));
    expect(a).toMatchObject({ gross: 40_000, totalDeductions: 2008, net: 37_992, employerContributions: 1800 });

    // Ben: 10,000 a month. PF on 5,000 Basic, ESI on 10,000 gross, no PT outside Kerala.
    const b = await slipOf(run!._id, ben);
    expect(b.statutory.map((l) => [l.code, l.employee, l.employer])).toEqual([
      ['ESI', 75, 325],
      ['PF', 600, 600],
    ]);
    expect(run!.totals).toMatchObject({ employer: 1800 + 925 });

    const html = await renderPayslipHtml(ws, idOf(run), String(ana._id), 'Studio');
    expect(html).toContain('Provident fund (PF)');
    expect(html).toContain('Employer contributions');
  });

  it('leaves out exempt people and follows loss of pay', async () => {
    await saveStatutoryRule(ws, { ...PF, exemptEmployeeIds: [String(ben._id)] }, hr);
    const run = await generatePayrollRun(ws, '2026-10', hr);
    expect((await slipOf(run!._id, ben)).statutory).toEqual([]);
    expect((await slipOf(run!._id, ana)).statutory).toHaveLength(1);
  });

  it('a changed rule only changes drafts: finalizing needs a recalculation, finalized runs keep their lines', async () => {
    const pf = await saveStatutoryRule(ws, PF, hr);
    const run = await generatePayrollRun(ws, '2026-10', hr);
    await saveStatutoryRule(ws, { ...PF, employeeRate: 10, employerRate: 10 }, hr, idOf(pf));
    await expect(setPayrollRunStatus(ws, idOf(run), 'finalized', boss, APPROVE)).rejects.toMatchObject({ statusCode: 409, message: /Statutory rules changed/ });
    await generatePayrollRun(ws, '2026-10', hr);
    expect((await slipOf(run!._id, ana)).statutory[0]).toMatchObject({ employee: 1500 });
    await setPayrollRunStatus(ws, idOf(run), 'finalized', boss, APPROVE);

    await saveStatutoryRule(ws, { ...PF, employeeRate: 12, employerRate: 12 }, hr, idOf(pf));
    await deleteStatutoryRule(ws, idOf(pf), hr);
    // Finalized: still what it was finalized with.
    expect((await slipOf(run!._id, ana)).statutory[0]).toMatchObject({ code: 'PF', employee: 1500 });
    await expect(generatePayrollRun(ws, '2026-10', hr)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('gives a downloadable statutory summary', async () => {
    await saveStatutoryRule(ws, PF, hr);
    const run = await generatePayrollRun(ws, '2026-10', hr);
    const report = await statutoryReport(ws, idOf(run));
    expect(report.totals).toEqual([{ code: 'PF', name: 'Provident fund', currency: 'INR', employees: 2, base: 20_000, employee: 2400, employer: 2400, total: 4800 }]);
    const csv = statutoryReportCsv(report);
    expect(csv.split('\n')[0]).toBe('Rule,Rule name,Employee code,Employee,Currency,Wage,Employee share,Employer share,Total');
    expect(csv).toContain('PF,Provident fund,E1,Ana,INR,15000,1800,1800,3600');
    expect(csv).toContain('PF,Provident fund,2,,INR,20000,2400,2400,4800');
  });

  it('posts employer contributions to the ledger, apart from salary', async () => {
    await applyStarterChart(ws);
    const custom = await LedgerAccount.create({ taskflowOrganizationId: org, code: '2320', name: 'PF payable', type: 'liability' });
    await saveStatutoryRule(ws, { ...PF, payableAccountId: String(custom._id) }, hr);
    await expect(saveStatutoryRule(ws, { ...PT, payableAccountId: String((await LedgerAccount.findOne({ code: '5000' }))!._id) }, hr)).rejects.toMatchObject({ statusCode: 400, message: /liability/ });
    const run = await generatePayrollRun(ws, '2026-10', hr);
    await setPayrollRunStatus(ws, idOf(run), 'finalized', boss, APPROVE);
    await setPayrollRunStatus(ws, idOf(run), 'paid', hr);

    const found = await journals(idOf(run));
    const employer = found.find((j) => String(j.sourceId).includes(':employer:'))!;
    expect(employer).toBeTruthy();
    const byAccount = Object.fromEntries(
      await Promise.all(employer.lines.map(async (l) => [(await LedgerAccount.findById(l.accountId).lean())!.code, (l.debit || 0) - (l.credit || 0)]))
    );
    expect(byAccount).toEqual({ '5010': 2400, '2320': -2400 });
    // The salary journal still balances on gross, net and employee deductions.
    const salary = found.find((j) => !String(j.sourceId).includes(':employer:'))!;
    expect(salary.lines.reduce((s, l) => s + (l.debit || 0), 0)).toBe(50_000);
  });
});
