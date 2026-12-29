import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { IfscBranch, ifscBankName, ifscInList, ifscStatus, loadIfscFile, lookupIfsc } from './ifsc';
import * as bank from './bankPayments.service';
import { payAccessFor } from './payAccess';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsBankAccount } from './models/hrmsBank.model';
import { HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { generatePayrollRun } from './payroll.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const PAY = payAccessFor([H.PAYROLL.MANAGE]);
const admin = { id: String(new mongoose.Types.ObjectId()), role: 'admin', permissions: [] as string[] };
const member = { id: String(new mongoose.Types.ObjectId()), role: 'user', permissions: [] as string[] };
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hr = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;

const csv = (rows: string[]) =>
  Buffer.from(['BANK,IFSC,BRANCH,CENTRE,DISTRICT,STATE,ADDRESS,CONTACT,IMPS,RTGS,CITY,ISO3166,NEFT,MICR,UPI,SWIFT', ...rows].join('\n'));
const KOCHI = 'HDFC Bank,HDFC0001234,KOCHI MG ROAD,ERNAKULAM,ERNAKULAM,KERALA,"MG ROAD, KOCHI",,true,true,KOCHI,IN-KL,true,682240002,true,';
const OLD = 'State Bank of India,SBIN0000001,KOLKATA MAIN,KOLKATA,KOLKATA,WEST BENGAL,SAMRIDDHI BHAVAN,,true,true,KOLKATA,IN-WB,true,,true,';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await IfscBranch.syncIndexes();
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('IFSC lookup (AUT-270)', () => {
  it('knows codes from the shipped list and names the bank, including smaller banks that clear through another', () => {
    expect(ifscInList('HDFC0001234')).toBe(true);
    expect(ifscInList('SBIN0999999')).toBe(false);
    expect(ifscInList('ABCD0123456')).toBe(false);
    expect(ifscInList('HDFC1234')).toBe(false);
    expect(ifscBankName('HDFC0001234')).toBe('HDFC Bank');
    expect(ifscBankName('AKJB0000001')).toBe('Akola Janata Commercial Co-operative Bank');
  });

  it('works without the branch file: a known code gives the bank, an unknown one a warning', async () => {
    expect(await lookupIfsc('hdfc0001234')).toMatchObject({ ifsc: 'HDFC0001234', known: true, bank: 'HDFC Bank' });
    const unknown = await lookupIfsc('SBIN0999999');
    expect(unknown).toMatchObject({ known: false, bank: 'State Bank of India' });
    expect(unknown.warning).toMatch(/not in the bank branch list/);
    expect(await lookupIfsc('not a code')).toMatchObject({ known: null });
  });

  it('loads the release file for platform administrators, fills the branch, and marks codes a newer file drops as retired', async () => {
    await expect(loadIfscFile(csv([KOCHI]), 'IFSC.csv', 'v2.0.50', member)).rejects.toMatchObject({ statusCode: 403 });
    expect(await loadIfscFile(csv([KOCHI, OLD]), 'IFSC.csv', 'v2.0.50', admin)).toEqual({ rows: 2, retired: 0 });
    expect(await lookupIfsc('HDFC0001234')).toMatchObject({ known: true, bank: 'HDFC Bank', branch: 'KOCHI MG ROAD', city: 'KOCHI', state: 'KERALA', neft: true, rtgs: true, imps: true });

    expect(await loadIfscFile(csv([KOCHI]), 'IFSC.csv', 'v2.0.51', admin)).toEqual({ rows: 1, retired: 1 });
    const old = await lookupIfsc('SBIN0000001');
    expect(old).toMatchObject({ known: false, retired: true, branch: 'KOLKATA MAIN' });
    expect(old.warning).toMatch(/no longer in the bank branch list/);

    const status = await ifscStatus();
    expect(status).toMatchObject({ branches: 2, version: 'v2.0.51', stale: false, reminder: null });
    expect((await ifscStatus(new Date(Date.now() + 100 * 86_400_000))).stale).toBe(true);
  });

  it('fills bank and branch on employee bank details, and warns about an unknown code before the payment file', async () => {
    await loadIfscFile(csv([KOCHI]), 'IFSC.csv', 'v2.0.50', admin);
    const ana = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ana', joinedDate: new Date('2020-01-01'), annualCtc: 120_000, currency: 'INR' });
    const saved = await bank.setBankDetails(ws, String(ana._id), { accountName: 'Ana Rao', accountNumber: '501001234567', routingType: 'ifsc', routingCode: 'HDFC0001234' }, PAY, hr);
    expect(saved).toMatchObject({ bankName: 'HDFC Bank', branch: 'KOCHI MG ROAD' });
    expect((saved as { warning?: string }).warning).toBeUndefined();

    const typed = await bank.setBankDetails(ws, String(ana._id), { accountName: 'Ana Rao', accountNumber: '501001234567', routingType: 'ifsc', routingCode: 'SBIN0999999', bankName: 'SBI', branch: 'Nilambur' }, PAY, hr);
    expect(typed).toMatchObject({ bankName: 'SBI', branch: 'Nilambur' });
    expect((typed as { warning?: string }).warning).toMatch(/SBIN0999999/);
    expect(await HrmsBankAccount.countDocuments({ employeeId: ana._id })).toBe(1);

    await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
    const run = (await generatePayrollRun(ws, '2026-10', hr)) as { _id: unknown };
    const check = await bank.bankFilePreview(ws, String(run._id));
    expect(check.ready.map((r) => r.name)).toEqual(['Ana']);
    expect(check.ifscWarnings).toEqual([{ employeeId: String(ana._id), name: 'Ana', ifsc: 'SBIN0999999', retired: false, message: expect.stringMatching(/not in the bank branch list/) }]);
  });
});
