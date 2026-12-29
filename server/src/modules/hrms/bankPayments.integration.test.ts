import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as bank from './bankPayments.service';
import { generatePayrollRun, setPayrollRunStatus } from './payroll.service';
import { deleteEmployee, listEmployees } from './hrms.service';
import { payAccessFor } from './payAccess';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsBankAccount, HrmsBankFile } from './models/hrmsBank.model';
import { encryptSecret } from '../../utils/secretCrypto';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import type { Reach } from './dataScope';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const PAY = payAccessFor([H.PAYROLL.MANAGE]);
const SEE_ONLY = payAccessFor([H.PAYROLL.READ]);
const NONE = payAccessFor([H.EMPLOYEE.LIST]);
const APPROVE = { permissions: [H.PAYROLL.APPROVE] };
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hr = String(new mongoose.Types.ObjectId());
const boss = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
let ana: { _id: mongoose.Types.ObjectId };
let ben: { _id: mongoose.Types.ObjectId };
let cy: { _id: mongoose.Types.ObjectId };

const ANA_BANK = { accountName: 'Ana Rao', accountNumber: '5010 0123 4567', routingType: 'ifsc', routingCode: 'hdfc0001234', bankName: 'HDFC Bank', branch: 'Kochi' };
const idOf = (d: unknown) => String((d as { _id: unknown })._id);

async function finalizedRun() {
  const run = await generatePayrollRun(ws, '2026-10', hr);
  await setPayrollRunStatus(ws, idOf(run), 'finalized', boss, APPROVE);
  return idOf(run);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await HrmsBankAccount.syncIndexes();
  await HrmsPayrollSettings.create({ taskflowOrganizationId: org, workingDaysPerMonth: 22, components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 100 }] });
  ana = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ana', email: 'ana@x.test', joinedDate: new Date('2020-01-01'), annualCtc: 120_000, currency: 'INR' })).toObject();
  ben = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E2', name: 'Ben', joinedDate: new Date('2020-01-01'), annualCtc: 60_000, currency: 'INR' })).toObject();
  cy = (await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E3', name: 'Cy', joinedDate: new Date('2020-01-01'), annualCtc: 24_000, currency: 'USD' })).toObject();
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('bank details (AUT-60)', () => {
  it('are checked, encrypted, shown masked, and only to people with pay rights', async () => {
    await expect(bank.setBankDetails(ws, String(ana._id), { ...ANA_BANK, routingCode: 'HDFC1234' }, PAY, hr)).rejects.toMatchObject({ statusCode: 400, message: /IFSC/ });
    await expect(bank.setBankDetails(ws, String(ana._id), { ...ANA_BANK, accountNumber: '12' }, PAY, hr)).rejects.toMatchObject({ statusCode: 400 });
    await expect(bank.setBankDetails(ws, String(ana._id), { ...ANA_BANK, iban: 'GB00 WEST 1234 5698 7654 32' }, PAY, hr)).rejects.toMatchObject({ statusCode: 400, message: /IBAN/ });
    await expect(bank.setBankDetails(ws, String(ana._id), ANA_BANK, SEE_ONLY, hr)).rejects.toMatchObject({ statusCode: 403 });

    const saved = await bank.setBankDetails(ws, String(ana._id), { ...ANA_BANK, iban: 'GB82 WEST 1234 5698 7654 32' }, PAY, hr);
    expect(saved).toMatchObject({ accountNumber: '••••4567', routingCode: 'HDFC0001234', hasIban: true });
    const stored = await HrmsBankAccount.findOne({ employeeId: ana._id }).lean();
    expect(JSON.stringify(stored)).not.toContain('501001234567');
    expect(stored?.last4).toBe('4567');

    const list = await bank.listBankDetails(ws, SEE_ONLY);
    expect(list.find((r) => r.name === 'Ana')?.bank).toMatchObject({ accountNumber: '••••4567' });
    expect(list.find((r) => r.name === 'Ben')?.bank).toBeNull();
    await expect(bank.listBankDetails(ws, NONE)).rejects.toMatchObject({ statusCode: 403 });
    expect(await bank.getBankDetails(ws, String(ana._id), SEE_ONLY, hr)).toMatchObject({ accountNumber: '501001234567', iban: 'GB82WEST12345698765432' });

    // Never on the employee record, so employee screens can't show it.
    const employees = await listEmployees(ws, {}, [H.EMPLOYEE.LIST, H.PAYROLL.MANAGE]);
    expect(JSON.stringify(employees)).not.toMatch(/4567|HDFC/);

    // Scoped HR only reaches their people.
    const reach: Reach = { level: 'team', employeeIds: new Set([String(ben._id)]), userIds: new Set(), departments: [] };
    await expect(bank.getBankDetails(ws, String(ana._id), PAY, hr, reach)).rejects.toMatchObject({ statusCode: 404 });
    expect((await bank.listBankDetails(ws, PAY, reach)).map((r) => r.name)).toEqual(['Ben']);
  });

  it('audits every change and look, without the numbers', async () => {
    await bank.setBankDetails(ws, String(ana._id), ANA_BANK, PAY, hr);
    await bank.setBankDetails(ws, String(ana._id), { ...ANA_BANK, accountNumber: '50100999888877' }, PAY, hr);
    await bank.getBankDetails(ws, String(ana._id), PAY, hr);
    await bank.deleteBankDetails(ws, String(ana._id), PAY, hr);
    await flushAuditLogs();
    const logs = await AuditLog.find({ action: /^hr\.bank\./ }).sort({ createdAt: 1 }).lean();
    expect(logs.map((l) => l.action)).toEqual(['hr.bank.add', 'hr.bank.update', 'hr.bank.view', 'hr.bank.remove']);
    expect(logs[1].meta).toMatchObject({ changed: ['account number'], from: '••••4567', to: '••••8877' });
    expect(JSON.stringify(logs)).not.toMatch(/501001234567|50100999888877/);
  });

  it('go when an employee record added by mistake is deleted', async () => {
    const temp = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'T1', name: 'Temp', joinedDate: new Date('2026-01-01') });
    await bank.setBankDetails(ws, String(temp._id), ANA_BANK, PAY, hr);
    await deleteEmployee(String(temp._id), ws, null, hr);
    expect(await HrmsBankAccount.countDocuments({ employeeId: temp._id })).toBe(0);
  });
});

describe('bank payment files (AUT-60)', () => {
  it('lists who is missing bank details first, and only makes files for finalized runs', async () => {
    await bank.setBankDetails(ws, String(ana._id), ANA_BANK, PAY, hr);
    const draft = await generatePayrollRun(ws, '2026-10', hr);
    await expect(bank.makeBankFile(ws, idOf(draft), {}, hr)).rejects.toMatchObject({ statusCode: 409, message: /Finalize/ });
    await setPayrollRunStatus(ws, idOf(draft), 'finalized', boss, APPROVE);

    const check = await bank.bankFilePreview(ws, idOf(draft));
    expect(check).toMatchObject({ currency: 'INR', canMake: true, total: 10_000, currencies: ['INR', 'USD'] });
    expect(check.ready).toEqual([{ employeeId: String(ana._id), name: 'Ana', employeeCode: 'E1', net: 10_000, account: '••••4567' }]);
    expect(check.missing).toEqual([{ employeeId: String(ben._id), name: 'Ben', employeeCode: 'E2', net: 5000 }]);
    expect(check.otherCurrency).toMatchObject([{ name: 'Cy', currency: 'USD' }]);

    await expect(bank.makeBankFile(ws, idOf(draft), {}, hr)).rejects.toMatchObject({ statusCode: 409, message: /no bank details: Ben/ });
    const made = await bank.makeBankFile(ws, idOf(draft), { excludeMissing: true, paymentDate: '2026-10-31' }, hr);
    expect(made.summary).toMatchObject({ employees: 1, total: 10_000, currency: 'INR' });
    expect(made.summary.excluded).toEqual([
      { name: 'Ben', reason: 'No bank details' },
      { name: 'Cy', reason: 'Paid in USD' },
    ]);
    expect(made.file.fileName).toBe('salary-2026-10-INR-generic-csv.csv');
    const [head, row] = made.file.content.trim().split('\r\n');
    expect(head).toBe('Employee code,Employee name,Account name,Account number,IBAN,Bank code,Bank code type,Bank,Amount,Currency,Payment date,Reference');
    expect(row).toBe('E1,Ana,Ana Rao,501001234567,,HDFC0001234,ifsc,HDFC Bank,10000.00,INR,2026-10-31,Salary 2026-10');
    await flushAuditLogs();
    expect(await AuditLog.findOne({ action: 'hr.payroll.bank_file' }).lean()).toMatchObject({ meta: { employees: 1, total: 10_000 } });
  });

  it('writes bank-specific layouts HR sets up', async () => {
    await bank.setBankDetails(ws, String(ana._id), ANA_BANK, PAY, hr);
    await bank.setBankDetails(ws, String(ben._id), { accountName: 'Ben; Kumar', accountNumber: '998877', routingType: 'ifsc', routingCode: 'SBIN0000001' }, PAY, hr);
    await expect(bank.saveBankFormat(ws, { name: 'X', columns: [{ header: 'Name', field: 'employeeName' }] }, hr)).rejects.toMatchObject({ statusCode: 400, message: /amount/ });
    await expect(bank.saveBankFormat(ws, { name: 'Generic CSV', columns: [{ field: 'amount' }, { field: 'accountNumber' }] }, hr)).rejects.toMatchObject({ statusCode: 400 });
    const fmt = await bank.saveBankFormat(
      ws,
      {
        name: 'HDFC bulk upload',
        delimiter: ';',
        header: false,
        amountDecimals: 0,
        dateFormat: 'DD/MM/YYYY',
        referenceTemplate: 'SAL {period} {code}',
        fileExtension: 'txt',
        columns: [
          { field: 'text', value: 'N' },
          { field: 'accountNumber' },
          { field: 'amount' },
          { field: 'accountName' },
          { field: 'routingCode' },
          { field: 'paymentDate' },
          { field: 'reference' },
        ],
      },
      hr
    );
    expect((await bank.listBankFormats(ws)).map((f) => f.name)).toEqual(['Generic CSV', 'HDFC bulk upload']);
    const runId = await finalizedRun();
    const made = await bank.makeBankFile(ws, runId, { formatId: idOf(fmt), paymentDate: '2026-10-31' }, hr);
    expect(made.file.content).toBe('N;501001234567;10000;Ana Rao;HDFC0001234;31/10/2026;SAL 2026-10 E1\r\nN;998877;5000;"Ben; Kumar";SBIN0000001;31/10/2026;SAL 2026-10 E2\r\n');
    expect(made.file.fileName.endsWith('.txt')).toBe(true);
  });

  it('marking the run paid records which file was used', async () => {
    await bank.setBankDetails(ws, String(ana._id), ANA_BANK, PAY, hr);
    await bank.setBankDetails(ws, String(ben._id), { ...ANA_BANK, accountName: 'Ben' }, PAY, hr);
    const runId = await finalizedRun();
    const made = await bank.makeBankFile(ws, runId, {}, hr);
    // Files were made, so paying needs to say which one (or that it was paid another way).
    await expect(setPayrollRunStatus(ws, runId, 'paid', hr)).rejects.toMatchObject({ statusCode: 400, message: /which bank file/ });
    await expect(setPayrollRunStatus(ws, runId, 'paid', hr, undefined, { bankFileId: String(new mongoose.Types.ObjectId()) })).rejects.toMatchObject({ statusCode: 400 });
    await setPayrollRunStatus(ws, runId, 'paid', hr, undefined, { bankFileId: made.file.id });
    const run = await HrmsPayrollRun.findById(runId).lean();
    expect(run?.payment).toMatchObject({ method: 'bank_file', files: [{ fileName: made.file.fileName, sha256: made.summary.sha256, currency: 'INR', employees: 2, total: 15_000 }] });
    expect(String(run?.payment?.files[0].bankFileId)).toBe(made.file.id);
    expect(await bank.listBankFiles(ws, runId)).toHaveLength(1);
    expect(await HrmsBankFile.countDocuments()).toBe(1);
  });

  it('a run paying in two currencies records one file per currency', async () => {
    await bank.setBankDetails(ws, String(ana._id), ANA_BANK, PAY, hr);
    await bank.setBankDetails(ws, String(ben._id), { ...ANA_BANK, accountName: 'Ben' }, PAY, hr);
    await bank.setBankDetails(ws, String(cy._id), { accountName: 'Cy', accountNumber: '000123456789', routingType: 'aba', routingCode: '021000021' }, PAY, hr);
    const runId = await finalizedRun();
    const inr = await bank.makeBankFile(ws, runId, {}, hr);
    const inrAgain = await bank.makeBankFile(ws, runId, {}, hr);
    const usd = await bank.makeBankFile(ws, runId, { currency: 'USD' }, hr);
    expect(usd.summary).toMatchObject({ currency: 'USD', employees: 1, total: 2000 });
    await expect(setPayrollRunStatus(ws, runId, 'paid', hr, undefined, { bankFileIds: [inr.file.id, inrAgain.file.id] })).rejects.toMatchObject({ statusCode: 400, message: /one bank file per currency/ });
    await setPayrollRunStatus(ws, runId, 'paid', hr, undefined, { bankFileIds: [inrAgain.file.id, usd.file.id] });
    const run = await HrmsPayrollRun.findById(runId).lean();
    expect(run?.payment?.files.map((f) => [String(f.bankFileId), f.currency])).toEqual([
      [inrAgain.file.id, 'INR'],
      [usd.file.id, 'USD'],
    ]);
  });

  it('a run with no bank file can still be marked paid another way', async () => {
    const runId = await finalizedRun();
    await setPayrollRunStatus(ws, runId, 'paid', hr, undefined, { method: 'other', note: 'Paid by cheque' });
    expect((await HrmsPayrollRun.findById(runId).lean())?.payment).toMatchObject({ method: 'other', note: 'Paid by cheque' });
  });

  it('keeps an IBAN saved before the country check, marked rather than blocked (AUT-271)', async () => {
    // Passes the old check (mod 97) but has the wrong length for the UAE.
    const old = 'AE690331234567890123456789';
    await HrmsBankAccount.create({ taskflowOrganizationId: org, employeeId: ana._id, accountName: 'Ana Rao', accountNumberEnc: encryptSecret('501001234567'), ibanEnc: encryptSecret(old), last4: '4567', routingType: 'other', routingCode: '' });
    const full = await bank.getBankDetails(ws, String(ana._id), PAY, hr);
    expect(full).toMatchObject({ iban: old, ibanWarning: expect.stringMatching(/23 characters/) });
    const resaved = await bank.setBankDetails(ws, String(ana._id), { accountName: 'Ana R', accountNumber: '501001234567', iban: old }, PAY, hr);
    expect((resaved as { warning?: string }).warning).toMatch(/fails the check/);
    await expect(bank.setBankDetails(ws, String(ana._id), { accountName: 'Ana R', accountNumber: '501001234567', iban: 'AE07033123456789012345' }, PAY, hr)).rejects.toMatchObject({ statusCode: 400, message: /23 characters; this one has 22/ });
  });

  it('checks IBAN digits', () => {
    expect(bank.validIban('GB82WEST12345698765432')).toBe(true);
    expect(bank.validIban('GB00WEST12345698765432')).toBe(false);
  });
});
