import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createEmployee, deleteEmployee, updateEmployee } from './hrms.service';
import { decideJobChange, employeeHistory, requestJobChange } from './jobChange.service';
import { updateHrSettings } from './policy.service';
import { payDiff } from './payHistory';
import { HrmsPayChange } from './models/hrmsPayChange.model';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const HR = [H.EMPLOYEE.LIST, H.EMPLOYEE.READ, H.EMPLOYEE.UPDATE, H.EMPLOYEE.CREATE, H.SALARY.READ, H.SALARY.MANAGE, H.COST_RATE.MANAGE, H.JOB_CHANGE.REQUEST, H.JOB_CHANGE.APPROVE];
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const hana = { id: String(new mongoose.Types.ObjectId()), role: 'user', permissions: HR };
const henry = { id: String(new mongoose.Types.ObjectId()), role: 'user', permissions: HR };
let mongo: MongoMemoryServer;

const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const lines = async (employeeId: unknown) => HrmsPayChange.find({ employeeId }).sort({ effectiveDate: 1, createdAt: 1 }).lean();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('salary history (AUT-62)', () => {
  it('starts with the pay someone is added on', async () => {
    const e = await createEmployee(ws, { name: 'Ana', employeeCode: 'A1', joinedDate: '2026-03-02', annualCtc: 60_000, hourlyCostRate: 30, currency: 'INR' }, HR, hana);
    expect(await lines(e._id)).toMatchObject([
      { source: 'create', annualCtc: { from: null, to: 60_000 }, hourlyCostRate: { from: null, to: 30 }, currencyAfter: 'INR', by: new mongoose.Types.ObjectId(hana.id) },
    ]);
    expect((await lines(e._id))[0].effectiveDate.toISOString().slice(0, 10)).toBe('2026-03-02');
    // No pay, no line.
    const unpaid = await createEmployee(ws, { name: 'Ben', employeeCode: 'B1' }, HR, hana);
    expect(await lines(unpaid._id)).toEqual([]);
  });

  it('asks why for a direct edit, and records old, new, from when, who and why', async () => {
    const e = await createEmployee(ws, { name: 'Ana', employeeCode: 'A1', joinedDate: '2026-03-02', annualCtc: 60_000, currency: 'INR' }, HR, hana);
    await expect(updateEmployee(String(e._id), ws, { annualCtc: 66_000 }, hana)).rejects.toMatchObject({ statusCode: 400, message: /why the pay changes/ });
    // Saving the form with pay untouched needs no reason.
    await updateEmployee(String(e._id), ws, { annualCtc: 60_000, currency: 'INR', designation: 'Lead' }, hana);

    await updateEmployee(String(e._id), ws, { annualCtc: 66_000, hourlyCostRate: 35, payChangeReason: 'Market correction', payEffectiveDate: day(10) }, hana);
    const edit = (await lines(e._id)).find((l) => l.source === 'edit')!;
    expect(edit).toMatchObject({ source: 'edit', annualCtc: { from: 60_000, to: 66_000 }, hourlyCostRate: { from: null, to: 35 }, reason: 'Market correction' });
    expect(edit.effectiveDate.toISOString().slice(0, 10)).toBe(day(10));
    expect(edit.currency).toBeUndefined();

    // A currency change counts when there is a CTC in it.
    await updateEmployee(String(e._id), ws, { currency: 'USD', annualCtc: 800, payChangeReason: 'Moved to the US entity' }, hana);
    expect((await lines(e._id)).find((l) => l.reason === 'Moved to the US entity')).toMatchObject({ currency: { from: 'INR', to: 'USD' }, annualCtc: { from: 66_000, to: 800 }, currencyAfter: 'USD' });

    await flushAuditLogs();
    const audit = await AuditLog.find({ action: 'hr.pay.change' }).lean();
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toMatch(/66000|60000/); // what changed, never the amounts
  });

  it('can send pay changes through job changes only, which record themselves', async () => {
    const e = await createEmployee(ws, { name: 'Ana', employeeCode: 'A1', joinedDate: '2026-03-02', annualCtc: 60_000, currency: 'INR' }, HR, hana);
    await updateHrSettings(ws, { payEditMode: 'job_change' });
    await expect(updateEmployee(String(e._id), ws, { annualCtc: 70_000, payChangeReason: 'x' }, hana)).rejects.toMatchObject({ statusCode: 409, message: /job change/ });
    // The hourly cost rate is a costing figure, not pay: still editable with a reason.
    await updateEmployee(String(e._id), ws, { hourlyCostRate: 40, payChangeReason: 'Costing review' }, hana);

    const asked = await requestJobChange(ws, { employeeId: String(e._id), annualCtc: 72_000, effectiveDate: day(0), reason: 'Promotion to lead' }, hana);
    await decideJobChange(ws, String(asked._id), 'approve', '', henry);
    const last = (await lines(e._id)).pop()!;
    expect(last).toMatchObject({ source: 'job_change', sourceId: asked._id, annualCtc: { from: 60_000, to: 72_000 }, reason: 'Promotion to lead', by: new mongoose.Types.ObjectId(henry.id) });
  });

  it('shows history only as far as the viewer may see pay', async () => {
    const e = await createEmployee(ws, { name: 'Ana', employeeCode: 'A1', joinedDate: '2026-03-02', annualCtc: 60_000, hourlyCostRate: 30, currency: 'INR' }, HR, hana);
    await updateEmployee(String(e._id), ws, { hourlyCostRate: 32, payChangeReason: 'Rate' }, hana);

    const full = await employeeHistory(ws, String(e._id), HR);
    expect(full.payChanges).toHaveLength(2);
    expect(full.payChanges[0]).toMatchObject({ annualCtc: { to: 60_000 }, hourlyCostRate: { to: 30 } });

    const rateOnly = await employeeHistory(ws, String(e._id), [H.EMPLOYEE.READ, H.COST_RATE.MANAGE]);
    expect(rateOnly.payChanges.map((p) => [p.annualCtc, (p.hourlyCostRate as { to: number }).to])).toEqual([
      [undefined, 30],
      [undefined, 32],
    ]);
    expect((await employeeHistory(ws, String(e._id), [H.EMPLOYEE.READ])).payChanges).toEqual([]);
  });

  it('goes with a record deleted by mistake', async () => {
    const e = await createEmployee(ws, { name: 'Oops', employeeCode: 'X1', annualCtc: 1000 }, HR, hana);
    await deleteEmployee(String(e._id), ws, null, hana.id);
    expect(await HrmsPayChange.countDocuments()).toBe(0);
  });

  it('compares pay without counting blanks as changes', () => {
    expect(payDiff({ annualCtc: 0, hourlyCostRate: undefined, currency: 'USD' }, { annualCtc: null, hourlyCostRate: null, currency: 'INR' })).toEqual({});
    expect(payDiff({ annualCtc: 10 }, { annualCtc: 12 })).toEqual({ annualCtc: { from: 10, to: 12 } });
  });
});
