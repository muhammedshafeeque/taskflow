/**
 * Bank reconciliation suggestions (AUT-117). For each bank line that is not reconciled yet, the likely match, with a
 * confidence and the reasons: a payment already in the books, an open invoice (money in) or an approved bill (money
 * out). These are plain rules on amounts, references and names, so every suggestion says why.
 *
 * Suggesting changes nothing. Accepting one, alone or in bulk, is what records the payment, posts it to this bank
 * account on the day of the bank line, and reconciles the line.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { recordPayment } from '../billing/billing.service';
import { logAudit } from '../auditLogs/logAudit';
import { BankAccount, BankTransaction, JournalEntry, VendorBill } from './ledger.models';
import { getAccountsSettings } from './ledger.service';
import { matchedEntryIdsIn, matchTransaction, payBill } from './payables.service';
import { roundMoney } from '../../shared/money';

const DAY = 86_400_000;
const WINDOW_DAYS = 7;
const MIN_SCORE = 50;
// In the bank account's currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
/** Letters and digits only, upper case: "INV-0012" and "inv 0012" are the same. */
const squash = (s: string) => s.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
const wordsOf = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4);

export type MatchKind = 'entry' | 'invoice' | 'bill';
export type Suggestion = { kind: MatchKind; id: string; label: string; amount: number; date: string | null; confidence: number; level: 'high' | 'medium' | 'low'; reasons: string[]; link: string | null };

const levelOf = (score: number): Suggestion['level'] => (score >= 85 ? 'high' : score >= 65 ? 'medium' : 'low');

/** How well one candidate fits a bank line. Pure, for tests. */
export function score(line: { amount: number; date: Date; text: string }, c: { amount: number; refs: string[]; name?: string | null; date?: Date | null; exact: boolean }) {
  const reasons: string[] = [];
  let points = 0;
  const text = squash(line.text);
  if (c.exact) {
    points += 50;
    reasons.push('Same amount');
  }
  const ref = c.refs.find((r) => r && squash(r).length >= 3 && text.includes(squash(r)));
  if (ref) {
    points += 40;
    reasons.push(`Reference ${ref} is on the bank line`);
  }
  if (c.name) {
    const said = new Set(wordsOf(line.text));
    const hit = wordsOf(c.name).find((w) => said.has(w));
    if (hit) {
      points += 15;
      reasons.push(`${c.name} is named on the bank line`);
    }
  }
  if (c.date) {
    const days = Math.abs(line.date.getTime() - c.date.getTime()) / DAY;
    if (days <= 2) {
      points += 10;
      reasons.push('Within two days');
    }
  }
  return { confidence: Math.min(100, points), reasons };
}

const SOURCE_LABEL: Record<string, string> = { payment: 'Invoice payment', bill_payment: 'Bill payment', payroll: 'Payroll', expense_payment: 'Expense paid', bank: 'Bank entry', manual: 'Journal entry' };

export async function suggestions(ws: string | null | undefined, bankAccountId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const bank = mongoose.isValidObjectId(bankAccountId) ? await BankAccount.findOne({ _id: bankAccountId, taskflowOrganizationId: orgOid }).lean() : null;
  if (!bank) throw new ApiError(404, 'Bank account not found');
  const lines = await BankTransaction.find({ bankAccountId: bank._id, matchedEntryId: null }).sort({ date: 1 }).limit(300).lean();
  if (!lines.length) return [];
  const matched = await matchedEntryIdsIn(orgOid);
  const first = new Date(Math.min(...lines.map((l) => l.date.getTime())) - WINDOW_DAYS * DAY);
  const last = new Date(Math.max(...lines.map((l) => l.date.getTime())) + WINDOW_DAYS * DAY);
  const [entries, invoices, bills] = await Promise.all([
    JournalEntry.find({ taskflowOrganizationId: orgOid, status: 'posted', reversedById: { $exists: false }, sourceType: { $ne: 'reversal' }, date: { $gte: first, $lte: last }, _id: { $nin: matched }, 'lines.accountId': bank.ledgerAccountId }).select('number date memo lines sourceType').lean(),
    BillingInvoice.find({ taskflowOrganizationId: orgOid, status: { $in: ['sent', 'overdue'] }, currency: bank.currency }).select('number total amountPaid amountCredited accountId dueDate').populate('accountId', 'name').lean(),
    VendorBill.find({ taskflowOrganizationId: orgOid, status: 'approved', currency: bank.currency }).select('number vendorBillRef total amountPaid amountCredited vendorAccountId dueDate').populate('vendorAccountId', 'name').populate('purchaseOrderId', 'poNumber').lean(),
  ]);
  const nameOf = (v: unknown) => (v && typeof v === 'object' && 'name' in v ? String((v as { name?: string }).name ?? '') : null);

  return lines.map((t) => {
    const line = { amount: t.amount, date: t.date, text: `${t.description} ${t.reference ?? ''}` };
    const abs = round2(Math.abs(t.amount), bank.currency);
    const found: Suggestion[] = [];
    for (const e of entries) {
      const side = t.amount > 0 ? 'debit' : 'credit';
      const onBank = e.lines.filter((l) => String(l.accountId) === String(bank.ledgerAccountId)).reduce((s, l) => s + Number((side === 'debit' ? l.debit : l.credit) ?? 0), 0);
      if (Math.abs(round2(onBank, bank.currency) - abs) > 0.005 || Math.abs(e.date.getTime() - t.date.getTime()) > WINDOW_DAYS * DAY) continue;
      const refs = (e.memo ?? '').match(/[A-Z]{2,}[-/ ]?\d{2,}|\d{4}-\d{2}/g) ?? [];
      const s = score(line, { amount: onBank, refs, date: e.date, exact: true });
      found.push({ kind: 'entry', id: String(e._id), label: `${SOURCE_LABEL[e.sourceType ?? 'manual'] ?? 'Journal entry'}: ${e.memo ?? e.number ?? ''}`.trim(), amount: abs, date: e.date.toISOString().slice(0, 10), ...s, reasons: ['Already in the books', ...s.reasons], level: levelOf(s.confidence), link: `/accounts/journals?entry=${e._id}` });
    }
    if (t.amount > 0) {
      for (const inv of invoices) {
        const open = round2(inv.total - (inv.amountPaid ?? 0) - ((inv as { amountCredited?: number }).amountCredited ?? 0), bank.currency);
        if (open <= 0) continue;
        const exact = Math.abs(open - abs) < 0.005;
        const s = score(line, { amount: open, refs: [inv.number], name: nameOf(inv.accountId), exact });
        // A part payment needs its reference on the line.
        const part = !exact && abs < open && s.reasons.some((r) => r.startsWith('Reference'));
        if (!exact && !part) continue;
        const confidence = part ? Math.min(s.confidence + 15, 80) : s.confidence;
        found.push({ kind: 'invoice', id: String(inv._id), label: `Invoice ${inv.number}${nameOf(inv.accountId) ? `, ${nameOf(inv.accountId)}` : ''}`, amount: open, date: inv.dueDate ? new Date(inv.dueDate).toISOString().slice(0, 10) : null, confidence, level: levelOf(confidence), reasons: part ? [...s.reasons, `Part payment: ${abs} of ${open} open`] : s.reasons, link: `/billing/invoices/${inv._id}` });
      }
    } else {
      for (const b of bills) {
        const open = round2(b.total - (b.amountPaid ?? 0) - (b.amountCredited ?? 0), bank.currency);
        if (open <= 0) continue;
        const exact = Math.abs(open - abs) < 0.005;
        const s = score(line, { amount: open, refs: [b.number, b.vendorBillRef ?? '', (b.purchaseOrderId as { poNumber?: string } | null)?.poNumber ?? ''], name: nameOf(b.vendorAccountId), exact });
        const part = !exact && abs < open && s.reasons.some((r) => r.startsWith('Reference'));
        if (!exact && !part) continue;
        const confidence = part ? Math.min(s.confidence + 15, 80) : s.confidence;
        found.push({ kind: 'bill', id: String(b._id), label: `Bill ${b.number}${b.vendorBillRef ? ` (${b.vendorBillRef})` : ''}${nameOf(b.vendorAccountId) ? `, ${nameOf(b.vendorAccountId)}` : ''}`, amount: open, date: b.dueDate ? new Date(b.dueDate).toISOString().slice(0, 10) : null, confidence, level: levelOf(confidence), reasons: part ? [...s.reasons, `Part payment: ${abs} of ${open} open`] : s.reasons, link: `/accounts/bills?bill=${b._id}` });
      }
    }
    const ranked = found.filter((f) => f.confidence >= MIN_SCORE).sort((a, b) => b.confidence - a.confidence).slice(0, 3);
    // Two equally good answers: neither is "high".
    if (ranked.length > 1 && ranked[0].confidence === ranked[1].confidence) for (const r of ranked) if (r.level === 'high') r.level = 'medium';
    return { id: String(t._id), date: t.date.toISOString().slice(0, 10), description: t.description, reference: t.reference ?? null, amount: t.amount, unreconciledReason: t.unreconciledReason ?? null, suggestions: ranked };
  });
}

type Actor = { userId: string; permissions: string[] };
const P = TASK_FLOW_PERMISSIONS.TASKFLOW;

/** Accept matches, one by one: each either records, posts and reconciles, or changes nothing and says why. */
export async function acceptMatches(ws: string | null | undefined, actor: Actor, items: unknown) {
  const orgId = requireWorkspaceId(ws);
  if (!Array.isArray(items) || !items.length) throw new ApiError(400, 'Choose the matches to accept');
  if (items.length > 200) throw new ApiError(400, 'Accept up to 200 at a time');
  const out = [];
  for (const raw of items as Array<Record<string, unknown>>) {
    const transactionId = String(raw.transactionId ?? '');
    try {
      await acceptOne(orgId, actor, transactionId, raw.kind as MatchKind, String(raw.id ?? ''));
      out.push({ transactionId, ok: true, message: 'Reconciled' });
    } catch (err) {
      out.push({ transactionId, ok: false, message: err instanceof ApiError ? err.message : 'Something went wrong' });
      if (!(err instanceof ApiError)) console.error('[bank match] accept failed', err);
    }
  }
  return { accepted: out.filter((o) => o.ok).length, results: out };
}

async function acceptOne(orgId: string, actor: Actor, transactionId: string, kind: MatchKind, id: string) {
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(transactionId) || !mongoose.isValidObjectId(id)) throw new ApiError(404, 'Not found');
  const txn = await BankTransaction.findOne({ _id: transactionId, taskflowOrganizationId: orgOid }).lean();
  if (!txn) throw new ApiError(404, 'Bank line not found');
  if (txn.matchedEntryId) throw new ApiError(409, 'This bank line is already reconciled');
  const bank = await BankAccount.findById(txn.bankAccountId).lean();
  if (!bank) throw new ApiError(404, 'Bank account not found');
  const abs = round2(Math.abs(txn.amount), bank.currency);
  // One posting per bank line and record: unique in the journal, and found again to reconcile.
  const ref = `bank:${txn._id}:${id}`;
  const via = { bank: bank.ledgerAccountId, date: txn.date, ref };
  const settings = await getAccountsSettings(orgId);
  const mapped = (k: string) => Boolean((settings.accountMap as Record<string, unknown>)[k]);

  if (kind === 'entry') {
    await matchTransaction(orgId, transactionId, id, actor.userId);
  } else if (kind === 'invoice') {
    if (!userHasPermission(actor.permissions, P.BILLING.INVOICE.MANAGE)) throw new ApiError(403, 'Recording an invoice payment needs the right to manage invoices');
    if (txn.amount <= 0) throw new ApiError(400, 'Money out cannot pay an invoice');
    const inv = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('number total amountPaid amountCredited currency status').lean();
    if (!inv || inv.status === 'void' || inv.status === 'draft') throw new ApiError(404, 'Invoice not found or not sent');
    if (inv.currency !== bank.currency) throw new ApiError(400, `Invoice ${inv.number} is in ${inv.currency}, the bank account in ${bank.currency}`);
    const open = round2(inv.total - (inv.amountPaid ?? 0) - ((inv as { amountCredited?: number }).amountCredited ?? 0), bank.currency);
    if (abs > open + 0.005) throw new ApiError(409, `Invoice ${inv.number} has only ${open} open`);
    // Checked before anything changes, so the payment is never recorded without its journal.
    if (!settings.autoPost || !mapped('receivable') || !mapped('revenue')) throw new ApiError(400, 'Automatic posting, or the receivable and revenue accounts, are not set up in Accounts settings');
    await recordPayment(id, orgId, { amount: abs }, via);
    await reconcileWith(orgId, transactionId, 'payment', ref, actor.userId);
  } else if (kind === 'bill') {
    if (!userHasPermission(actor.permissions, P.ACCOUNTS.BILL.PAY)) throw new ApiError(403, 'Paying a bill needs the bill pay permission');
    if (txn.amount >= 0) throw new ApiError(400, 'Money in cannot pay a bill');
    const bill = await VendorBill.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('number total amountPaid amountCredited currency status').lean();
    if (!bill || bill.status !== 'approved') throw new ApiError(404, 'Bill not found or not approved');
    if (bill.currency !== bank.currency) throw new ApiError(400, `Bill ${bill.number} is in ${bill.currency}, the bank account in ${bank.currency}`);
    const billOpen = round2(bill.total - bill.amountPaid - (bill.amountCredited ?? 0), bank.currency);
    if (abs > billOpen + 0.005) throw new ApiError(409, `Bill ${bill.number} has only ${billOpen} open`);
    if (!settings.autoPost || !mapped('payable')) throw new ApiError(400, 'Automatic posting, or the payable account, is not set up in Accounts settings');
    await payBill(orgId, id, { amount: abs }, via);
    await reconcileWith(orgId, transactionId, 'bill_payment', ref, actor.userId);
  } else {
    throw new ApiError(400, 'Unknown kind of match');
  }
  logAudit({ userId: actor.userId, action: 'accounts.bank.match', resourceType: 'bank_transaction', resourceId: transactionId, meta: { kind, id, amount: txn.amount } });
}

async function reconcileWith(orgId: string, transactionId: string, sourceType: string, ref: string, userId: string) {
  const entry = await JournalEntry.findOne({ taskflowOrganizationId: toOrgOid(orgId), sourceType, sourceId: ref, status: 'posted' }).select('_id').lean();
  if (!entry) throw new ApiError(500, 'The payment was recorded but its journal entry is missing. Match it by hand');
  await matchTransaction(orgId, transactionId, String(entry._id), userId);
}
