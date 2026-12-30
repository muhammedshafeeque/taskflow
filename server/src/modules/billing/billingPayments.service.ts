/**
 * Payment register (AUT-150). Every customer payment is a BillingPayment with its own date, method, reference, fees and
 * tax withheld. One payment can settle several invoices, and what is left over stays on it as the customer's credit,
 * to apply to a later invoice or refund. A wrong payment is reversed and money paid back is refunded; both post their
 * own journal entries and reopen the invoices they touch. An invoice's amountPaid is the sum of what live payments
 * apply to it.
 */
import { roundMoney } from '../../shared/money';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { JournalEntry, LedgerAccount } from '../ledger/ledger.models';
import { createJournal, getAccountsSettings, postExchangeDifference, postInvoice, reverseSourceEntries, type PaidVia } from '../ledger/ledger.service';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { missingAccounts, notPosted, postingForced, tracked } from '../ledger/postingIssues.service';
import { BillingInvoice } from './models/billingInvoice.model';
import { BILLING_PAYMENT_METHODS, BillingPayment, type BillingPaymentMethod, type IBillingPayment } from './models/billingPayment.model';

type Ws = string | null | undefined;
// Amounts in the payment's currency's decimal places (AUT-359): 3 for KWD, 0 for JPY. With no currency, 2.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const EPS = 0.005;

export type PaymentInput = {
  accountId?: unknown;
  date?: unknown;
  /** Old name for the date, still sent by older clients. */
  paidDate?: unknown;
  method?: unknown;
  reference?: unknown;
  amount?: unknown;
  fees?: unknown;
  taxWithheld?: unknown;
  bankLedgerAccountId?: unknown;
  notes?: unknown;
  /** Only used when the payment settles no invoice (all of it is credit); otherwise the invoices' currency. */
  currency?: unknown;
  allocations?: Array<{ invoiceId?: unknown; amount?: unknown }>;
};

/** How a payment came in, when the server records it rather than a person (a gateway webhook, a matched bank line). */
export type PaymentOrigin = { source?: 'manual' | 'gateway' | 'bank_match'; posting?: PaidVia & { ref: string }; actorUserId?: string };

function money(v: unknown, label: string, { allowZero = true } = {}, currency?: string | null): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw new ApiError(400, `${label} must be ${allowZero ? 'zero or more' : 'more than zero'}`);
  return round2(n, currency);
}

function parseDate(v: unknown, label = 'Payment date'): Date {
  if (v === undefined || v === null || v === '') return new Date();
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a valid date`);
  // A day ahead is allowed for time zones; a payment can't come in next week.
  if (d.getTime() > Date.now() + 36 * 3600 * 1000) throw new ApiError(400, `${label} can't be in the future`);
  return d;
}

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const userOid = (id?: string) => (id && mongoose.isValidObjectId(id) ? oid(id) : undefined);
const open = (inv: { total: number; amountPaid?: number; amountCredited?: number; currency?: string }) =>
  round2((inv.total ?? 0) - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0), inv.currency);

/** Status of an invoice once a payment is taken off it: paid goes back to sent, or overdue when the due date has passed. */
function reopenedStatus(inv: { status: string; dueDate?: Date | null }) {
  if (inv.status !== 'paid') return inv.status;
  return inv.dueDate && new Date(inv.dueDate).getTime() < Date.now() ? 'overdue' : 'sent';
}

/**
 * Add (or with a negative amount, take off) what a payment applies to one invoice, without going over its total. The
 * dated line also goes on the invoice's own list of payments, which the customer's statement reads (AUT-153); a
 * reversal or refund is a negative line on its own date.
 */
async function moveInvoicePaid(orgOid: mongoose.Types.ObjectId, invoiceId: mongoose.Types.ObjectId, amount: number, line: { date: Date; ref: string }) {
  const filter: Record<string, unknown> = { _id: invoiceId, taskflowOrganizationId: orgOid };
  if (amount > 0) {
    filter.status = { $in: ['sent', 'overdue'] };
    filter.$expr = { $lte: [{ $add: ['$amountPaid', { $ifNull: ['$amountCredited', 0] }, amount] }, { $add: ['$total', EPS] }] };
  }
  const inv = await BillingInvoice.findOneAndUpdate(
    filter,
    { $inc: { amountPaid: amount }, $push: { payments: { amount, date: line.date, ref: line.ref } } },
    { new: true }
  );
  if (!inv) return null;
  inv.amountPaid = round2(Math.max(0, inv.amountPaid), inv.currency);
  if (amount > 0 && inv.amountPaid + (inv.amountCredited ?? 0) >= inv.total - 0.01) {
    inv.status = 'paid';
    inv.postedToAccounts = true;
  } else if (amount < 0) {
    inv.status = reopenedStatus(inv) as typeof inv.status;
  }
  await inv.save();
  return inv;
}

/** Takes back an allocation that failed half way, with its line on the invoice, as if it was never made. */
async function undoInvoicePaid(orgOid: mongoose.Types.ObjectId, invoiceId: mongoose.Types.ObjectId, amount: number, ref: string) {
  const inv = await BillingInvoice.findOneAndUpdate(
    { _id: invoiceId, taskflowOrganizationId: orgOid },
    { $inc: { amountPaid: -amount }, $pull: { payments: { ref } } },
    { new: true }
  );
  if (!inv) return;
  inv.amountPaid = round2(Math.max(0, inv.amountPaid), inv.currency);
  inv.status = reopenedStatus(inv) as typeof inv.status;
  await inv.save();
}

function invoiceEvent(inv: { _id: unknown; number: string; status: string; total: number; amountPaid?: number; currency: string; dueDate?: Date }) {
  return { invoiceId: String(inv._id), number: inv.number, status: inv.status, total: inv.total, amountPaid: inv.amountPaid ?? 0, currency: inv.currency, dueDate: inv.dueDate ?? null };
}

/**
 * The payment's journal: DR bank (what reached it), DR fees, DR tax withheld / CR receivable (the whole amount, so
 * credit left over shows as an advance from the customer). Nothing is posted while automatic posting is off.
 */
async function postPaymentJournal(orgId: string, p: IBillingPayment, actorUserId?: string) {
  return tracked(orgId, { sourceType: 'payment', sourceId: p.journalRef, poster: 'customer_payment', args: [String(p._id), actorUserId], label: `Customer payment ${p.reference || p.journalRef}`.trim() }, async () => {
  const s = await getAccountsSettings(orgId);
  const acct = (k: string) => (s.accountMap as Record<string, string | undefined>)[k];
  const bank = p.bankLedgerAccountId ? String(p.bankLedgerAccountId) : acct('bank');
  // Listed as not posted with the reason (AUT-164); "Post now" goes ahead while automatic posting is off.
  if (!s.autoPost && !postingForced()) notPosted('Automatic posting is off in Accounts settings');
  const missing = [...(bank ? [] : ['bank']), ...(acct('receivable') ? [] : ['receivable'])];
  if (missing.length) notPosted(missingAccounts(missing));
  const feesAcct = acct('paymentFees') ?? acct('expenseDefault');
  const lines = [
    { accountId: bank!, debit: round2(p.amount - p.fees - p.taxWithheld, p.currency), description: p.reference || undefined },
    ...(p.fees > 0 ? [{ accountId: feesAcct!, debit: p.fees, description: 'Payment fees' }] : []),
    ...(p.taxWithheld > 0 ? [{ accountId: acct('taxWithheld')!, debit: p.taxWithheld, description: 'Tax withheld by the customer' }] : []),
    { accountId: acct('receivable')!, credit: p.amount },
  ];
  const numbers = await invoiceNumbers(p.allocations.map((a) => a.invoiceId));
  const entry = await createJournal(
    orgId,
    {
      date: p.date.toISOString(),
      memo: numbers.length ? `Payment for invoice ${numbers.join(', ')}` : 'Customer payment on account',
      currency: p.currency,
      lines,
      sourceType: 'payment',
      sourceId: p.journalRef,
    },
    actorUserId
  );
  // A foreign-currency payment for one invoice clears it at that invoice's rate, with the difference as an exchange
  // gain or loss (AUT-157). A split payment or one that leaves credit is not yet split by invoice.
  if (entry && p.allocations.length === 1 && p.unappliedAmount === 0) {
    await postExchangeDifference(orgId, entry, { sourceType: 'invoice', sourceId: String(p.allocations[0].invoiceId) }, acct('receivable')!, 'credit', `payment for invoice ${numbers[0] ?? ''}`);
  }
  return entry;
  });
}

/** Post a recorded customer payment again, from the list of documents not in the books (AUT-164). */
export async function postRecordedPayment(orgId: string, paymentId: string, actorUserId?: string) {
  const p = await BillingPayment.findOne({ _id: paymentId, taskflowOrganizationId: toOrgOid(orgId) });
  if (!p) return null;
  if ((p as unknown as { status?: string }).status === 'reversed') return null;
  return postPaymentJournal(orgId, p as unknown as IBillingPayment, actorUserId);
}

async function invoiceNumbers(ids: mongoose.Types.ObjectId[]) {
  if (!ids.length) return [];
  const rows = await BillingInvoice.find({ _id: { $in: ids } }).select('number').lean();
  return rows.map((r) => r.number);
}

/** Checks, before anything changes, that the fees and tax withheld have an account to go to. */
async function assertPostable(orgId: string, fees: number, taxWithheld: number) {
  const s = await getAccountsSettings(orgId);
  if (!s.autoPost) return;
  const map = s.accountMap as Record<string, string | undefined>;
  if (fees > 0 && !map.paymentFees && !map.expenseDefault) throw new ApiError(400, 'Choose an account for payment fees in Accounts settings first');
  if (taxWithheld > 0 && !map.taxWithheld) throw new ApiError(400, 'Choose an account for tax withheld by customers in Accounts settings first');
}

async function assertBankAccount(orgOid: mongoose.Types.ObjectId, id: unknown) {
  if (id === undefined || id === null || id === '') return undefined;
  if (!mongoose.isValidObjectId(String(id))) throw new ApiError(400, 'Unknown bank account');
  const a = await LedgerAccount.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('type').lean();
  if (!a) throw new ApiError(400, 'Unknown bank account');
  if ((a as { type?: string }).type && (a as { type?: string }).type !== 'asset') throw new ApiError(400, 'Payments go to an asset account, such as a bank');
  return oid(id);
}

/**
 * Record a customer payment. `allocations` say which invoices it settles and how much of each; the rest of `amount`
 * becomes the customer's credit. Allocations are applied one at a time and only while each invoice still has that much
 * open, so two payments recorded at the same moment can't take an invoice past its total.
 */
export async function createPayment(workspaceId: Ws, input: PaymentInput, origin: PaymentOrigin = {}) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  // The currency comes first, so amounts are read in its decimal places (AUT-359).
  const firstInvoice = (input.allocations ?? []).map((a) => a?.invoiceId).find((id) => id && mongoose.isValidObjectId(String(id)));
  const currencyHint = firstInvoice
    ? (await BillingInvoice.findOne({ _id: firstInvoice, taskflowOrganizationId: orgOid }).select('currency').lean())?.currency
    : undefined;
  // With no currency yet, amounts are read in two decimal places, as before.
  const cur = currencyHint ?? (input.currency ? String(input.currency).trim().toUpperCase() : undefined);
  const amount = money(input.amount, 'Payment amount', { allowZero: false }, cur);
  if (!amount) throw new ApiError(400, 'Payment amount must be more than zero');
  const fees = money(input.fees, 'Fees', {}, cur);
  const taxWithheld = money(input.taxWithheld, 'Tax withheld', {}, cur);
  if (fees + taxWithheld > amount + EPS) throw new ApiError(400, 'Fees and tax withheld can\'t be more than the payment');
  const method = String(input.method ?? (origin.source === 'gateway' ? 'gateway' : 'bank_transfer')) as BillingPaymentMethod;
  if (!BILLING_PAYMENT_METHODS.includes(method)) throw new ApiError(400, `Method must be one of ${BILLING_PAYMENT_METHODS.join(', ')}`);
  const date = origin.posting?.date ?? parseDate(input.date ?? input.paidDate);
  const bankLedgerAccountId = origin.posting?.bank ? oid(origin.posting.bank) : await assertBankAccount(orgOid, input.bankLedgerAccountId);

  // Which invoices, how much each, and that they all belong to one customer and currency.
  const wanted = new Map<string, number>();
  for (const a of input.allocations ?? []) {
    if (!a?.invoiceId || !mongoose.isValidObjectId(String(a.invoiceId))) throw new ApiError(400, 'Unknown invoice in the payment');
    const amt = money(a.amount, 'Each invoice amount', { allowZero: false }, cur);
    wanted.set(String(a.invoiceId), round2((wanted.get(String(a.invoiceId)) ?? 0) + amt, cur));
  }
  const invoices = wanted.size
    ? await BillingInvoice.find({ _id: { $in: [...wanted.keys()] }, taskflowOrganizationId: orgOid }).lean()
    : [];
  if (invoices.length !== wanted.size) throw new ApiError(404, 'Invoice not found');
  let accountId = input.accountId ? String(input.accountId) : invoices[0] ? String(invoices[0].accountId) : '';
  if (!accountId || !mongoose.isValidObjectId(accountId)) throw new ApiError(400, 'Choose the customer who paid');
  if (!(await CrmAccount.exists({ _id: accountId, taskflowOrganizationId: orgOid }))) throw new ApiError(404, 'Account not found');
  const currency = invoices[0]?.currency ?? (input.currency ? String(input.currency).trim().toUpperCase() : 'USD');
  for (const inv of invoices) {
    if (String(inv.accountId) !== accountId) throw new ApiError(400, `Invoice ${inv.number} belongs to another customer`);
    if (inv.currency !== currency) throw new ApiError(400, 'All invoices in one payment need the same currency');
    if (inv.status === 'void') throw new ApiError(400, `Invoice ${inv.number} is void`);
    if (inv.status === 'draft') throw new ApiError(400, `Invoice ${inv.number} is a draft. Send it first, then record the payment on it`);
    const amt = wanted.get(String(inv._id))!;
    if (amt > open(inv) + EPS) throw new ApiError(400, `Invoice ${inv.number} has only ${open(inv)} ${inv.currency} open`);
  }
  const applied = round2([...wanted.values()].reduce((s, n) => s + n, 0), currency);
  if (applied > amount + EPS) throw new ApiError(400, 'The invoices add up to more than the payment');
  await assertPostable(orgId, fees, taxWithheld);

  const _id = new mongoose.Types.ObjectId();
  const payment = await BillingPayment.create({
    _id,
    taskflowOrganizationId: orgOid,
    accountId: oid(accountId),
    date,
    method,
    reference: input.reference ? String(input.reference).trim().slice(0, 200) : undefined,
    currency,
    amount,
    fees,
    taxWithheld,
    bankLedgerAccountId,
    allocations: [],
    unappliedAmount: amount,
    source: origin.source ?? 'manual',
    journalRef: origin.posting?.ref ?? `pay:${_id}`,
    notes: input.notes ? String(input.notes).slice(0, 1000) : undefined,
    createdBy: userOid(origin.actorUserId),
  });

  const touched: Awaited<ReturnType<typeof moveInvoicePaid>>[] = [];
  try {
    for (const [invoiceId, amt] of wanted) {
      const inv = await moveInvoicePaid(orgOid, oid(invoiceId), amt, { date, ref: String(_id) });
      if (!inv) throw new ApiError(409, 'One of the invoices was paid or changed at the same moment. Check it and record the payment again');
      touched.push(inv);
      payment.allocations.push({ invoiceId: oid(invoiceId), amount: amt, returned: 0, appliedAt: new Date() });
    }
  } catch (err) {
    for (const a of payment.allocations) await undoInvoicePaid(orgOid, a.invoiceId, a.amount, String(_id));
    await payment.deleteOne();
    throw err;
  }
  payment.unappliedAmount = round2(amount - applied, currency);
  await payment.save();

  const post = async () => {
    // Posting an invoice is idempotent; it makes sure an invoice sent before posting was on is in the books first.
    for (const inv of touched) await postInvoice(orgId, String(inv!._id));
    return postPaymentJournal(orgId, payment, origin.actorUserId);
  };
  // Awaited so a reversal straight after finds the entry; a posting failure never undoes the payment itself.
  if (origin.posting) await post();
  else await post().catch((err) => console.error(`[ledger] auto-post payment ${payment._id} failed:`, err));

  logAudit({
    userId: origin.actorUserId,
    action: 'billing.payment.recorded',
    resourceType: 'billing_payment',
    resourceId: String(payment._id),
    meta: { amount, fees, taxWithheld, currency: payment.currency, method, reference: payment.reference, date, allocations: payment.allocations.map((a) => ({ invoiceId: String(a.invoiceId), amount: a.amount })), credit: payment.unappliedAmount, source: payment.source },
  });
  for (const inv of touched) {
    const alloc = wanted.get(String(inv!._id))!;
    logAudit({ userId: origin.actorUserId, action: 'billing.invoice.payment', resourceType: 'invoice', resourceId: String(inv!._id), meta: { number: inv!.number, amount: alloc, currency: inv!.currency, amountPaid: inv!.amountPaid, status: inv!.status, paymentId: String(payment._id), ref: origin.posting?.ref } });
    emitWorkspaceEvent(orgId, 'invoice.payment_recorded', { ...invoiceEvent(inv!), amount: alloc });
    if (inv!.status === 'paid') emitWorkspaceEvent(orgId, 'invoice.paid', invoiceEvent(inv!));
  }
  return payment.toObject();
}

/**
 * The single-invoice form of a payment, as the invoice page, bank matching and gateway webhooks send it. More than is
 * open on the invoice becomes the customer's credit instead of being dropped.
 */
export async function recordInvoicePayment(
  invoiceId: string,
  workspaceId: Ws,
  input: PaymentInput & { markPaid?: boolean },
  origin: PaymentOrigin = {}
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(invoiceId)) throw new ApiError(404, 'Invoice not found');
  const invoice = await BillingInvoice.findOne({ _id: invoiceId, taskflowOrganizationId: orgOid }).lean();
  if (!invoice) throw new ApiError(404, 'Invoice not found');
  if (invoice.status === 'void') throw new ApiError(400, 'Cannot record payment on a void invoice');
  // A draft is sent first, so it goes through the invoice approval chain like any other send (AUT-146).
  if (invoice.status === 'draft') throw new ApiError(400, 'Send the invoice first, then record the payment on it');
  const outstanding = open(invoice);
  const amount = input.markPaid ? outstanding : money(input.amount, 'Payment amount', {}, invoice.currency);
  if (!(amount > 0)) throw new ApiError(400, input.markPaid ? 'This invoice has nothing left to pay' : 'Payment amount must be greater than zero');
  const toInvoice = round2(Math.min(amount, Math.max(0, outstanding)), invoice.currency);
  // Money a gateway took is real even when the invoice is already settled: it is kept as credit. A person is told.
  if (toInvoice <= 0 && origin.source !== 'gateway') throw new ApiError(400, 'This invoice is already paid. Record the money on the customer as credit instead');
  return createPayment(
    workspaceId,
    { ...input, amount, accountId: invoice.accountId, currency: invoice.currency, allocations: toInvoice > 0 ? [{ invoiceId, amount: toInvoice }] : [] },
    origin
  );
}

/** What the recorded payments still apply to an invoice: what voiding it would move to the customer's credit. */
export async function paymentsOnInvoice(orgOid: mongoose.Types.ObjectId, invoiceId: mongoose.Types.ObjectId, currency?: string) {
  const rows = await BillingPayment.find({ taskflowOrganizationId: orgOid, status: 'recorded', 'allocations.invoiceId': invoiceId }).select('allocations').lean();
  let total = 0;
  for (const p of rows) for (const a of p.allocations) if (String(a.invoiceId) === String(invoiceId)) total += a.amount - (a.returned ?? 0);
  return round2(Math.max(0, total), currency);
}

/**
 * An invoice is being voided (AUT-307, AUT-309): what each recorded payment applied to it goes back onto that payment
 * as the customer's credit, to put on another invoice or refund. The allocation keeps what it applied, with all of it
 * returned. No journal: the payment's entry stays, and with the invoice's entry voided its credit to receivables is
 * the customer's advance, as for any payment that leaves credit. Returns what moved, by payment.
 */
export async function releaseInvoicePayments(orgOid: mongoose.Types.ObjectId, invoiceId: mongoose.Types.ObjectId, currency?: string) {
  const moved: { paymentId: string; amount: number }[] = [];
  const rows = await BillingPayment.find({ taskflowOrganizationId: orgOid, status: 'recorded', 'allocations.invoiceId': invoiceId });
  for (const p of rows) {
    let fromThis = 0;
    for (let i = 0; i < p.allocations.length; i++) {
      const a = p.allocations[i];
      if (String(a.invoiceId) !== String(invoiceId)) continue;
      const left = round2(a.amount - (a.returned ?? 0), p.currency);
      if (left <= 0) continue;
      // Only while nothing else changed this allocation or the payment's credit at the same moment.
      const done = await BillingPayment.updateOne(
        { _id: p._id, status: 'recorded', [`allocations.${i}.returned`]: a.returned ?? 0, [`allocations.${i}.invoiceId`]: invoiceId },
        { $inc: { [`allocations.${i}.returned`]: left, unappliedAmount: left } }
      );
      if (!done.modifiedCount) throw new ApiError(409, 'A payment on this invoice changed at the same moment. Check it and void the invoice again');
      fromThis = round2(fromThis + left, p.currency);
    }
    if (fromThis > 0) moved.push({ paymentId: String(p._id), amount: fromThis });
  }
  return { moved, total: round2(moved.reduce((s, m) => s + m.amount, 0), currency) };
}

/** Apply a payment's left-over credit to open invoices of the same customer. No journal: it stays in receivables. */
export async function applyPaymentCredit(paymentId: string, workspaceId: Ws, input: { allocations?: Array<{ invoiceId?: unknown; amount?: unknown }> }, actorUserId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const payment = await loadPayment(orgOid, paymentId);
  if (payment.status !== 'recorded') throw new ApiError(400, `This payment was ${payment.status}`);
  const wanted = (input.allocations ?? []).map((a) => {
    if (!a?.invoiceId || !mongoose.isValidObjectId(String(a.invoiceId))) throw new ApiError(400, 'Unknown invoice');
    return { invoiceId: String(a.invoiceId), amount: money(a.amount, 'Each invoice amount', { allowZero: false }, payment.currency) };
  });
  if (!wanted.length) throw new ApiError(400, 'Choose the invoices to apply the credit to');
  const total = round2(wanted.reduce((s, a) => s + a.amount, 0), payment.currency);
  if (total > payment.unappliedAmount + EPS) throw new ApiError(400, `Only ${payment.unappliedAmount} ${payment.currency} of credit is left on this payment`);
  const invoices = await BillingInvoice.find({ _id: { $in: wanted.map((w) => w.invoiceId) }, taskflowOrganizationId: orgOid }).lean();
  for (const w of wanted) {
    const inv = invoices.find((i) => String(i._id) === w.invoiceId);
    if (!inv) throw new ApiError(404, 'Invoice not found');
    if (String(inv.accountId) !== String(payment.accountId)) throw new ApiError(400, `Invoice ${inv.number} belongs to another customer`);
    if (inv.currency !== payment.currency) throw new ApiError(400, `Invoice ${inv.number} is in ${inv.currency}, the credit in ${payment.currency}`);
    if (inv.status !== 'sent' && inv.status !== 'overdue') throw new ApiError(400, `Invoice ${inv.number} is ${inv.status}`);
  }
  // Take the credit off first, atomically, so two people can't spend the same credit.
  const claimed = await BillingPayment.findOneAndUpdate(
    { _id: payment._id, status: 'recorded', unappliedAmount: { $gte: total - EPS } },
    { $inc: { unappliedAmount: -total } },
    { new: true }
  );
  if (!claimed) throw new ApiError(409, 'The credit was used at the same moment. Check it and try again');
  const done: { invoiceId: string; amount: number }[] = [];
  const creditRef = `${payment._id}:credit:${new mongoose.Types.ObjectId()}`;
  try {
    for (const w of wanted) {
      const inv = await moveInvoicePaid(orgOid, oid(w.invoiceId), w.amount, { date: new Date(), ref: creditRef });
      if (!inv) throw new ApiError(409, 'One of the invoices was paid or changed at the same moment. Check it and try again');
      done.push(w);
      claimed.allocations.push({ invoiceId: oid(w.invoiceId), amount: w.amount, returned: 0, appliedAt: new Date() });
      emitWorkspaceEvent(orgId, 'invoice.payment_recorded', { ...invoiceEvent(inv), amount: w.amount });
      if (inv.status === 'paid') emitWorkspaceEvent(orgId, 'invoice.paid', invoiceEvent(inv));
    }
  } catch (err) {
    for (const d of done) await undoInvoicePaid(orgOid, oid(d.invoiceId), d.amount, creditRef);
    await BillingPayment.updateOne({ _id: payment._id }, { $inc: { unappliedAmount: total } });
    throw err;
  }
  claimed.unappliedAmount = round2(claimed.unappliedAmount, claimed.currency);
  await claimed.save();
  logAudit({ userId: actorUserId, action: 'billing.payment.credit_applied', resourceType: 'billing_payment', resourceId: String(payment._id), meta: { allocations: wanted, creditLeft: claimed.unappliedAmount } });
  return claimed.toObject();
}

async function loadPayment(orgOid: mongoose.Types.ObjectId, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Payment not found');
  const p = await BillingPayment.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!p) throw new ApiError(404, 'Payment not found');
  return p;
}

/**
 * Reverse a payment recorded by mistake (or a cheque that bounced): every invoice it settled is reopened by what it
 * applied, and a reversing journal entry is posted on the reversal date, so the original entry stays as history.
 */
export async function reversePayment(paymentId: string, workspaceId: Ws, input: { reason?: unknown; date?: unknown }, actorUserId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give a reason for reversing the payment');
  const date = parseDate(input.date, 'Reversal date');
  const payment = await loadPayment(orgOid, paymentId);
  if (payment.status === 'reversed') throw new ApiError(400, 'This payment is already reversed');
  if (payment.refundedAmount > 0) throw new ApiError(400, 'Part of this payment was refunded, so it can\'t be reversed. Refund the rest instead');
  const claimed = await BillingPayment.findOneAndUpdate(
    { _id: payment._id, status: 'recorded', refundedAmount: 0 },
    { $set: { status: 'reversed', reversedAt: date, reversedBy: userOid(actorUserId), reverseReason: reason.slice(0, 1000) } },
    { new: true }
  );
  if (!claimed) throw new ApiError(409, 'The payment changed at the same moment. Check it and try again');
  const reopened = [];
  for (const a of claimed.allocations) {
    const left = round2(a.amount - (a.returned ?? 0), claimed.currency);
    if (left <= 0) continue;
    const inv = await moveInvoicePaid(orgOid, a.invoiceId, -left, { date, ref: `${claimed._id}:reversal` });
    if (inv) reopened.push(inv);
  }
  // The payment's entry stays as history; a reversing entry goes on the reversal date, with any exchange difference
  // it made (AUT-158 reversals, AUT-157 exchange differences).
  const originals = await JournalEntry.find({ taskflowOrganizationId: orgOid, sourceType: 'payment', sourceId: claimed.journalRef, status: 'posted' }).select('_id').lean();
  const why = `Payment reversed: ${reason}`.slice(0, 500);
  await reverseSourceEntries(orgId, 'payment', claimed.journalRef, date, why, actorUserId);
  for (const o of originals) await reverseSourceEntries(orgId, 'fx_realised', String(o._id), date, why, actorUserId);
  logAudit({ userId: actorUserId, action: 'billing.payment.reversed', resourceType: 'billing_payment', resourceId: String(claimed._id), meta: { reason, amount: claimed.amount, currency: claimed.currency, invoices: reopened.map((i) => i.number) } });
  for (const inv of reopened) {
    logAudit({ userId: actorUserId, action: 'billing.invoice.payment_reversed', resourceType: 'invoice', resourceId: String(inv._id), meta: { number: inv.number, paymentId: String(claimed._id), amountPaid: inv.amountPaid, status: inv.status, reason } });
    emitWorkspaceEvent(orgId, 'invoice.payment_reversed', invoiceEvent(inv));
  }
  return claimed.toObject();
}

/**
 * Pay money back to the customer. It comes out of the payment's unused credit first, then out of the invoices it
 * settled (newest first), which reopen. Posts DR receivable / CR bank on the refund date.
 */
export async function refundPayment(
  paymentId: string,
  workspaceId: Ws,
  input: { amount?: unknown; date?: unknown; reference?: unknown; reason?: unknown },
  actorUserId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const payment = await loadPayment(orgOid, paymentId);
  const amount = money(input.amount, 'Refund amount', { allowZero: false }, payment.currency);
  if (!amount) throw new ApiError(400, 'Refund amount must be more than zero');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give a reason for the refund');
  const date = parseDate(input.date, 'Refund date');
  if (payment.status !== 'recorded') throw new ApiError(400, `This payment was ${payment.status}`);
  const refundable = round2(payment.amount - payment.refundedAmount, payment.currency);
  if (amount > refundable + EPS) throw new ApiError(400, `Only ${refundable} ${payment.currency} of this payment can be refunded`);

  // Claim the refund on the payment first, so two refunds can't take out more than was paid.
  const fromCredit = round2(Math.min(amount, payment.unappliedAmount), payment.currency);
  const claimed = await BillingPayment.findOneAndUpdate(
    { _id: payment._id, status: 'recorded', refundedAmount: payment.refundedAmount, unappliedAmount: payment.unappliedAmount },
    { $inc: { refundedAmount: amount, unappliedAmount: -fromCredit } },
    { new: true }
  );
  if (!claimed) throw new ApiError(409, 'The payment changed at the same moment. Check it and try again');

  let fromInvoices = round2(amount - fromCredit, payment.currency);
  const reopened = [];
  for (let i = claimed.allocations.length - 1; i >= 0 && fromInvoices > EPS; i--) {
    const a = claimed.allocations[i];
    const take = round2(Math.min(a.amount - (a.returned ?? 0), fromInvoices), payment.currency);
    if (take <= 0) continue;
    const inv = await moveInvoicePaid(orgOid, a.invoiceId, -take, { date, ref: `${claimed._id}:refund:${claimed.refunds.length + 1}` });
    if (inv) reopened.push(inv);
    a.returned = round2((a.returned ?? 0) + take, payment.currency);
    fromInvoices = round2(fromInvoices - take, payment.currency);
  }
  const journalRef = `${claimed.journalRef}:refund:${claimed.refunds.length + 1}`;
  claimed.refunds.push({
    date,
    amount,
    reference: input.reference ? String(input.reference).trim().slice(0, 200) : undefined,
    reason: reason.slice(0, 1000),
    journalRef,
    createdBy: userOid(actorUserId),
    createdAt: new Date(),
  });
  claimed.unappliedAmount = round2(Math.max(0, claimed.unappliedAmount), claimed.currency);
  if (claimed.refundedAmount >= claimed.amount - EPS) claimed.status = 'refunded';
  await claimed.save();

  const s = await getAccountsSettings(orgId);
  const map = s.accountMap as Record<string, string | undefined>;
  const bank = claimed.bankLedgerAccountId ? String(claimed.bankLedgerAccountId) : map.bank;
  if (s.autoPost && bank && map.receivable) {
    await createJournal(
      orgId,
      {
        date: date.toISOString(),
        memo: `Refund to customer${claimed.reference ? ` (${claimed.reference})` : ''}`,
        currency: claimed.currency,
        lines: [
          { accountId: map.receivable, debit: amount },
          { accountId: bank, credit: amount },
        ],
        sourceType: 'payment_refund',
        sourceId: journalRef,
      },
      actorUserId
    );
  }
  logAudit({ userId: actorUserId, action: 'billing.payment.refunded', resourceType: 'billing_payment', resourceId: String(claimed._id), meta: { amount, fromCredit, currency: claimed.currency, reason, invoices: reopened.map((i) => i.number) } });
  for (const inv of reopened) {
    logAudit({ userId: actorUserId, action: 'billing.invoice.payment_refunded', resourceType: 'invoice', resourceId: String(inv._id), meta: { number: inv.number, paymentId: String(claimed._id), amountPaid: inv.amountPaid, status: inv.status, reason } });
    emitWorkspaceEvent(orgId, 'invoice.payment_reversed', invoiceEvent(inv));
  }
  return claimed.toObject();
}

export async function listPayments(workspaceId: Ws, query: { accountId?: unknown; invoiceId?: unknown; status?: unknown; withCredit?: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.accountId && mongoose.isValidObjectId(String(query.accountId))) filter.accountId = oid(query.accountId);
  // A payment that was later reversed or refunded still lists on its invoices, with what it applied and gave back.
  if (query.invoiceId && mongoose.isValidObjectId(String(query.invoiceId))) filter['allocations.invoiceId'] = oid(query.invoiceId);
  if (query.status && typeof query.status === 'string') filter.status = query.status;
  if (query.withCredit === 'true' || query.withCredit === true) {
    filter.status = 'recorded';
    filter.unappliedAmount = { $gt: 0 };
  }
  return BillingPayment.find(filter).sort({ date: -1, createdAt: -1 }).limit(500).populate('allocations.invoiceId', 'number').lean();
}

export async function getPayment(paymentId: string, workspaceId: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(paymentId)) throw new ApiError(404, 'Payment not found');
  const p = await BillingPayment.findOne({ _id: paymentId, taskflowOrganizationId: orgOid }).populate('allocations.invoiceId', 'number').lean();
  if (!p) throw new ApiError(404, 'Payment not found');
  return p;
}

/** A customer's unused credit from payments, by currency. */
export async function customerCredit(accountId: string, workspaceId: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(accountId)) throw new ApiError(404, 'Account not found');
  const rows = await BillingPayment.aggregate<{ _id: string; credit: number; payments: number }>([
    { $match: { taskflowOrganizationId: orgOid, accountId: oid(accountId), status: 'recorded', unappliedAmount: { $gt: 0 } } },
    { $group: { _id: '$currency', credit: { $sum: '$unappliedAmount' }, payments: { $sum: 1 } } },
  ]);
  return rows.map((r) => ({ currency: r._id, credit: round2(r.credit, r._id), payments: r.payments }));
}
