/**
 * AUT-143: a retainer with a monthly status report obligation (ours) and test data by a date (the customer's).
 * The owner is reminded before and alerted once when one is missed, a published status report ticks the report
 * obligation, and the next one moves a month on. With "urgent resolution breach gives 5%, high first-response
 * breach 2%, capped at 8%", October's breaches give the capped credit of the 1,000 monthly fee, which finance
 * records and puts on the next draft invoice; another month's credit is waived with a reason.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { Project } from '../../projects/project.model';
import { ProjectStatusReport } from '../../projects/statusReports.service';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import * as obligations from './contractObligations.service';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const at = (s: string) => new Date(`${s}Z`);

let mongo: MongoMemoryServer;
let ws = '';
let samId = '';
let contractId = '';
let projectId: mongoose.Types.ObjectId;
let accountId: mongoose.Types.ObjectId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'aut143', createdBy: owner });
  ws = String(org._id);
  const sam = await User.create({ email: 'sam143@example.com', name: 'Sam', password: 'Passw0rd!x', mustChangePassword: false });
  samId = String(sam._id);
  await OrganizationMember.create({ organization: org._id, user: sam._id, role: 'org_member', status: 'active' });
  projectId = (await Project.create({ name: 'Acme support', key: 'ACO', lead: sam._id, taskflowOrganizationId: org._id }))._id as mongoose.Types.ObjectId;
  accountId = (await CrmAccount.create({ taskflowOrganizationId: org._id, name: 'Acme' }))._id as mongoose.Types.ObjectId;
  const c = await CrmContract.create({
    taskflowOrganizationId: org._id,
    accountId,
    projectId,
    title: 'Acme support retainer',
    kind: 'retainer',
    status: 'active',
    value: 12000,
    currency: 'USD',
    billingCycle: 'monthly',
    startDate: d('2026-01-01'),
    endDate: d('2026-12-31'),
  });
  contractId = String(c._id);
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

const contract = async () => (await CrmContract.findById(contractId).lean())!;
const ob = async (title: string) => (await contract()).obligations!.find((o) => o.title === title)!;

describe('obligations', () => {
  it('keeps the list with an owner, and checks it', async () => {
    await expect(obligations.setObligations(contractId, ws, { obligations: [{ title: 'Report', party: 'them', dueDate: '2026-02-05' }] })).rejects.toThrow(/us or the customer/);
    await expect(obligations.setObligations(contractId, ws, { obligations: [{ title: 'Report', party: 'us' }] })).rejects.toThrow(/due date/);
    await expect(obligations.setObligations(contractId, ws, { obligations: [{ title: 'Report', party: 'us', dueDate: '2026-02-05', ownerId: String(new mongoose.Types.ObjectId()) }] })).rejects.toThrow(/active member/);
    await expect(obligations.setObligations(contractId, ws, { obligations: [{ title: 'Report', party: 'us', dueDate: '2026-02-05', evidenceUrl: 'javascript:alert(1)' }] })).rejects.toThrow(/evidence link/);

    const view = await obligations.setObligations(contractId, ws, {
      obligations: [
        { title: 'Monthly status report', party: 'us', kind: 'status_report', recurrence: 'monthly', dueDate: '2026-02-05', ownerId: samId },
        { title: 'Test data', party: 'customer', recurrence: 'once', dueDate: '2026-01-20', ownerId: samId },
      ],
    });
    expect(view.obligations).toHaveLength(2);
    expect(obligations.obligationState({ status: 'open', dueDate: d('2026-01-20') }, d('2026-01-10'))).toBe('upcoming');
    expect(obligations.obligationState({ status: 'open', dueDate: d('2026-01-20') }, d('2026-01-18'))).toBe('due_soon');
    expect(obligations.obligationState({ status: 'open', dueDate: d('2026-01-20') }, d('2026-01-21'))).toBe('missed');
  });

  it('reminds the owner once before the due date', async () => {
    const first = await obligations.runObligationAlerts(at('2026-01-18T09:00:00'));
    expect(first.reminded).toBe(1);
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: samId, title: 'Due 2026-01-20: Test data' }));
    expect((await obligations.runObligationAlerts(at('2026-01-18T10:00:00'))).reminded).toBe(0);
  });

  it('alerts once when missed, and a late delivery can still be marked done', async () => {
    (notifyUser as jest.Mock).mockClear();
    const r = await obligations.runObligationAlerts(at('2026-01-22T09:00:00'));
    expect(r.missed).toBe(1);
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: samId, title: 'Missed: Test data (Acme support retainer)' }));
    expect((await obligations.runObligationAlerts(at('2026-01-22T10:00:00'))).missed).toBe(0);
    const missed = await ob('Test data');
    expect(missed.status).toBe('open');
    expect(missed.history.map((h) => h.outcome)).toEqual(['missed']);

    await obligations.markObligationDone(contractId, ws, String(missed._id), { evidenceUrl: 'https://drive.example/test-data', note: 'Arrived late' }, samId);
    const done = await ob('Test data');
    expect(done.status).toBe('done');
    expect(done.history.map((h) => h.outcome)).toEqual(['missed', 'done']);
    await expect(obligations.markObligationDone(contractId, ws, String(done._id), {}, samId)).rejects.toThrow(/already done/);
  });

  it('ticks the report obligation when a status report is published, and moves it a month on', async () => {
    await ProjectStatusReport.create({ project: projectId, title: 'January', periodStart: d('2026-01-01'), periodEnd: d('2026-01-31'), publishedAt: at('2026-02-03T12:00:00') });
    const r = await obligations.runObligationAlerts(at('2026-02-04T09:00:00'));
    expect(r.ticked).toBe(1);
    const report = await ob('Monthly status report');
    expect(report.status).toBe('open');
    expect(report.dueDate.toISOString()).toBe('2026-03-05T00:00:00.000Z');
    expect(report.history[0]).toMatchObject({ outcome: 'done', note: 'Status report published' });
  });
});

describe('SLA credits', () => {
  beforeAll(async () => {
    const base = { taskflowOrganizationId: new mongoose.Types.ObjectId(ws), contractId: new mongoose.Types.ObjectId(contractId), status: 'resolved' };
    await ServiceTicket.create([
      { ...base, subject: 'Checkout down', priority: 'urgent', resolutionDueAt: at('2026-10-10T10:00:00'), resolvedAt: at('2026-10-11T10:00:00') },
      { ...base, subject: 'Login slow', priority: 'urgent', resolutionDueAt: at('2026-10-12T10:00:00'), resolvedAt: at('2026-10-12T09:00:00') },
      { ...base, subject: 'Report wrong', priority: 'high', firstResponseDueAt: at('2026-10-14T10:00:00'), firstRespondedAt: at('2026-10-14T12:00:00') },
      { ...base, status: 'open', subject: 'API errors', priority: 'urgent', resolutionDueAt: at('2026-10-20T10:00:00') },
      { ...base, subject: 'November one', priority: 'urgent', resolutionDueAt: at('2026-11-02T10:00:00'), resolvedAt: at('2026-11-03T10:00:00') },
      { ...base, subject: 'September one', priority: 'urgent', resolutionDueAt: at('2026-09-02T10:00:00'), resolvedAt: at('2026-09-03T10:00:00') },
      { ...base, contractId: new mongoose.Types.ObjectId(), subject: 'Other contract', priority: 'urgent', resolutionDueAt: at('2026-10-05T10:00:00'), resolvedAt: at('2026-10-06T10:00:00') },
    ]);
  });

  it('checks the rules', async () => {
    await expect(obligations.setSlaCreditRules(contractId, ws, { rules: [{ priority: 'urgent', breach: 'resolution', percent: 0 }] })).rejects.toThrow(/more than 0/);
    await expect(obligations.setSlaCreditRules(contractId, ws, { rules: [{ priority: 'p1', breach: 'resolution', percent: 5 }] })).rejects.toThrow(/priority/);
    await expect(
      obligations.setSlaCreditRules(contractId, ws, {
        rules: [
          { priority: 'urgent', breach: 'resolution', percent: 5 },
          { priority: 'urgent', breach: 'resolution', percent: 3 },
        ],
      })
    ).rejects.toThrow(/two rules/);
    const view = await obligations.setSlaCreditRules(contractId, ws, {
      rules: [
        { priority: 'urgent', breach: 'resolution', percent: 5 },
        { priority: 'high', breach: 'first_response', percent: 2 },
      ],
      slaCreditCapPercent: 8,
    });
    expect(view.monthlyFee).toBe(1000);
    expect(view.slaCreditCapPercent).toBe(8);
  });

  it('works out October’s breaches and caps the credit', async () => {
    const report = await obligations.slaReportFor(contractId, ws, '2026-10');
    expect(report.tickets).toBe(4);
    expect(report.breaches.map((b) => `${b.subject}:${b.breach}`)).toEqual(['Checkout down:resolution', 'Report wrong:first_response', 'API errors:resolution']);
    expect(report).toMatchObject({ percent: 12, cap: 8, cappedPercent: 8, monthlyFee: 1000, amount: 80, currency: 'USD', ended: true });
  });

  it('records the credit and puts it on the next draft invoice', async () => {
    await expect(obligations.recordSlaCredit(contractId, ws, { month: '2099-01' }, samId)).rejects.toThrow(/hasn't ended/);
    const recorded = await obligations.recordSlaCredit(contractId, ws, { month: '2026-10' }, samId);
    const credit = recorded.slaCredits.find((x) => x.month === '2026-10')!;
    expect(credit).toMatchObject({ amount: 80, percent: 8, breaches: 3, status: 'owed' });

    await expect(obligations.applySlaCredit(contractId, ws, credit._id, { as: 'next_invoice' }, { id: samId })).rejects.toThrow(/no draft invoice/);
    const draft = await BillingInvoice.create({
      taskflowOrganizationId: new mongoose.Types.ObjectId(ws),
      accountId,
      contractId: new mongoose.Types.ObjectId(contractId),
      number: 'INV-143-1',
      status: 'draft',
      issueDate: d('2026-11-01'),
      currency: 'USD',
      subtotal: 1000,
      taxTotal: 100,
      total: 1100,
      lines: [{ description: 'November', quantity: 1, unitPrice: 1000, taxRate: 10, amount: 1000, billingType: 'retainer', sourceType: 'contract' }],
    });
    await expect(obligations.applySlaCredit(contractId, ws, credit._id, { as: 'credit_note', invoiceId: String(draft._id) }, { id: samId, permissions: [] })).rejects.toThrow(/credit note permission/);

    const applied = await obligations.applySlaCredit(contractId, ws, credit._id, { as: 'next_invoice' }, { id: samId });
    expect(applied.slaCredits.find((x) => x.month === '2026-10')).toMatchObject({ status: 'applied', appliedAs: 'next_invoice', invoiceId: String(draft._id) });
    const inv = (await BillingInvoice.findById(draft._id).lean())!;
    expect(inv.lines).toHaveLength(2);
    expect(inv.lines[1]).toMatchObject({ description: 'SLA service credit for 2026-10', amount: -80, taxRate: 10 });
    expect(inv).toMatchObject({ subtotal: 920, taxTotal: 92, total: 1012 });
    await expect(obligations.applySlaCredit(contractId, ws, credit._id, { as: 'next_invoice' }, { id: samId })).rejects.toThrow(/already applied/);
    await expect(obligations.recordSlaCredit(contractId, ws, { month: '2026-10' }, samId)).rejects.toThrow(/already applied/);
  });

  it('waives a credit only with a reason', async () => {
    const recorded = await obligations.recordSlaCredit(contractId, ws, { month: '2026-09' }, samId);
    const credit = recorded.slaCredits.find((x) => x.month === '2026-09')!;
    expect(credit.amount).toBe(50);
    await expect(obligations.waiveSlaCredit(contractId, ws, credit._id, {}, samId)).rejects.toThrow(/reason/);
    const waived = await obligations.waiveSlaCredit(contractId, ws, credit._id, { reason: 'Outage caused by the customer’s own DNS change' }, samId);
    expect(waived.slaCredits.find((x) => x.month === '2026-09')).toMatchObject({ status: 'waived', reason: 'Outage caused by the customer’s own DNS change' });
  });

  it('records the credit owed for the month that ended and tells finance, once (AUT-303)', async () => {
    // Nobody may issue credit notes here, so the admins looking after the contract are told.
    const admin = await User.create({ email: 'fin303@example.com', name: 'Fin', password: 'Passw0rd!x', mustChangePassword: false });
    await OrganizationMember.create({ organization: ws, user: admin._id, role: 'org_admin', status: 'active' });
    (notifyUser as jest.Mock).mockClear();
    expect(await obligations.recordOwedSlaCredits(at('2026-12-05T08:00:00'))).toEqual({ recorded: 1 });
    const nov = (await contract()).slaCredits!.find((x) => x.month === '2026-11');
    expect(nov).toMatchObject({ status: 'owed', breaches: 1, percent: 5, amount: 50, currency: 'USD' });
    expect(nov?.recordedBy).toBeUndefined();
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: String(admin._id), title: 'Service credit owed: Acme support retainer', link: `/contracts/${contractId}` }));
    expect(await obligations.recordOwedSlaCredits(at('2026-12-06T08:00:00'))).toEqual({ recorded: 0 });
    // A month already recorded by hand isn't recorded again.
    expect(await obligations.recordOwedSlaCredits(at('2026-11-03T08:00:00'))).toEqual({ recorded: 0 });
  });

  it('offers a credit note on any sent invoice of the contract, not only scheduled ones (AUT-303)', async () => {
    const manual = await BillingInvoice.create({ taskflowOrganizationId: new mongoose.Types.ObjectId(ws), accountId, contractId: new mongoose.Types.ObjectId(contractId), number: 'INV-MANUAL-1', status: 'sent', currency: 'USD', issueDate: d('2026-11-20'), total: 300 });
    const view = await obligations.obligationsFor(contractId, ws);
    expect(view.invoices.map((i) => i.number)).toContain('INV-MANUAL-1');
    expect(view.invoices.every((i) => i.status !== 'draft' && i.status !== 'void')).toBe(true);
    await BillingInvoice.deleteOne({ _id: manual._id });
  });

  it('lists up to a year of SLA reports for the portal, not before the contract started (AUT-303)', () => {
    expect(obligations.portalSlaMonths({ startDate: d('2026-09-15') }, at('2026-11-15T00:00:00'))).toEqual(['2026-09', '2026-10', '2026-11']);
    expect(obligations.portalSlaMonths({ startDate: d('2020-01-01') }, at('2026-11-15T00:00:00'))).toHaveLength(12);
  });

  it('shows the customer obligations and the SLA report without internal detail', async () => {
    const c = (await CrmContract.findById(contractId).lean()) as never;
    const portal = await obligations.portalObligationsAndSla(c, at('2026-11-15T00:00:00'));
    expect(portal.obligations.map((o) => o.title)).toEqual(['Monthly status report', 'Test data']);
    expect(JSON.stringify(portal.obligations)).not.toContain('ownerId');
    // Every month since the contract started, up to a year (AUT-303).
    expect(portal.slaReports.map((r) => r.month)).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
    expect(portal.slaReports.at(-2)).toMatchObject({ creditPercent: 8, creditAmount: 80, creditStatus: 'applied' });
    expect(portal.slaReports.at(-1)!.breaches).toHaveLength(1);
    expect(portal.slaReports.find((r) => r.month === '2026-09')).toMatchObject({ creditStatus: 'waived' });
  });
});
