/**
 * AUT-448: loads one month's invoices, credit notes and bills for one company (legal entity) and works out its
 * GSTR-1 and GSTR-3B with gstReturns.ts. Amounts are converted to rupees at the rate on each document's own day;
 * a document with no rate is left out and listed.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { LegalEntity } from '../core/models/legalEntity.model';
import { Region } from '../core/models/region.model';
import { fxFor } from '../core/fx.service';
import { checkTaxId } from '../../shared/taxIds';
import { CreditNote, VendorBill } from './ledger.models';
import { billLineTax, invoiceLineTax, taxSummary } from './ledger.service';
import { buildGstReturns, type GstBillIn, type GstCreditNoteIn, type GstInvoiceIn } from './gstReturns';

type Ws = string | null | undefined;

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

function monthRange(period: string) {
  const [y, m] = period.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
  return { from, to, fromDay: from.toISOString().slice(0, 10), toDay: to.toISOString().slice(0, 10) };
}

const gstinOf = (e: { taxRegistrations?: Array<{ type: string; number: string }> } | null) =>
  e?.taxRegistrations?.find((t) => t.type === 'GSTIN')?.number?.trim().toUpperCase() || null;

export async function gstReturns(ws: Ws, period: string, opts: { legalEntityId?: string } = {}) {
  if (!PERIOD.test(String(period ?? ''))) throw new ApiError(400, 'period must be a month, like 2026-12');
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const { from, to, fromDay, toDay } = monthRange(period);

  // The company whose return this is: the one asked for, or the default one.
  const entities = await LegalEntity.find({ taskflowOrganizationId: orgOid, archived: { $ne: true } }).select('name isDefault taxRegistrations address').lean();
  let entity = opts.legalEntityId ? entities.find((e) => String(e._id) === String(opts.legalEntityId)) : entities.find((e) => e.isDefault) ?? entities[0];
  if (opts.legalEntityId && !entity) throw new ApiError(404, 'Company not found');
  const sellerGstin = entity ? gstinOf(entity) : null;
  const regions = await Region.find({ countryCode: 'IN' }).select('code name otherNames gstStateCode').lean();
  const stateCodeOf = (state?: string | null) => {
    const s = String(state ?? '').trim().toLowerCase();
    if (!s) return null;
    if (/^\d{1,2}$/.test(s)) return s.padStart(2, '0');
    const hit = regions.find((r) => r.code.toLowerCase() === s || r.code.toLowerCase() === `in-${s}` || r.name.toLowerCase() === s || (r.otherNames ?? []).some((n) => n.toLowerCase() === s));
    return hit?.gstStateCode ? hit.gstStateCode.padStart(2, '0') : null;
  };
  const sellerState = sellerGstin ? sellerGstin.slice(0, 2) : entity?.address?.stateCode ? stateCodeOf(entity.address.stateCode) : stateCodeOf(entity?.address?.state);

  // Documents of this company: its own, and those with no company when it is the default one.
  const entityFilter = entity ? (entity.isDefault || entities.length === 1 ? { $or: [{ legalEntityId: entity._id }, { legalEntityId: { $exists: false } }, { legalEntityId: null }] } : { legalEntityId: entity._id }) : {};
  const range = { $gte: from, $lte: to };
  const [invoices, voided, credits, bills] = await Promise.all([
    BillingInvoice.find({ taskflowOrganizationId: orgOid, status: { $in: ['sent', 'paid', 'overdue'] }, issueDate: range, openingBalance: { $ne: true }, ...entityFilter })
      .select('number issueDate currency total lines accountId')
      .sort({ issueDate: 1, number: 1 })
      .lean(),
    BillingInvoice.find({ taskflowOrganizationId: orgOid, status: 'void', issueDate: range, ...entityFilter }).select('number').lean(),
    CreditNote.find({ taskflowOrganizationId: orgOid, date: range }).select('number date amount taxAmount currency invoiceId').lean(),
    VendorBill.find({ taskflowOrganizationId: orgOid, status: { $in: ['approved', 'paid'] }, billDate: range }).select('number billDate currency lines vendorAccountId').lean(),
  ]);
  // Credit notes of this company's invoices, whenever those were issued.
  const cnInvoiceIds = credits.map((c) => c.invoiceId).filter(Boolean);
  const cnInvoices = cnInvoiceIds.length
    ? await BillingInvoice.find({ taskflowOrganizationId: orgOid, _id: { $in: cnInvoiceIds }, ...entityFilter }).select('number issueDate currency total lines accountId').lean()
    : [];
  const accountIds = [...new Set([...invoices, ...cnInvoices].map((i) => String(i.accountId)).concat(bills.map((b) => String(b.vendorAccountId))))].filter((id) => mongoose.isValidObjectId(id));
  const accounts = await CrmAccount.find({ taskflowOrganizationId: orgOid, _id: { $in: accountIds } }).select('name taxId billingState billingCountry').lean();
  const accountById = new Map(accounts.map((a) => [String(a._id), a]));

  const fx = await fxFor(orgOid, { base: 'INR' });
  const unconverted: Array<{ kind: 'invoice' | 'credit_note' | 'bill'; id: string; number: string; currency: string }> = [];
  const rupees = (kind: 'invoice' | 'credit_note' | 'bill', doc: { _id: unknown; number?: string; currency?: string }, on: Date) => {
    const r = fx.rate(doc.currency, on);
    if (r === null) unconverted.push({ kind, id: String(doc._id), number: String(doc.number ?? ''), currency: String(doc.currency ?? '') });
    return r;
  };
  const buyerOf = (accountId: unknown) => {
    const a = accountById.get(String(accountId));
    const country = a?.billingCountry ? String(a.billingCountry).toUpperCase() : null;
    const gstin = a?.taxId ? String(a.taxId).trim().toUpperCase() : null;
    const gstinOk = !!gstin && (!country || country === 'IN') && checkTaxId('IN', gstin).ok;
    return { name: a?.name, gstin, gstinOk, stateCode: stateCodeOf(a?.billingState), country };
  };
  const toInvoice = (inv: (typeof invoices)[number], rate: number): GstInvoiceIn => ({
    id: String(inv._id),
    number: inv.number,
    date: inv.issueDate,
    value: inv.total ?? 0,
    rate,
    buyer: buyerOf(inv.accountId),
    lines: (inv.lines ?? []).map((l) => {
      const { rate: rt, net, tax } = invoiceLineTax(l);
      return { net, tax, rate: rt, hsn: l.hsnSac, unit: l.unit, quantity: l.quantity, description: l.description, components: l.taxComponents };
    }),
  });

  const invIn: GstInvoiceIn[] = [];
  for (const inv of invoices) {
    const r = rupees('invoice', inv, inv.issueDate);
    if (r !== null) invIn.push(toInvoice(inv, r));
  }
  const cnInvById = new Map<string, GstInvoiceIn>();
  for (const inv of cnInvoices) {
    const r = fx.rate(inv.currency, inv.issueDate);
    if (r !== null) cnInvById.set(String(inv._id), toInvoice(inv, r));
  }
  const cnIn: GstCreditNoteIn[] = [];
  for (const c of credits) {
    const invoice = cnInvById.get(String(c.invoiceId));
    if (!invoice) continue; // another company's invoice
    const r = rupees('credit_note', c, c.date);
    if (r === null) continue;
    cnIn.push({ id: String(c._id), number: c.number, date: c.date, amount: c.amount ?? 0, tax: c.taxAmount ?? 0, rate: r, invoice });
  }
  const billIn: GstBillIn[] = [];
  for (const b of bills) {
    const r = rupees('bill', b, b.billDate);
    if (r === null) continue;
    const v = buyerOf(b.vendorAccountId);
    billIn.push({ id: String(b._id), number: b.number, date: b.billDate, rate: r, vendor: { gstin: v.gstin, gstinOk: v.gstinOk }, lines: (b.lines ?? []).map((l) => billLineTax(l)) });
  }

  const result = buildGstReturns({
    period,
    seller: { gstin: sellerGstin, stateCode: sellerState },
    invoices: invIn,
    cancelledInvoiceNumbers: voided.map((v) => v.number),
    creditNotes: cnIn,
    bills: billIn,
  });

  // The ledger's tax summary for the same month, to show that the totals agree (only when the books are in rupees).
  const summary = await taxSummary(ws, fromDay, `${toDay}T23:59:59Z`);
  const ledgerCheck =
    summary.baseCurrency === 'INR' && entities.length <= 1
      ? { outputTax: summary.outputTax, inputTax: summary.inputTax, gstrOutputTax: result.totals.outputTax, difference: Math.round((result.totals.outputTax - summary.outputTax) * 100) / 100 }
      : null;

  return {
    ...result,
    company: entity ? { id: String(entity._id), name: entity.name } : null,
    companies: entities.map((e) => ({ id: String(e._id), name: e.name, gstin: gstinOf(e) })),
    unconverted,
    ledgerCheck,
  };
}
