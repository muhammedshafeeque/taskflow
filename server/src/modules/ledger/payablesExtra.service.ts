/**
 * Payables beyond a single bill (AUT-166): vendor credits applied to bills, vendors' bank details, payment runs that
 * pay many due bills at once with a bank file in the AUT-60 formats, and the payables ageing report.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { logAudit } from '../auditLogs/logAudit';
import { BillingNumberCounter } from '../billing/models/billingNumberCounter.model';
import { HrmsBankFileFormat } from '../hrms/models/hrmsBank.model';
import { GENERIC_FORMAT, cleanBankInput, renderBankFile } from '../hrms/bankPayments.service';
import { vendorBankChanged } from '../procurement/vendorProfile.service';
import { BILL_PAYMENT_METHODS, BankAccount, LedgerAccount, PaymentRun, VendorBankAccount, VendorBill, VendorCredit } from './ledger.models';
import { autoPost, createJournal, getAccountsSettings, voidSourceEntries } from './ledger.service';
import { dayString, endOfDay, parseDay } from './ledgerPeriods';
import { missingAccounts, notPosted, postingForced, tracked } from './postingIssues.service';
import { payBill } from './payables.service';
import { currencyFor } from '../core/baseCurrency';
import { roundMoney } from '../../shared/money';

type Ws = string | null | undefined;
type Oid = mongoose.Types.ObjectId;
// Amounts in the bill's, credit's or bank's currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
const DAY = 86_400_000;

async function nextNumber(orgOid: Oid, scope: string, prefix: string) {
  const c = await BillingNumberCounter.findOneAndUpdate({ taskflowOrganizationId: orgOid, scope }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return `${prefix}${String(c!.seq).padStart(5, '0')}`;
}

async function vendorOf(orgOid: Oid, id: unknown) {
  if (!id || !mongoose.isValidObjectId(String(id))) throw new ApiError(400, 'Choose a vendor');
  const v = await CrmAccount.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('name').lean();
  if (!v) throw new ApiError(404, 'Vendor not found');
  return v as { _id: Oid; name?: string };
}

// ── Vendor credits ──────────────────────────────────────────────────────

export async function listVendorCredits(ws: Ws, q: { vendorAccountId?: string; status?: string } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (q.vendorAccountId && mongoose.isValidObjectId(q.vendorAccountId)) filter.vendorAccountId = oid(q.vendorAccountId);
  if (q.status) filter.status = q.status;
  return VendorCredit.find(filter).populate('vendorAccountId', 'name').populate('applications.billId', 'number').sort({ date: -1 }).limit(300).lean();
}

export async function createVendorCredit(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const vendor = await vendorOf(orgOid, input.vendorAccountId);
  const currency = await currencyFor(orgOid, input.currency);
  const amount = round2(Number(input.amount), currency);
  if (!(amount > 0)) throw new ApiError(400, 'Give the credit amount');
  const date = parseDay(input.date, 'start') ?? new Date();
  let accountId: Oid | undefined;
  if (input.accountId) {
    const a = mongoose.isValidObjectId(String(input.accountId)) ? await LedgerAccount.findOne({ _id: input.accountId, taskflowOrganizationId: orgOid }).select('_id').lean() : null;
    if (!a) throw new ApiError(400, 'Unknown account');
    accountId = a._id as Oid;
  }
  const number = await nextNumber(orgOid, 'vendor_credit', 'VC-');
  const credit = await VendorCredit.create({
    taskflowOrganizationId: orgOid,
    number,
    vendorAccountId: vendor._id,
    vendorCreditRef: input.vendorCreditRef ? String(input.vendorCreditRef).trim().slice(0, 80) : undefined,
    currency,
    date,
    amount,
    accountId,
    reason: input.reason ? String(input.reason).trim().slice(0, 500) : undefined,
    createdBy: oid(userId),
  });
  logAudit({ userId, action: 'accounts.vendor_credit.create', resourceType: 'vendor_credit', resourceId: String(credit._id), meta: { number, amount, vendor: vendor.name } });
  autoPost(() => postVendorCredit(orgId, String(credit._id)), `vendor credit ${number}`);
  return credit.toObject();
}

/** Vendor credit: DR payable / CR the account it reduces (or the default expense account). */
export async function postVendorCredit(orgId: string, creditId: string) {
  return tracked(orgId, { sourceType: 'vendor_credit', sourceId: String(creditId), poster: 'vendor_credit', args: [String(creditId)] }, async (doc) => {
    const s = await getAccountsSettings(orgId);
    const vc = await VendorCredit.findById(creditId).lean();
    if (!vc || vc.status === 'void') return null;
    doc.label = `Vendor credit ${vc.number}`;
    if (!s.autoPost && !postingForced()) notPosted('Automatic posting is off in Accounts settings');
    const credit = vc.accountId ? String(vc.accountId) : s.accountMap.expenseDefault;
    const missing = [...(s.accountMap.payable ? [] : ['payable']), ...(credit ? [] : ['expenseDefault'])];
    if (missing.length) notPosted(missingAccounts(missing));
    return createJournal(orgId, {
      date: vc.date,
      memo: `Vendor credit ${vc.number}${vc.vendorCreditRef ? ` (${vc.vendorCreditRef})` : ''}`,
      currency: vc.currency,
      lines: [
        { accountId: s.accountMap.payable!, debit: vc.amount },
        { accountId: credit!, credit: vc.amount, description: vc.reason ?? undefined },
      ],
      sourceType: 'vendor_credit',
      sourceId: String(vc._id),
    });
  });
}

/** Apply some of a vendor credit to one of that vendor's approved bills in the same currency. */
export async function applyVendorCredit(ws: Ws, creditId: string, input: { billId?: unknown; amount?: unknown }, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(creditId) || !mongoose.isValidObjectId(String(input.billId ?? ''))) throw new ApiError(404, 'Not found');
  const vc = await VendorCredit.findOne({ _id: creditId, taskflowOrganizationId: orgOid }).lean();
  if (!vc) throw new ApiError(404, 'Vendor credit not found');
  if (vc.status !== 'open') throw new ApiError(400, `${vc.number} is ${vc.status === 'void' ? 'void' : 'used up'}`);
  const bill = await VendorBill.findOne({ _id: input.billId, taskflowOrganizationId: orgOid }).lean();
  if (!bill) throw new ApiError(404, 'Bill not found');
  if (bill.status !== 'approved') throw new ApiError(400, `${bill.number} is not an approved bill with something still owed`);
  if (String(bill.vendorAccountId) !== String(vc.vendorAccountId)) throw new ApiError(400, `${bill.number} is from another vendor`);
  if (bill.currency !== vc.currency) throw new ApiError(400, `${bill.number} is in ${bill.currency}, ${vc.number} in ${vc.currency}`);
  const left = round2(vc.amount - vc.amountApplied, vc.currency);
  const owed = round2(bill.total - bill.amountPaid - (bill.amountCredited ?? 0), bill.currency);
  const amount = input.amount === undefined || input.amount === '' ? Math.min(left, owed) : round2(Number(input.amount), vc.currency);
  if (!(amount > 0)) throw new ApiError(400, 'Nothing to apply');
  if (amount > left + 0.005) throw new ApiError(400, `Only ${left} is left on ${vc.number}`);
  if (amount > owed + 0.005) throw new ApiError(400, `Only ${owed} is still owed on ${bill.number}`);
  // Ageing counts the credit from its own date, or the bill's when that is later, not from the day someone applied it.
  const on = new Date(Math.max(new Date(vc.date).getTime(), new Date(bill.billDate).getTime()));
  const took = await VendorCredit.findOneAndUpdate(
    { _id: vc._id, status: 'open', $expr: { $lte: [{ $add: ['$amountApplied', amount] }, { $add: ['$amount', 0.005] }] } },
    { $inc: { amountApplied: amount }, $push: { applications: { billId: bill._id, amount, date: on, appliedBy: oid(userId) } } },
    { new: true }
  );
  if (!took) throw new ApiError(409, `${vc.number} changed at the same moment. Try again`);
  const billed = await VendorBill.findOneAndUpdate(
    { _id: bill._id, status: 'approved', $expr: { $lte: [{ $add: ['$amountPaid', { $ifNull: ['$amountCredited', 0] }, amount] }, { $add: ['$total', 0.005] }] } },
    { $inc: { amountCredited: amount } },
    { new: true }
  );
  if (!billed) {
    await VendorCredit.updateOne({ _id: vc._id }, { $inc: { amountApplied: -amount }, $pull: { applications: { billId: bill._id, date: on } } });
    throw new ApiError(409, `${bill.number} was paid or changed at the same moment. Try again`);
  }
  if (round2(billed.amountPaid + (billed.amountCredited ?? 0), billed.currency) >= billed.total - 0.01) {
    billed.status = 'paid';
    await billed.save();
  }
  if (took.amountApplied >= took.amount - 0.005) {
    took.status = 'applied';
    await took.save();
  }
  logAudit({ userId, action: 'accounts.vendor_credit.apply', resourceType: 'vendor_credit', resourceId: creditId, meta: { number: vc.number, bill: bill.number, amount } });
  return { credit: took.toObject(), bill: billed.toObject() };
}

/** Void a credit nothing was applied from yet; its entry comes out of the books. */
export async function voidVendorCredit(ws: Ws, creditId: string, input: { reason?: unknown }, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const reason = String(input.reason ?? '').trim().slice(0, 500);
  if (reason.length < 3) throw new ApiError(400, 'Give a reason for voiding this credit');
  const vc = await VendorCredit.findOneAndUpdate({ _id: creditId, taskflowOrganizationId: orgOid, status: 'open', amountApplied: 0 }, { $set: { status: 'void', voidReason: reason } }, { new: true }).lean();
  if (!vc) throw new ApiError(400, 'Only an unused vendor credit can be voided');
  await voidSourceEntries(orgId, 'vendor_credit', String(vc._id), `Vendor credit ${vc.number} voided: ${reason}`, userId);
  logAudit({ userId, action: 'accounts.vendor_credit.void', resourceType: 'vendor_credit', resourceId: creditId, meta: { number: vc.number, reason } });
  return vc;
}

// ── Vendor bank details ────────────────────────────────────────────────

const maskBank = (a: { accountName: string; last4: string; routingType?: string | null; routingCode?: string | null; bankName?: string | null; branch?: string | null; ibanEnc?: string | null; updatedAt?: Date | null }) => ({
  accountName: a.accountName,
  accountNumber: `••••${a.last4}`,
  hasIban: Boolean(a.ibanEnc),
  routingType: a.routingType,
  routingCode: a.routingCode,
  bankName: a.bankName ?? null,
  branch: a.branch ?? null,
  updatedAt: a.updatedAt ?? null,
});

export async function getVendorBank(ws: Ws, vendorAccountId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await vendorOf(orgOid, vendorAccountId);
  const a = await VendorBankAccount.findOne({ taskflowOrganizationId: orgOid, vendorAccountId }).lean();
  return a ? maskBank(a) : null;
}

export async function setVendorBank(ws: Ws, vendorAccountId: string, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const vendor = await vendorOf(orgOid, vendorAccountId);
  const c = cleanBankInput(input);
  const before = await VendorBankAccount.findOne({ taskflowOrganizationId: orgOid, vendorAccountId: vendor._id }).select('last4').lean();
  const saved = await VendorBankAccount.findOneAndUpdate(
    { taskflowOrganizationId: orgOid, vendorAccountId: vendor._id },
    {
      $set: { accountName: c.accountName, accountNumberEnc: encryptSecret(c.accountNumber), last4: c.accountNumber.slice(-4), routingType: c.routingType, routingCode: c.routingCode, bankName: c.bankName, branch: c.branch, updatedBy: oid(userId), ...(c.iban ? { ibanEnc: encryptSecret(c.iban) } : {}) },
      ...(c.iban ? {} : { $unset: { ibanEnc: 1 } }),
    },
    { upsert: true, new: true }
  ).lean();
  // Never the numbers themselves.
  logAudit({ userId, action: before ? 'accounts.vendor_bank.update' : 'accounts.vendor_bank.add', resourceType: 'crm_account', resourceId: vendorAccountId, meta: { vendor: vendor.name, from: before ? `••••${before.last4}` : null, to: `••••${saved!.last4}` } });
  // With vendor approval on, a changed payee account sends the vendor back for approval (AUT-200).
  await vendorBankChanged(String(orgOid), String(vendor._id), userId);
  return maskBank(saved!);
}

// ── Payment runs ───────────────────────────────────────────────────────

type Actor = { userId: string };

/** Bills a run can take: approved, something still owed, in the bank's currency, due on or before the day. */
export async function dueBills(ws: Ws, q: { bankAccountId?: unknown; dueBy?: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const bank = q.bankAccountId && mongoose.isValidObjectId(String(q.bankAccountId)) ? await BankAccount.findOne({ _id: q.bankAccountId, taskflowOrganizationId: orgOid }).lean() : null;
  if (!bank) throw new ApiError(400, 'Choose the bank account to pay from');
  const dueBy = parseDay(q.dueBy, 'end') ?? endOfDay(new Date());
  // Bills already in an open run are left out, so nothing is paid twice.
  const inRuns = (await PaymentRun.find({ taskflowOrganizationId: orgOid, status: { $in: ['draft', 'pending_approval', 'approved'] } }).select('items.billId').lean()).flatMap((r) => r.items.map((i) => String(i.billId)));
  const bills = await VendorBill.find({ taskflowOrganizationId: orgOid, status: 'approved', currency: bank.currency, $or: [{ dueDate: { $lte: dueBy } }, { dueDate: null, billDate: { $lte: dueBy } }] })
    .select('number vendorBillRef vendorAccountId dueDate billDate total amountPaid amountCredited currency')
    .populate('vendorAccountId', 'name')
    .sort({ dueDate: 1 })
    .lean();
  return bills
    .filter((b) => !inRuns.includes(String(b._id)))
    .map((b) => ({ ...b, open: round2(b.total - b.amountPaid - (b.amountCredited ?? 0), b.currency) }))
    .filter((b) => b.open > 0);
}

export async function listPaymentRuns(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return PaymentRun.find({ taskflowOrganizationId: orgOid }).populate('bankAccountId', 'name currency').populate('items.vendorAccountId', 'name').sort({ createdAt: -1 }).limit(100).lean();
}

/** A draft run: the given bills, or every due bill when none are given. Each pays what is still owed unless an amount is given. */
export async function createPaymentRun(ws: Ws, input: Record<string, unknown>, actor: Actor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const bank = input.bankAccountId && mongoose.isValidObjectId(String(input.bankAccountId)) ? await BankAccount.findOne({ _id: input.bankAccountId, taskflowOrganizationId: orgOid }).lean() : null;
  if (!bank) throw new ApiError(400, 'Choose the bank account to pay from');
  const payDate = parseDay(input.payDate, 'start') ?? parseDay(dayString(new Date()), 'start')!;
  const method = input.method ? String(input.method) : 'bank_transfer';
  if (!(BILL_PAYMENT_METHODS as readonly string[]).includes(method)) throw new ApiError(400, `Unknown payment method ${method}`);
  const due = await dueBills(ws, { bankAccountId: bank._id, dueBy: input.dueBy ?? dayString(payDate) });
  const wanted = Array.isArray(input.items) ? (input.items as Array<{ billId?: unknown; amount?: unknown }>) : null;
  const items = (wanted ? wanted.map((w) => ({ bill: due.find((d) => String(d._id) === String(w.billId)), amount: w.amount })) : due.map((d) => ({ bill: d, amount: undefined }))).map(({ bill, amount }, i) => {
    if (!bill) throw new ApiError(400, `Line ${i + 1}: the bill is not approved and due, is in another currency, or is already in a run`);
    const a = amount === undefined || amount === '' ? bill.open : round2(Number(amount), bank.currency);
    if (!(a > 0) || a > bill.open + 0.005) throw new ApiError(400, `${bill.number}: pay between 0 and ${bill.open}`);
    return { billId: bill._id, vendorAccountId: (bill.vendorAccountId as unknown as { _id: Oid })._id ?? bill.vendorAccountId, number: bill.number, amount: a };
  });
  if (!items.length) throw new ApiError(400, 'No bills are due for this run');
  const run = await PaymentRun.create({
    taskflowOrganizationId: orgOid,
    number: await nextNumber(orgOid, 'payment_run', 'PR-'),
    bankAccountId: bank._id,
    currency: bank.currency,
    payDate,
    method,
    items,
    total: round2(items.reduce((t, i) => t + i.amount, 0), bank.currency),
    notes: input.notes ? String(input.notes).slice(0, 500) : undefined,
    createdBy: oid(actor.userId),
  });
  logAudit({ userId: actor.userId, action: 'accounts.payment_run.create', resourceType: 'payment_run', resourceId: String(run._id), meta: { number: run.number, bills: items.length, total: run.total } });
  return run.toObject();
}

async function runOf(orgOid: Oid, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Payment run not found');
  const run = await PaymentRun.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!run) throw new ApiError(404, 'Payment run not found');
  return run;
}

/** submit · approve (someone else) · reject (back to draft) · cancel. */
export async function movePaymentRun(ws: Ws, id: string, to: string, actor: Actor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const run = await runOf(orgOid, id);
  const me = actor.userId;
  if (to === 'pending_approval') {
    if (run.status !== 'draft') throw new ApiError(400, 'Only a draft run can be sent for approval');
    run.status = 'pending_approval';
    run.submittedBy = oid(me);
    run.submittedAt = new Date();
  } else if (to === 'approved') {
    if (run.status !== 'pending_approval') throw new ApiError(400, 'Send the run for approval first');
    if (String(run.createdBy) === me || String(run.submittedBy) === me) throw new ApiError(403, 'Someone other than whoever made or sent the run has to approve it');
    run.status = 'approved';
    run.approvedBy = oid(me);
    run.approvedAt = new Date();
  } else if (to === 'draft') {
    if (run.status !== 'pending_approval' && run.status !== 'approved') throw new ApiError(400, 'Only a run waiting for approval or approved can go back to draft');
    run.status = 'draft';
    run.set('approvedBy', undefined);
    run.set('approvedAt', undefined);
  } else if (to === 'cancelled') {
    if (run.status === 'paid') throw new ApiError(400, 'A paid run can not be cancelled. Reverse the payments on the bills');
    run.status = 'cancelled';
  } else throw new ApiError(400, 'Unknown status');
  await run.save();
  logAudit({ userId: me, action: `accounts.payment_run.${to === 'pending_approval' ? 'submit' : to === 'approved' ? 'approve' : to === 'draft' ? 'reject' : 'cancel'}`, resourceType: 'payment_run', resourceId: id, meta: { number: run.number, total: run.total } });
  return run.toObject();
}

/** The bank file formats set up for payroll (AUT-60), which runs can use too. */
export async function listRunFormats(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return HrmsBankFileFormat.find({ taskflowOrganizationId: orgOid }).select('name fileExtension').sort({ name: 1 }).lean();
}

/** The bank file for an approved run, one row per vendor, in the built-in layout or one of the HR bank file formats. */
export async function paymentRunFile(ws: Ws, id: string, input: { formatId?: unknown }, actor: Actor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const run = await runOf(orgOid, id);
  if (run.status !== 'approved' && run.status !== 'paid') throw new ApiError(400, 'Approve the run before making its bank file');
  let format = { ...GENERIC_FORMAT, columns: GENERIC_FORMAT.columns.map((c) => (c.field === 'employeeCode' ? { ...c, header: 'Bills' } : c.field === 'employeeName' ? { ...c, header: 'Vendor' } : c)), referenceTemplate: 'Payment {period} {code}' } as typeof GENERIC_FORMAT;
  if (input.formatId && input.formatId !== 'generic') {
    const f = mongoose.isValidObjectId(String(input.formatId)) ? await HrmsBankFileFormat.findOne({ _id: input.formatId, taskflowOrganizationId: orgOid }).lean() : null;
    if (!f) throw new ApiError(404, 'Bank file format not found');
    format = f as unknown as typeof GENERIC_FORMAT;
  }
  const byVendor = new Map<string, { amount: number; bills: string[] }>();
  for (const i of run.items) {
    const v = byVendor.get(String(i.vendorAccountId)) ?? { amount: 0, bills: [] };
    v.amount = round2(v.amount + i.amount, run.currency);
    v.bills.push(i.number ?? '');
    byVendor.set(String(i.vendorAccountId), v);
  }
  const ids = [...byVendor.keys()].map(oid);
  const [vendors, banks] = await Promise.all([
    CrmAccount.find({ _id: { $in: ids } }).select('name email').lean(),
    VendorBankAccount.find({ taskflowOrganizationId: orgOid, vendorAccountId: { $in: ids } }).lean(),
  ]);
  const missing = ids.filter((v) => !banks.some((b) => String(b.vendorAccountId) === String(v))).map((v) => (vendors.find((x) => String(x._id) === String(v)) as { name?: string } | undefined)?.name ?? String(v));
  if (missing.length) throw new ApiError(400, `Add bank details for ${missing.join(', ')} before making the file`);
  const rows = [...byVendor].map(([vendorId, v]) => {
    const b = banks.find((x) => String(x.vendorAccountId) === vendorId)!;
    const vendor = vendors.find((x) => String(x._id) === vendorId) as { name?: string; email?: string } | undefined;
    return {
      employeeCode: v.bills.join(' '),
      employeeName: vendor?.name ?? '',
      email: vendor?.email ?? '',
      accountName: b.accountName,
      accountNumber: decryptSecret(b.accountNumberEnc),
      iban: b.ibanEnc ? decryptSecret(b.ibanEnc) : '',
      routingCode: b.routingCode ?? '',
      routingType: b.routingType ?? '',
      bankName: b.bankName ?? '',
      branch: b.branch ?? '',
      amount: v.amount,
    };
  });
  const content = renderBankFile(format as never, rows, { currency: run.currency, period: run.number, paymentDate: run.payDate });
  const fileName = `${run.number}-${run.currency}-${String(format.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.${format.fileExtension}`;
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  run.set('file', { fileName, formatName: format.name, sha256, madeAt: new Date(), madeBy: oid(actor.userId) });
  await run.save();
  logAudit({ userId: actor.userId, action: 'accounts.payment_run.file', resourceType: 'payment_run', resourceId: id, meta: { number: run.number, format: format.name, vendors: rows.length, total: run.total, sha256 } });
  return { fileName, mimeType: format.fileExtension === 'csv' ? 'text/csv' : 'text/plain', content };
}

/** The bank has paid the run: record a payment on each bill, on the run's day, from its bank account. */
export async function markPaymentRunPaid(ws: Ws, id: string, input: { reference?: unknown }, actor: Actor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const claimed = await PaymentRun.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid, status: 'approved' }, { $set: { status: 'paid', paidBy: oid(actor.userId), paidAt: new Date() } }, { new: true });
  if (!claimed) throw new ApiError(400, 'Only an approved run can be marked paid');
  const results: Array<{ billId: Oid; ok: boolean; message: string }> = [];
  for (const i of claimed.items) {
    try {
      await payBill(orgId, String(i.billId), { amount: i.amount, date: dayString(claimed.payDate), method: claimed.method, bankAccountId: String(claimed.bankAccountId), reference: input.reference ? String(input.reference) : claimed.number }, undefined, { userId: actor.userId, paymentRunId: claimed._id });
      results.push({ billId: i.billId, ok: true, message: 'Paid' });
    } catch (err) {
      results.push({ billId: i.billId, ok: false, message: err instanceof ApiError ? err.message : 'Something went wrong' });
      if (!(err instanceof ApiError)) console.error('[payables] payment run bill failed', err);
    }
  }
  claimed.set('results', results);
  await claimed.save();
  logAudit({ userId: actor.userId, action: 'accounts.payment_run.paid', resourceType: 'payment_run', resourceId: id, meta: { number: claimed.number, paid: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length } });
  return claimed.toObject();
}

// ── Payables ageing ────────────────────────────────────────────────────

export const AGEING_BUCKETS = ['current', '1-30', '31-60', '61-90', '90+'] as const;

/** Which bucket a bill falls in on a day, by days past its due date (its bill date when it has none). Pure, for tests. */
export function ageingBucket(due: Date, asOf: Date): (typeof AGEING_BUCKETS)[number] {
  const days = Math.floor((asOf.getTime() - due.getTime()) / DAY);
  if (days <= 0) return 'current';
  if (days <= 30) return '1-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

/**
 * What is owed to each vendor on a day, per currency, by days past due (AUT-166). A bill counts from its bill date;
 * payments and credits count from their own dates, so the report for an earlier day is what was owed then.
 */
export async function payablesAgeing(ws: Ws, q: { asOf?: unknown } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const asOf = parseDay(q.asOf, 'end') ?? endOfDay(new Date());
  const bills = await VendorBill.find({ taskflowOrganizationId: orgOid, status: { $in: ['approved', 'paid'] }, billDate: { $lte: asOf } })
    .select('number vendorAccountId currency total amountPaid amountCredited payments billDate dueDate')
    .populate('vendorAccountId', 'name')
    .lean();
  const credits = await VendorCredit.find({ taskflowOrganizationId: orgOid, 'applications.billId': { $in: bills.map((b) => b._id) } }).select('applications currency').lean();
  const creditedBy = new Map<string, number>();
  for (const c of credits) for (const a of c.applications) if (a.date.getTime() <= asOf.getTime()) creditedBy.set(String(a.billId), round2((creditedBy.get(String(a.billId)) ?? 0) + a.amount, c.currency));
  type Row = { vendorAccountId: string; vendor: string; currency: string; bills: number; total: number } & Record<(typeof AGEING_BUCKETS)[number], number>;
  const rows = new Map<string, Row>();
  for (const b of bills) {
    const recorded = (b.payments ?? []).reduce((t, p) => t + p.amount, 0);
    // Payments from before payments had dates are taken as made before the day.
    const paid = round2((b.payments ?? []).filter((p) => p.date.getTime() <= asOf.getTime()).reduce((t, p) => t + p.amount, 0) + Math.max(0, b.amountPaid - recorded), b.currency);
    const open = round2(b.total - paid - (creditedBy.get(String(b._id)) ?? 0), b.currency);
    if (open <= 0.005) continue;
    const vendor = b.vendorAccountId as unknown as { _id: Oid; name?: string } | null;
    const key = `${vendor?._id ?? 'none'}:${b.currency}`;
    const row = rows.get(key) ?? { vendorAccountId: String(vendor?._id ?? ''), vendor: vendor?.name ?? 'Unknown vendor', currency: b.currency, bills: 0, total: 0, current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
    const bucket = ageingBucket(b.dueDate ?? b.billDate, asOf);
    row[bucket] = round2(row[bucket] + open, b.currency);
    row.total = round2(row.total + open, b.currency);
    row.bills += 1;
    rows.set(key, row);
  }
  const list = [...rows.values()].sort((a, b) => a.currency.localeCompare(b.currency) || b.total - a.total);
  const totals = [...new Set(list.map((r) => r.currency))].map((currency) => {
    const t = { currency, total: 0, current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 } as Record<string, number | string>;
    for (const r of list.filter((x) => x.currency === currency)) for (const k of ['total', ...AGEING_BUCKETS]) t[k] = round2((t[k] as number) + (r[k as keyof Row] as number), currency);
    return t;
  });
  return { asOf: dayString(asOf), buckets: AGEING_BUCKETS, rows: list, totals };
}
