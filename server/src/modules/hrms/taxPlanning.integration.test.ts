import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { generatePayrollRun } from './payroll.service';
import { addProof, myTax, reviewItem, saveDeclaration, saveYear, yearStatement } from './taxPlanning.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsStatutoryRule } from './models/hrmsStatutoryRule.model';
import { HrmsTaxDeclaration } from './models/hrmsTax.model';
import { HrmsSettings } from './models/hrmsPolicy.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../uploads/files.service', () => ({ saveUpload: jest.fn().mockResolvedValue({ key: 'k/proof.pdf', originalName: 'proof.pdf', mimeType: 'application/pdf', size: 5 }) }));
jest.setTimeout(120_000);

const DAY = 86_400_000;
let mongo: MongoMemoryServer;
let ws = '';
let org: mongoose.Types.ObjectId;
let jo: InstanceType<typeof HrmsEmployee>;
let hana = '';
let yearId = '';
const taxOf = (run: unknown) => ((run as { payslips: Array<{ statutory: Array<{ code: string; employee: number }> }> }).payslips[0].statutory.find((l) => l.code === 'TDS')?.employee ?? 0);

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
  await mongoose.connection.dropDatabase();
  const owner = await User.create({ name: 'owner', email: 'o@x.test' });
  org = (await Organization.create({ name: 'Acme', slug: 'acme', createdBy: owner._id }))._id as mongoose.Types.ObjectId;
  ws = String(org);
  hana = String((await User.create({ name: 'hana', email: 'h@x.test' }))._id);
  const joUser = await User.create({ name: 'jo', email: 'j@x.test' });
  jo = await HrmsEmployee.create({ taskflowOrganizationId: org, userId: joUser._id, employeeCode: 'E1', name: 'Jo', joinedDate: new Date('2025-01-01'), annualCtc: 1200000, currency: 'INR' });
  await HrmsSettings.create({ taskflowOrganizationId: org, weekendDays: [0, 6], leaveYearStartMonth: 1 });
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  await HrmsStatutoryRule.create({ taskflowOrganizationId: org, code: 'TDS', name: 'Income tax', basis: 'gross', calc: 'progressive', slabs: [{ from: 0, employeeRate: 10 }], active: true });
  const y = await saveYear(
    ws,
    null,
    {
      label: '2026-27',
      startPeriod: '2026-04',
      taxRuleCode: 'tds',
      declarationOpens: new Date(Date.now() - DAY).toISOString(),
      declarationCloses: new Date(Date.now() + 30 * DAY).toISOString(),
      proofOpens: new Date(Date.now() - DAY).toISOString(),
      proofCloses: new Date(Date.now() + 30 * DAY).toISOString(),
      regimes: [{ code: 'old', name: 'Old', bands: [{ from: 0, to: 250000, rate: 0 }, { from: 250000, to: 500000, rate: 5 }, { from: 500000, to: 1000000, rate: 20 }, { from: 1000000, rate: 30 }], standardDeduction: 50000, cessPercent: 4 }],
      sections: [{ code: '80C', name: 'Investments', limit: 150000, regimes: ['old'] }],
    },
    hana
  );
  yearId = String(y._id);
});

describe('tax planning (AUT-186)', () => {
  it('uses the declaration for the month’s tax, and a rejected proof raises it again', async () => {
    const before = taxOf(await generatePayrollRun(ws, '2026-05', hana));
    // No April run: 1,00,000 now + 10 more months = 11,00,000 projected − 50,000 standard = 10,50,000 taxable
    // → 1,27,500 + 4% cess = 1,32,600 for the year, over the 11 months left.
    expect(before).toBe(Math.round(132600 / 11));
    await saveDeclaration(ws, jo, yearId, { regime: 'old', items: [{ section: '80C', declared: 150000, description: 'Provident fund' }] }, String(jo.userId));
    const declared = await generatePayrollRun(ws, '2026-05', hana);
    expect(taxOf(declared)).toBeLessThan(before);
    expect((declared as { payslips: Array<{ taxProjection?: { deductions: number } }> }).payslips[0].taxProjection?.deductions).toBe(150000);

    const d = await HrmsTaxDeclaration.findOne({ employeeId: jo._id }).lean();
    const itemId = String(d!.items[0]._id);
    await addProof(ws, jo, yearId, itemId, { amount: 150000 }, { buffer: Buffer.from('%PDF'), originalName: 'proof.pdf', mimeType: 'application/pdf' }, String(jo.userId));
    await expect(reviewItem(ws, String(d!._id), itemId, { status: 'verified' }, String(jo.userId), null)).rejects.toThrow('your own');
    await reviewItem(ws, String(d!._id), itemId, { status: 'rejected', note: 'Receipt is unreadable' }, hana, null);
    expect(taxOf(await generatePayrollRun(ws, '2026-05', hana))).toBe(before);
    const mine = await myTax(ws, jo);
    expect(mine.years[0].declaration!.items[0]).toMatchObject({ status: 'rejected', reviewNote: 'Receipt is unreadable' });
    expect(JSON.stringify(mine)).not.toContain('k/proof.pdf');
  });

  it('gives a yearly statement of pay and tax by month', async () => {
    await generatePayrollRun(ws, '2026-04', hana);
    await HrmsPayrollRun.updateOne({ period: '2026-04' }, { $set: { status: 'finalized' } });
    const s = await yearStatement(ws, jo._id, yearId);
    expect(s.months).toHaveLength(1);
    expect(s.gross).toBe(100000);
    expect(s.taxDeducted).toBeGreaterThan(0);
  });
});
