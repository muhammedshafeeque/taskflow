/**
 * Documents that are not in the books (AUT-164). Every automatic posting runs through `tracked`: when it is skipped
 * (an account is not mapped, automatic posting is off) or fails, the document is recorded with the reason; when it
 * posts, or is already posted, or no longer needs posting (voided, a draft), the record is closed. Finance sees the open
 * ones in Accounts settings and on the dashboard, and posts them again one by one or all at once. Posting stays
 * idempotent through the unique source index on journal entries, so posting again never posts twice.
 */
import { AsyncLocalStorage } from 'async_hooks';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { PostingIssue } from './ledger.models';

/** Thrown inside a posting when it can't be posted yet; `tracked` records it and returns null. */
export class NotPosted extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
export function notPosted(reason: string): never {
  throw new NotPosted(reason);
}

const ACCOUNT_NAMES: Record<string, string> = {
  receivable: 'receivable',
  revenue: 'revenue',
  taxPayable: 'tax payable',
  bank: 'bank',
  payable: 'payable',
  expenseDefault: 'default expense',
  employeeReimbursements: 'employee reimbursements',
  salaryExpense: 'salary expense',
  payrollDeductions: 'payroll deductions',
  inputTax: 'input tax',
  employerContributionExpense: 'employer contribution expense',
  statutoryPayable: 'statutory payable',
  paymentFees: 'payment fees',
  taxWithheld: 'tax withheld',
  employeeAdvances: 'employee advances',
  interestIncome: 'interest income',
};
/** "Map the receivable and revenue accounts in Accounts settings". */
export function missingAccounts(keys: string[]) {
  const names = keys.map((k) => ACCOUNT_NAMES[k] ?? k);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `Map the ${list} account${names.length > 1 ? 's' : ''} in Accounts settings`;
}

/** Inside "Post now": automatic posting being off doesn't stop it, since someone asked for it. */
const forced = new AsyncLocalStorage<boolean>();
export const postingForced = () => forced.getStore() === true;

export type TrackedDoc = { sourceType: string; sourceId: string; poster: string; args: unknown[]; label?: string };

/** JSON-safe copy of the arguments (ids to strings, dates kept), so the posting can be run again later. */
function storable(v: unknown): unknown {
  if (v instanceof mongoose.Types.ObjectId) return String(v);
  if (v instanceof Date) return v;
  if (Array.isArray(v)) return v.map(storable);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, storable(x)]));
  return v;
}

export async function tracked<T>(orgId: string, doc: TrackedDoc, body: (doc: TrackedDoc) => Promise<T | null>): Promise<T | null> {
  let orgOid: mongoose.Types.ObjectId;
  try {
    orgOid = toOrgOid(orgId);
  } catch {
    return body(doc);
  }
  const key = { taskflowOrganizationId: orgOid, sourceType: doc.sourceType, sourceId: String(doc.sourceId) };
  const record = (kind: 'skipped' | 'failed', reason: string) =>
    PostingIssue.updateOne(
      key,
      {
        $set: { kind, reason: reason.slice(0, 500), poster: doc.poster, args: storable(doc.args), lastAt: new Date(), resolvedAt: null, ...(doc.label ? { label: doc.label } : {}) },
        $setOnInsert: { firstAt: new Date() },
        $inc: { attempts: 1 },
      },
      { upsert: true }
    ).catch((e) => console.error('[ledger] could not record posting issue', e));
  try {
    const out = await body(doc);
    // Posted, already posted, or nothing to post any more: whatever was open for it is done.
    await PostingIssue.updateOne({ ...key, resolvedAt: null }, { $set: { resolvedAt: new Date(), ...(doc.label ? { label: doc.label } : {}) } }).catch(() => undefined);
    return out;
  } catch (err) {
    if (err instanceof NotPosted) {
      await record('skipped', err.reason);
      return null;
    }
    await record('failed', err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** Every posting that can be run again from a recorded issue. Loaded lazily, so this file imports no posting code. */
async function poster(name: string): Promise<(orgId: string, ...args: never[]) => Promise<unknown>> {
  const ledger = await import('./ledger.service');
  const table: Record<string, unknown> = {
    invoice: ledger.postInvoice,
    payment: ledger.postPayment,
    expense: ledger.postExpense,
    expense_payment: ledger.postExpensePayment,
    bill: ledger.postBill,
    bill_payment: ledger.postBillPayment,
    payroll: ledger.postPayroll,
    payroll_employer: ledger.postPayrollEmployerContributions,
    credit_note: ledger.postCreditNote,
    loan_payout: ledger.postLoanPayout,
    loan_recovery: ledger.postLoanRecovery,
    settlement: ledger.postSettlement,
  };
  if (name === 'customer_payment') return (await import('../billing/billingPayments.service')).postRecordedPayment as never;
  if (name === 'vendor_credit') return (await import('./payablesExtra.service')).postVendorCredit as never;
  const fn = table[name];
  if (!fn) throw new ApiError(400, 'This document can no longer be posted from here');
  return fn as never;
}

export async function listUnposted(ws: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const rows = await PostingIssue.find({ taskflowOrganizationId: orgOid, resolvedAt: null }).sort({ lastAt: -1 }).limit(500).select('-args').lean();
  const total = await PostingIssue.countDocuments({ taskflowOrganizationId: orgOid, resolvedAt: null });
  const reasons = new Map<string, number>();
  for (const r of rows) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
  return { total, reasons: [...reasons].map(([reason, count]) => ({ reason, count })), rows };
}

export async function countUnposted(orgOid: mongoose.Types.ObjectId) {
  return PostingIssue.countDocuments({ taskflowOrganizationId: orgOid, resolvedAt: null });
}

/** Post one recorded document again. Says whether it is in the books now, or why not. */
export async function postNow(ws: string | null | undefined, issueId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(issueId)) throw new ApiError(404, 'Not found');
  const issue = await PostingIssue.findOne({ _id: issueId, taskflowOrganizationId: orgOid }).lean();
  if (!issue) throw new ApiError(404, 'Not found');
  if (issue.resolvedAt) return { id: issueId, label: issue.label ?? null, posted: true, reason: null };
  const fn = await poster(issue.poster);
  try {
    await forced.run(true, () => fn(orgId, ...((issue.args as never[]) ?? [])));
  } catch (err) {
    // Already recorded as failed by `tracked`.
    if (!(err instanceof ApiError)) console.error(`[ledger] post now ${issue.sourceType} ${issue.sourceId} failed:`, err);
  }
  const after = await PostingIssue.findById(issue._id).select('resolvedAt reason label').lean();
  return { id: issueId, label: after?.label ?? issue.label ?? null, posted: Boolean(after?.resolvedAt), reason: after?.resolvedAt ? null : after?.reason ?? null };
}

/** Post every open document again, oldest first, one at a time. */
export async function postAll(ws: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const open = await PostingIssue.find({ taskflowOrganizationId: orgOid, resolvedAt: null }).sort({ firstAt: 1 }).limit(500).select('_id').lean();
  const results = [];
  for (const o of open) results.push(await postNow(ws, String(o._id)));
  return { tried: results.length, posted: results.filter((r) => r.posted).length, results };
}
