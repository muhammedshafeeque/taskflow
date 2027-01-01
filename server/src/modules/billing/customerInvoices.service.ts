/**
 * Customer portal invoices (AUT-153): the signed-in customer's organisation sees its sent, overdue and paid invoices
 * (never drafts or void ones), opens and downloads them, pays online through a payment link, and reads a statement of
 * invoices, payments and credit notes with the balance due.
 *
 * An invoice belongs to the organisation when it names that portal company, or when it names none and its CRM
 * account is mapped to that company (the account's customerOrgId, or the company's crmAccountId). Only invoices of
 * the workspace that owns the company are ever read.
 */
import mongoose from 'mongoose';
import { quantityWithUnit, unitNames } from './units';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CreditNote } from '../ledger/ledger.models';
import { BillingInvoice } from './models/billingInvoice.model';
import { createPaymentLink, paymentsStatus } from './payments.service';

export type PortalCustomer = { id: string; orgId: string; email?: string; name?: string };

const SHOWN = ['sent', 'overdue', 'paid'] as const;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const DAY = 24 * 60 * 60 * 1000;

type Scope = { ws: mongoose.Types.ObjectId; filter: Record<string, unknown> };

/** The workspace and the invoice filter for the customer's organisation. */
export async function portalInvoiceScope(cu: PortalCustomer): Promise<Scope> {
  if (!mongoose.isValidObjectId(cu.orgId)) throw new ApiError(403, 'Forbidden');
  const orgOid = new mongoose.Types.ObjectId(cu.orgId);
  const org = await CustomerOrg.findById(orgOid).select('taskflowOrganizationId crmAccountId').lean();
  if (!org?.taskflowOrganizationId) throw new ApiError(404, 'No invoices for this organisation');
  const ws = org.taskflowOrganizationId as mongoose.Types.ObjectId;
  const accountIds = await CrmAccount.find({
    taskflowOrganizationId: ws,
    $or: [{ customerOrgId: orgOid }, ...(org.crmAccountId ? [{ _id: org.crmAccountId }] : [])],
  }).distinct('_id');
  const mine: Record<string, unknown>[] = [{ customerOrgId: orgOid }];
  // An invoice made out to another portal company is never shown here, even for a shared account.
  if (accountIds.length) mine.push({ accountId: { $in: accountIds }, customerOrgId: null });
  return { ws, filter: { taskflowOrganizationId: ws, status: { $in: [...SHOWN] }, $or: mine } };
}

function balanceOf(i: { total?: number; amountPaid?: number; amountCredited?: number }) {
  const total = Number(i.total) || 0;
  return r2(Math.max(0, total - (Number(i.amountPaid) || 0) - (Number(i.amountCredited) || 0)));
}

/** Sent and past due counts as overdue for the customer, even before the nightly job marks it. */
function shownStatus(i: { status: string; dueDate?: Date | null }, now = new Date()) {
  if (i.status === 'sent' && i.dueDate && new Date(i.dueDate).getTime() < now.getTime()) return 'overdue';
  return i.status;
}

function canPayOnline(i: { status: string; total?: number; amountPaid?: number; amountCredited?: number }) {
  return i.status !== 'paid' && balanceOf(i) > 0;
}

export async function listPortalInvoices(cu: PortalCustomer, query: { status?: string } = {}) {
  const { ws, filter } = await portalInvoiceScope(cu);
  const rows = await BillingInvoice.find(filter)
    .select('number status issueDate dueDate currency subtotal taxTotal total amountPaid amountCredited paymentLink projectId contractId')
    .populate('projectId', 'name key')
    .populate('contractId', 'title')
    .sort({ issueDate: -1 })
    .limit(500)
    .lean();
  const online = (await paymentsStatus(ws)).enabled;
  const now = new Date();
  const list = rows.map((i) => {
    const status = shownStatus(i, now);
    const balance = balanceOf(i);
    return {
      _id: String(i._id),
      number: i.number,
      status,
      issueDate: i.issueDate,
      dueDate: i.dueDate ?? null,
      currency: i.currency,
      subtotal: Number(i.subtotal) || 0,
      taxTotal: Number(i.taxTotal) || 0,
      total: Number(i.total) || 0,
      amountPaid: Number(i.amountPaid) || 0,
      amountCredited: Number(i.amountCredited) || 0,
      balance,
      project: i.projectId && typeof i.projectId === 'object' ? (i.projectId as unknown as { name?: string; key?: string }) : null,
      contract: i.contractId && typeof i.contractId === 'object' ? { title: (i.contractId as unknown as { title?: string }).title } : null,
      payUrl: canPayOnline(i) && i.paymentLink?.url && r2(i.paymentLink.amount) === balance ? i.paymentLink.url : null,
      canPayOnline: online && canPayOnline(i),
    };
  });
  const wanted = query.status ? String(query.status) : '';
  const data = wanted && (SHOWN as readonly string[]).includes(wanted) ? list.filter((i) => i.status === wanted) : list;
  // What is owed, by currency, across every invoice shown.
  const owed = new Map<string, { currency: string; balance: number; overdue: number }>();
  for (const i of list) {
    if (!(i.balance > 0)) continue;
    const o = owed.get(i.currency) ?? { currency: i.currency, balance: 0, overdue: 0 };
    o.balance = r2(o.balance + i.balance);
    if (i.status === 'overdue') o.overdue = r2(o.overdue + i.balance);
    owed.set(i.currency, o);
  }
  return { invoices: data, owed: [...owed.values()], onlinePayments: online };
}

export async function getPortalInvoice(id: string, cu: PortalCustomer) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Invoice not found');
  const { ws, filter } = await portalInvoiceScope(cu);
  const inv = await BillingInvoice.findOne({ ...filter, _id: id })
    .populate('accountId', 'name')
    .populate('customerOrgId', 'name')
    .populate('projectId', 'name key')
    .populate('contractId', 'title')
    .lean();
  if (!inv) throw new ApiError(404, 'Invoice not found');
  const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: ws }).select('companyName legalName address city country taxId').lean();
  const balance = balanceOf(inv);
  // Units named as the workspace names them, as on the PDF (AUT-365).
  const units = await unitNames(ws);
  const credits = await CreditNote.find({ taskflowOrganizationId: ws, invoiceId: inv._id }).select('number date amount reason').sort({ date: 1 }).lean();
  return {
    _id: String(inv._id),
    number: inv.number,
    status: shownStatus(inv),
    issueDate: inv.issueDate,
    dueDate: inv.dueDate ?? null,
    currency: inv.currency,
    paymentTerms: inv.paymentTerms,
    poNumber: inv.poNumber,
    servicePeriodStart: inv.servicePeriodStart,
    servicePeriodEnd: inv.servicePeriodEnd,
    accountId: inv.accountId,
    customerOrgId: inv.customerOrgId,
    projectId: inv.projectId,
    contractId: inv.contractId,
    // What the customer is billed for; where each line came from inside the workspace stays inside.
    lines: (inv.lines ?? []).map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unit: (l as { unit?: string }).unit ?? null,
      quantityText: quantityWithUnit(l.quantity ?? 1, (l as { unit?: string }).unit, units),
      unitPrice: l.unitPrice,
      taxRate: l.taxRate,
      taxInclusive: l.taxInclusive,
      tax: l.tax,
      taxComponents: l.taxComponents,
      discountPercent: l.discountPercent,
      amount: l.amount,
      billingType: l.billingType,
      hsnSac: l.hsnSac,
      periodStart: l.periodStart,
      periodEnd: l.periodEnd,
    })),
    subtotal: inv.subtotal,
    taxTotal: inv.taxTotal,
    taxBreakdown: inv.taxBreakdown,
    taxCode: inv.taxCode,
    total: inv.total,
    amountPaid: inv.amountPaid ?? 0,
    amountCredited: inv.amountCredited ?? 0,
    balance,
    notes: inv.notes,
    payments: (inv.payments ?? []).map((p) => ({ date: p.date, amount: p.amount })),
    creditNotes: credits.map((c) => ({ number: c.number, date: c.date, amount: c.amount, reason: c.reason })),
    payUrl: canPayOnline(inv) && inv.paymentLink?.url && r2(inv.paymentLink.amount) === balance ? inv.paymentLink.url : null,
    canPayOnline: (await paymentsStatus(ws)).enabled && canPayOnline(inv),
    seller: company
      ? { name: company.legalName || company.companyName, address: [company.address, company.city, company.country].filter(Boolean).join(', '), taxId: company.taxId }
      : null,
  };
}

/** A payment link for what is left to pay; the customer comes back to the invoice in the portal. */
export async function payPortalInvoice(id: string, cu: PortalCustomer) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Invoice not found');
  const { ws, filter } = await portalInvoiceScope(cu);
  const inv = await BillingInvoice.findOne({ ...filter, _id: id }).select('number status total amountPaid amountCredited currency').lean();
  if (!inv) throw new ApiError(404, 'Invoice not found');
  if (!canPayOnline(inv)) throw new ApiError(400, 'This invoice is already paid');
  const link = await createPaymentLink(String(inv._id), String(ws), cu.email, `/portal/invoices/${inv._id}`);
  logAudit({ action: 'billing.invoice.portal_pay', resourceType: 'invoice', resourceId: String(inv._id), meta: { number: inv.number, customerUserId: cu.id, amount: link.amount, currency: link.currency } });
  return { url: link.url, amount: link.amount, currency: link.currency };
}

export type StatementEntry = {
  date: Date;
  type: 'invoice' | 'payment' | 'credit_note';
  reference: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
  invoiceId?: string;
};

/**
 * Statement of account (AUT-153), one per currency: the balance brought forward at `from`, then invoices (amounts
 * owed), payments and credit notes (amounts settled) in date order with a running balance, and the balance due.
 * Defaults to the last 12 months.
 */
export async function portalStatement(cu: PortalCustomer, query: { from?: string; to?: string } = {}) {
  const { ws, filter } = await portalInvoiceScope(cu);
  const parse = (v?: string) => {
    if (!v) return undefined;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  const to = parse(query.to) ?? new Date();
  const toEnd = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()) + DAY - 1);
  const from = parse(query.from) ?? new Date(toEnd.getTime() + 1 - 365 * DAY);
  if (from.getTime() > toEnd.getTime()) throw new ApiError(400, 'The start date is after the end date');

  const invoices = await BillingInvoice.find(filter)
    .select('number issueDate total amountPaid currency payments updatedAt')
    .lean();
  const credits = invoices.length
    ? await CreditNote.find({ taskflowOrganizationId: ws, invoiceId: { $in: invoices.map((i) => i._id) } }).select('number invoiceId date amount reason').lean()
    : [];

  const all: Array<Omit<StatementEntry, 'balance'> & { currency: string }> = [];
  for (const i of invoices) {
    const currency = i.currency;
    all.push({ date: i.issueDate, type: 'invoice', reference: i.number, description: `Invoice ${i.number}`, debit: r2(i.total), credit: 0, currency, invoiceId: String(i._id) });
    let dated = 0;
    for (const p of i.payments ?? []) {
      dated = r2(dated + p.amount);
      // A reversed or refunded payment is a negative line on its own date (AUT-150): it adds back to what is owed.
      if (p.amount < 0) all.push({ date: p.date, type: 'payment', reference: i.number, description: `Payment reversed or refunded for ${i.number}`, debit: r2(-p.amount), credit: 0, currency, invoiceId: String(i._id) });
      else all.push({ date: p.date, type: 'payment', reference: i.number, description: `Payment for ${i.number}`, debit: 0, credit: r2(p.amount), currency, invoiceId: String(i._id) });
    }
    // Payments recorded before their dates were kept: one line, on the day the invoice last changed.
    const undated = r2((Number(i.amountPaid) || 0) - dated);
    if (undated > 0.004) {
      all.push({ date: i.updatedAt ?? i.issueDate, type: 'payment', reference: i.number, description: `Payment for ${i.number}`, debit: 0, credit: undated, currency, invoiceId: String(i._id) });
    }
  }
  const currencyOf = new Map(invoices.map((i) => [String(i._id), { currency: i.currency, number: i.number }]));
  for (const c of credits) {
    const inv = currencyOf.get(String(c.invoiceId));
    if (!inv) continue;
    all.push({ date: c.date, type: 'credit_note', reference: c.number, description: `Credit note ${c.number} for ${inv.number}${c.reason ? ` (${c.reason})` : ''}`, debit: 0, credit: r2(c.amount), currency: inv.currency, invoiceId: String(c.invoiceId) });
  }
  const order = { invoice: 0, credit_note: 1, payment: 2 };
  all.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime() || order[a.type] - order[b.type]);

  const currencies = [...new Set(all.map((e) => e.currency))].sort();
  const statements = currencies.map((currency) => {
    let opening = 0;
    let running = 0;
    const entries: StatementEntry[] = [];
    for (const e of all) {
      if (e.currency !== currency) continue;
      const t = new Date(e.date).getTime();
      if (t < from.getTime()) {
        opening = r2(opening + e.debit - e.credit);
        running = opening;
        continue;
      }
      if (t > toEnd.getTime()) continue;
      running = r2(running + e.debit - e.credit);
      const { currency: _c, ...rest } = e;
      void _c;
      entries.push({ ...rest, balance: running });
    }
    const invoiced = r2(entries.reduce((s, e) => s + e.debit, 0));
    const settled = r2(entries.reduce((s, e) => s + e.credit, 0));
    return { currency, openingBalance: opening, invoiced, paidAndCredited: settled, balanceDue: r2(opening + invoiced - settled), entries };
  });
  return { from, to: toEnd, statements };
}

/** The invoice's PDF for the customer, only for an invoice of their organisation (AUT-155). */
export async function portalInvoicePdf(id: string, cu: PortalCustomer) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Invoice not found');
  const { ws, filter } = await portalInvoiceScope(cu);
  if (!(await BillingInvoice.exists({ ...filter, _id: id }))) throw new ApiError(404, 'Invoice not found');
  const { buildInvoicePdf } = await import('./pdf/invoicePdf');
  const file = await buildInvoicePdf(ws, id);
  logAudit({ action: 'billing.invoice.portal_pdf', resourceType: 'invoice', resourceId: id, meta: { customerUserId: cu.id } });
  return file;
}
