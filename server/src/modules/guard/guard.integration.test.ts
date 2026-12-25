/**
 * AUT-110: the control guard. Every check fires on seeded records with its evidence, nobody involved can see an alert
 * (list, direct link, audit log, notification), and every decision is recorded.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../middleware/errorHandler';
import { apiRoutes } from '../../routes';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { createToken } from '../apiTokens/apiToken.service';
import { ApprovalRequest } from '../approvals/approval.models';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs, logAudit } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CommissionEntry } from '../crm/commissions/commissions';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsPayChange } from '../hrms/models/hrmsPayChange.model';
import { HrmsPayrollRun } from '../hrms/models/hrmsPayroll.model';
import { Notification } from '../notifications/notification.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ReminderLog } from '../reminders/reminderLog.model';
import { Role } from '../roles/role.model';
import { saveUpload } from '../uploads/files.service';
import { runControlGuard } from './guard.jobs';
import { GuardAlert } from './guard.models';
import { flushGuard, guardRealtime, guardSoon } from './guard.realtime';
import { registerDetector, unregisterDetector } from './guard.registry';
import { runGuard } from './guard.service';

jest.mock('../../services/email.service', () => ({ ...jest.requireActual('../../services/email.service'), sendCustomerEmail: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const ROLES: Record<string, string[]> = {
  fay: [T.GUARD.FINANCE, T.HR.SALARY.READ, T.HR.SCOPE.ALL, T.PLATFORM.AUDIT.READ, T.BILLING.INVOICE.MANAGE], // finance, may see pay
  fred: [T.GUARD.FINANCE, T.PLATFORM.AUDIT.READ], // finance, no pay
  ada: [T.GUARD.ACCESS, T.GUARD.MANAGE, T.PLATFORM.AUDIT.READ], // admin
  alex: [T.GUARD.ACCESS, T.PLATFORM.AUDIT.READ], // the other admin
  emil: [],
};
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: string;
const id: Record<string, string> = {};
const token: Record<string, string> = {};
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
const oid = () => new mongoose.Types.ObjectId();
const make = async (model: { create: (doc: never) => Promise<unknown> }, doc: Record<string, unknown>) => (await model.create({ taskflowOrganizationId: org, ...doc } as never)) as { _id: unknown };

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}
const inbox = async (who: string, status = 'open') => (await call(who, 'GET', `/guard/alerts?status=${status}`)).body.data;
const seenBy = async (who: string) => [...new Set((await inbox(who)).alerts.map((a: { detector: string }) => a.detector))].sort();
const of = (detector: string) => GuardAlert.find({ detector }).lean();
const log = (user: string, action: string, resourceType: string, resourceId: unknown, at: Date, meta: Record<string, unknown> = {}) => AuditLog.create({ user: id[user], action, resourceType, resourceId: String(resourceId), createdAt: at, meta });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([ReminderLog.syncIndexes(), GuardAlert.syncIndexes()]);
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: oid() }))._id);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await Role.create({ name, permissions });
    const u = await User.create({ email: `${name}@co.test`, name, password: 'a-long-test-password', mustChangePassword: false, roleId: role._id });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(id[name], org, { name: 't' })).token;
  }
});

const claim = (reference: string, more: Record<string, unknown> = {}) => make(AccountExpense, { reference, description: `Claim ${reference}`, amount: 40, currency: 'USD', expenseDate: day(-3), submittedBy: id.emil, status: 'submitted', ...more });

describe('checks', () => {
  it('expenses: same receipt file, same claim again, just under the limit, days off', async () => {
    const pdf = () => saveUpload({ buffer: Buffer.from('%PDF-1.4 one taxi receipt'), originalName: 'r.pdf', mimeType: 'application/pdf' });
    const [first, second] = [await pdf(), await pdf()];
    expect(first.url).not.toBe(second.url);
    await claim('E-1', { receiptUrls: [first.url], amount: 12 });
    await claim('E-2', { receiptUrls: [second.url], amount: 13 });
    await claim('E-3', { description: 'Team lunch', amount: 55 });
    await claim('E-4', { description: 'team lunch!', amount: 55 });
    await claim('E-5', { description: 'Team lunch', amount: 55, status: 'rejected' });
    await call('ada', 'GET', '/guard/settings');
    const { updateExpenseApprovalSettings } = await import('../accounts/accounts.service');
    await updateExpenseApprovalSettings(org, { singleApproverLimit: 500 });
    for (const [i, amount] of [480, 490, 499].entries()) await claim(`L-${i}`, { amount });
    await claim('L-9', { amount: 501 });
    const saturday = day(-1);
    while (saturday.getUTCDay() !== 6) saturday.setUTCDate(saturday.getUTCDate() - 1);
    for (let i = 0; i < 3; i++) await claim(`W-${i}`, { amount: 70 + i, expenseDate: saturday });

    expect((await runGuard(org)).failed).toEqual([]);
    const twice = await of('expense_duplicate');
    expect(twice.map((a) => [a.summary, a.level])).toEqual(expect.arrayContaining([['E-2 has the same receipt as E-1', 'high'], ['E-4 claims USD 55 again, like E-3', 'medium']]));
    expect(twice).toHaveLength(2);
    const [limit] = await of('expense_under_limit');
    expect(limit.summary).toBe('emil made 3 claims just under the limit of 500');
    expect(limit.evidence).toHaveLength(3);
    const [off] = await of('expense_day_off');
    expect(off.evidence.filter((e) => e.text.startsWith('W-'))).toHaveLength(3);
    expect(off.level).toBe('low');
  });

  it('payroll: raise and bank change before the run, paid after leaving, jump in net pay', async () => {
    const hire = (name: string, more: Record<string, unknown> = {}) => make(HrmsEmployee, { name, employeeCode: name, joinedDate: day(-900), status: 'active', ...more });
    const emil = String((await hire('emil', { userId: id.emil }))._id);
    const gone = String((await hire('gone', { exitDate: day(-100) }))._id);
    const calm = String((await hire('calm'))._id);
    const month = (n: number) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 7); };
    const slip = (employeeId: string, net: number) => ({ employeeId, name: 'x', currency: 'USD', net, gross: net });
    await make(HrmsPayrollRun, { period: month(-1), status: 'paid', preparedAt: day(-31), finalizedAt: day(-30), payslips: [slip(emil, 1000), slip(calm, 1000)] });
    await make(HrmsPayrollRun, { period: month(0), status: 'finalized', preparedBy: id.fred, preparedAt: day(-2), finalizedAt: day(-1), payslips: [slip(emil, 1500), slip(calm, 1050), slip(gone, 900)] });
    const pay = await make(HrmsPayChange, { employeeId: emil, effectiveDate: day(-4), annualCtc: { from: 12_000, to: 18_000 }, currencyAfter: 'USD', source: 'edit', reason: 'Asked', by: id.fred });
    await HrmsPayChange.collection.updateOne({ _id: pay._id as never }, { $set: { createdAt: day(-4) } });
    await log('fred', 'hr.pay.change', 'employee', emil, day(-4), { payChangeId: String(pay._id) });
    await log('fred', 'hr.bank.update', 'employee', emil, day(-3), { changed: ['account number'], from: '••11', to: '••22' });
    await log('fred', 'hr.bank.add', 'employee', calm, day(-3), { from: null, to: '••33' }); // the first one is expected

    expect((await runGuard(org)).failed).toEqual([]);
    const [raise] = await of('payroll_pay_change');
    expect(raise.summary).toContain("emil's pay went up 50%");
    expect(raise.auditIds).toHaveLength(1);
    const bank = await of('payroll_bank_change');
    expect(bank).toHaveLength(1);
    expect(bank[0].evidence[0].text).toContain('••11 to ••22: account number changed by fred');
    expect((await of('payroll_after_exit')).map((a) => a.summary)).toEqual([expect.stringContaining('gone left on')]);
    expect((await of('payroll_net_jump')).map((a) => a.summary)).toEqual([expect.stringContaining("emil's net pay is up 50%")]);
    // Pay is only for those who may see pay; Fred prepared the run and may not see it either way.
    expect(await seenBy('fay')).toEqual(['payroll_after_exit', 'payroll_bank_change', 'payroll_net_jump', 'payroll_pay_change']);
    expect(await seenBy('fred')).toEqual([]);
    expect(await seenBy('ada')).toEqual([]);
  });

  it('access: borrowed rights, one person with money rights, acting on their own record', async () => {
    const money = T.BILLING.INVOICE.MANAGE;
    await log('ada', 'user.permissions.update', 'user', id.emil, day(-2), { granted: [money], revoked: [], previous: { granted: [], revoked: [] }, reason: 'Quick fix' });
    await log('emil', 'billing.invoice.void', 'invoice', oid(), new Date(+day(-2) + 1_800_000));
    await log('ada', 'user.exception.remove', 'user', id.emil, new Date(+day(-2) + 3_600_000), { before: { permission: money, effect: 'grant' } });
    await log('ada', 'user.access.update', 'user', id.fred, day(-2), { role: { from: 'user', to: 'admin' } });
    await log('ada', 'user.access.update', 'user', id.fred, new Date(+day(-2) + 7_200_000), { role: { from: 'admin', to: 'user' } });
    await User.updateOne({ _id: id.fay }, { $set: { permissionOverrides: { granted: [T.ACCOUNTS.EXPENSE.APPROVE, T.BILLING.INVOICE.LIST], revoked: [], details: [{ permission: T.ACCOUNTS.EXPENSE.APPROVE, effect: 'grant', reason: 'Cover', grantedBy: id.ada, grantedAt: day(-1) }] } } });
    await log('alex', 'user.access.update', 'user', id.alex, day(-1), { enabled: { from: false, to: true } });
    await claim('OWN-1', { status: 'approved', approvedBy: id.emil, approvedAt: day(-1) });

    expect((await runGuard(org)).failed).toEqual([]);
    const borrowed = await of('access_borrowed');
    const emil = borrowed.find((a) => a.summary.startsWith('emil'))!;
    expect(emil.summary).toMatch(/for 1 hour$/);
    expect(emil.level).toBe('high');
    expect(emil.evidence[2].text).toBe('1 recorded action by emil in between');
    expect(emil.auditIds).toHaveLength(3);
    expect(borrowed.map((a) => a.summary)).toContain('fred had administrator rights for 2 hours');
    const exceptions = await of('access_money_exception');
    expect(exceptions.map((a) => a.evidence.length)).toEqual([1]); // looking at invoices is not moving money
    expect((await of('access_own_record')).map((a) => a.summary).sort()).toEqual(['alex changed their own role or account', 'emil approved their own expense OWN-1']);

    // Ada gave the rights, so only Alex sees that; Alex does not see the one about Alex.
    const summaries = async (who: string) => (await inbox(who)).alerts.map((a: { summary: string }) => a.summary);
    expect((await summaries('ada')).sort()).toEqual(['alex changed their own role or account', 'emil approved their own expense OWN-1']);
    expect(await summaries('alex')).not.toContain('alex changed their own role or account');
    expect(await summaries('alex')).toHaveLength(4);
    expect(await seenBy('fay')).toEqual([]);
  });

  it('sales: cheaper quote after approval, invoice reissued or lowered, commission on a reopened deal', async () => {
    const account = String((await make(CrmAccount, { name: 'Northwind', type: 'client' }))._id);
    const quote = String((await make(CrmQuote, { title: 'Shop', createdBy: id.emil, total: 800, currency: 'USD', accountId: account, history: [{ at: day(-5), action: 'updated', message: 'Updated: total 1200 → 1000', userId: id.emil, meta: { total: { from: 1200, to: 1000 } } }, { at: day(-1), action: 'updated', message: 'Updated: total 1000 → 800', userId: id.emil, meta: { total: { from: 1000, to: 800 } } }] }))._id);
    await make(ApprovalRequest, { recordType: 'quote', recordId: quote, title: 'Quote Shop', requestedBy: id.emil, status: 'approved', amount: 1000, completedAt: day(-3) });
    const invoice = (number: string, total: number) => make(BillingInvoice, { number, total, subtotal: total, accountId: account, issueDate: day(-1), currency: 'USD', status: 'sent', createdBy: id.emil, lines: [{ description: 'Work', quantity: 1, unitPrice: total, amount: total }] });
    const old = String((await invoice('INV-1', 1000))._id);
    const lowered = String((await invoice('INV-3', 500))._id);
    expect((await call('fay', 'PATCH', `/billing/invoices/${old}`, { status: 'void', voidReason: 'Reissued' })).status).toBe(200);
    // A sent invoice's lines can no longer change (AUT-145); this check still catches edits made before that.
    expect((await call('fay', 'PATCH', `/billing/invoices/${lowered}`, { lines: [{ description: 'Work', quantity: 1, unitPrice: 300 }] })).status).toBe(400);
    logAudit({ userId: id.fay, action: 'billing.invoice.amount', resourceType: 'invoice', resourceId: lowered, meta: { number: 'INV-3', from: 500, to: 300, currency: 'USD', status: 'sent' } });
    await flushAuditLogs();
    await invoice('INV-2', 700);
    const deal = String((await make(CrmDeal, { title: 'Shop deal', pipelineId: oid(), stageId: oid(), status: 'open', ownerId: id.emil, value: 1000 }))._id);
    await make(CommissionEntry, { userId: id.emil, dealId: deal, base: 1000, amount: 50, currency: 'USD', status: 'paid', decidedBy: id.alex, decidedAt: day(-2) });

    expect((await runGuard(org)).failed).toEqual([]);
    const [q] = await of('quote_changed_after_approval');
    expect(q.summary).toBe('"Shop" became 20% cheaper after it was approved');
    expect(q.evidence).toHaveLength(2); // the edit before the approval is not evidence
    expect((await of('invoice_reissued_lower')).map((a) => a.summary)).toEqual(['Invoice INV-1 was voided and INV-2 issued for USD 300 less']);
    expect((await of('invoice_lowered_after_sending')).map((a) => a.evidence[0].text)).toEqual(['USD 500 to USD 300 by fay while it was sent']);
    expect((await of('commission_reopened_deal')).map((a) => a.summary)).toEqual(['Commission of emil is paid, but "Shop deal" is now open']);
    // Fay voided and lowered the invoices, so those are for Fred only.
    expect(await seenBy('fay')).toEqual(['commission_reopened_deal', 'quote_changed_after_approval']);
    expect(await seenBy('fred')).toEqual(['commission_reopened_deal', 'invoice_lowered_after_sending', 'invoice_reissued_lower', 'quote_changed_after_approval']);
  });
});

describe('alerts', () => {
  const twice = async () => {
    await claim('D-1', { description: 'Taxi', submittedBy: id.fred });
    await claim('D-2', { description: 'Taxi', submittedBy: id.fred });
  };

  it('are hidden from the person involved everywhere, and need a note to be dismissed', async () => {
    await twice();
    await runGuard(org);
    const [alert] = (await inbox('fay')).alerts;
    expect((await inbox('fred')).counts).toEqual({ open: 0, case: 0, done: 0 });
    expect((await call('fred', 'GET', `/guard/alerts/${alert.id}`)).status).toBe(404);
    expect((await call('fred', 'POST', `/guard/alerts/${alert.id}/decide`, { action: 'fine', note: 'All good' })).status).toBe(404);
    expect((await call('ada', 'GET', `/guard/alerts/${alert.id}`)).status).toBe(404); // access alerts only
    expect((await call('emil', 'GET', '/guard/alerts')).status).toBe(403);
    expect((await Notification.find({ title: /Control guard/ }).distinct('user').catch(() => [])).map(String)).not.toContain(id.fred);

    expect((await call('fay', 'POST', `/guard/alerts/${alert.id}/decide`, { action: 'fine' })).status).toBe(400);
    const done = await call('fay', 'POST', `/guard/alerts/${alert.id}/decide`, { action: 'fine', note: 'Two taxis' });
    expect(done.body.data).toMatchObject({ status: 'fine', history: [{ action: 'found' }, { action: 'fine', note: 'Two taxis', by: 'fay' }] });
    expect((await call('fay', 'POST', `/guard/alerts/${alert.id}/decide`, { action: 'case', note: 'x' })).status).toBe(409);
    await flushAuditLogs();
    const audits = async (who: string) => JSON.stringify((await call(who, 'GET', '/audit-logs?limit=100')).body.data);
    expect(await audits('fay')).toContain('guard.alert.fine');
    expect(await audits('fred')).not.toContain('guard.alert');

    // Dismissed stays dismissed, until there is something new.
    expect((await runGuard(org)).raised).toBe(0);
    await AccountExpense.updateOne({ reference: 'D-2' }, { $set: { status: 'approved' } });
    expect((await runGuard(org)).raised).toBe(0);
    const before = await make(AccountExpense, { reference: 'D-0', description: 'Taxi', amount: 40, currency: 'USD', expenseDate: day(-3), submittedBy: id.fred, status: 'submitted' });
    await AccountExpense.collection.updateOne({ _id: before._id as never }, { $set: { createdAt: day(-1) } });
    await runGuard(org);
    expect((await GuardAlert.findById(alert.id).lean())!.status).toBe('open');
  });

  it('become a case with an owner who may see it, and close with an outcome', async () => {
    await twice();
    await runGuard(org);
    const [alert] = (await inbox('fay')).alerts;
    const decide = (body: object) => call('fay', 'POST', `/guard/alerts/${alert.id}/decide`, body);
    expect((await decide({ action: 'case', note: 'Ask', ownerId: id.fred })).status).toBe(400);
    expect((await decide({ action: 'case', note: 'Ask' })).body.data).toMatchObject({ status: 'case', owner: { name: 'fay' } });
    expect((await call('fay', 'POST', `/guard/alerts/${alert.id}/notes`, { note: 'Asked the driver' })).status).toBe(200);
    expect((await decide({ action: 'close', note: 'Paid back' })).status).toBe(400);
    expect((await decide({ action: 'close', note: 'Paid back', outcome: 'confirmed' })).body.data).toMatchObject({ status: 'closed', outcome: 'confirmed' });
    expect((await inbox('fay', 'done')).counts).toEqual({ open: 0, case: 0, done: 1 });
  });

  it('settings change what counts, and only managers change them', async () => {
    await twice();
    expect((await call('fay', 'PUT', '/guard/settings', {})).status).toBe(403);
    const put = (body: object) => call('ada', 'PUT', '/guard/settings', body);
    expect((await put({ detectors: [{ key: 'expense_duplicate', params: { days: 999 } }] })).status).toBe(400);
    expect((await put({ financeOwnerId: id.ada })).status).toBe(400);
    expect((await put({ financeOwnerId: id.fay, detectors: [{ key: 'expense_duplicate', enabled: false }] })).status).toBe(200);
    expect((await runGuard(org)).raised).toBe(0);
    await put({ detectors: [{ key: 'expense_duplicate', enabled: true, level: 'low' }] });
    expect((await runGuard(org)).raised).toBe(1);
    expect((await inbox('fay')).alerts[0]).toMatchObject({ level: 'low', owner: { name: 'fay' } });
  });

  it('runs once a night, right after a risky action, and says when a check is broken', async () => {
    await twice();
    const night = new Date(`${day(1).toISOString().slice(0, 10)}T12:00:00Z`);
    expect(await runControlGuard(night)).toBe(1);
    expect(await runControlGuard(night)).toBe(0);

    const account = String((await make(CrmAccount, { name: 'Northwind', type: 'client' }))._id);
    const sent = String((await make(BillingInvoice, { number: 'INV-8', total: 500, subtotal: 500, accountId: account, issueDate: day(-1), currency: 'USD', status: 'sent', lines: [{ description: 'Work', quantity: 1, unitPrice: 500, amount: 500 }] }))._id);
    guardRealtime.on = true;
    try {
      // An amount change made before sent invoices were locked (AUT-145), and the check it starts at once.
      logAudit({ userId: id.fay, action: 'billing.invoice.amount', resourceType: 'invoice', resourceId: sent, meta: { number: 'INV-8', from: 500, to: 100, currency: 'USD', status: 'sent' } });
      await flushAuditLogs();
      guardSoon(org, 'invoice_lowered_after_sending');
      await flushGuard();
    } finally {
      guardRealtime.on = false;
    }
    expect(await of('invoice_lowered_after_sending')).toHaveLength(1);

    registerDetector({ key: 'broken', area: 'expenses', module: 'accounts', label: 'Broken', description: '', level: 'low', params: [], collect: () => Promise.reject(new Error('boom')) });
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await runGuard(org);
    expect((await inbox('fay')).lastRun.failed).toEqual(['Broken']);
    quiet.mockRestore();
    unregisterDetector('broken');
  });
});
