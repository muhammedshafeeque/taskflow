/**
 * The quotation PDF (AUT-251), made on the server from the workspace's quote template and drawn by the same layout as
 * invoices (billing/pdf/invoicePdf.ts), so quotes and invoices share one look. The same file is downloaded in the
 * app, attached to the email, and opened from the customer portal and the secure link.
 *
 * Once a quotation is sent, the template and formats it went out with are kept on it (`sentLook`), so later changes
 * to the template don't alter what the customer received or signed.
 */
import { quantityWithUnit, unitNames, type UnitNames } from '../../billing/units';
import { currencyDigits } from '../../../shared/money';
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { baseCurrencyOf } from '../../core/baseCurrency';
import { CoreCompanySettings } from '../../core/models/coreCompanySettings.model';
import { DATE_FORMATS, NUMBER_FORMATS, formatDateAs, formatNumberAs, workspaceDocumentFormat } from '../../core/regional';
import { BillingSettings } from '../../billing/models/billingSettings.model';
import { getInvoiceTemplate, moneyPrefix, readLogo, render, type DocLine, type DocModel, type TemplateColumn } from '../../billing/pdf/invoicePdf';
import { CrmQuote } from '../models/crmQuote.model';
import { CrmAccount } from '../models/crmAccount.model';

export type QuoteTemplate = {
  title: string;
  accentColor: string;
  showSummary: boolean;
  showHours: boolean;
  showAcceptance: boolean;
  acceptanceText: string;
  signatoryCaption: string;
  customerCaption: string;
  /** `{date}` is replaced with the quote's end date. */
  validityText: string;
  /** Said on a quotation with no end date; empty says nothing. */
  noEndDateText: string;
  terms: string;
  footer: string;
};

/** The wording quotations had before they could be changed (AUT-251). */
export const LEGACY_NO_END_DATE_TEXT = 'Prices are subject to change without notice.';

export const QUOTE_TEMPLATE_DEFAULTS: QuoteTemplate = {
  title: 'QUOTATION',
  accentColor: '#4338ca',
  showSummary: true,
  showHours: true,
  showAcceptance: true,
  acceptanceText: 'By signing below, the customer accepts the scope and pricing in this quotation.',
  signatoryCaption: 'Authorised signatory | Date',
  customerCaption: 'Name, signature | Date',
  validityText: 'This quotation is valid until {date}.',
  noEndDateText: '',
  terms: '',
  footer: '',
};

const TEXT_LIMITS: Record<string, number> = { title: 40, acceptanceText: 500, signatoryCaption: 80, customerCaption: 80, validityText: 300, noEndDateText: 300, terms: 3000, footer: 300 };
const FLAGS = ['showSummary', 'showHours', 'showAcceptance'] as const;
const str = (v: unknown, max: number) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));

type Saved = Partial<QuoteTemplate>;

export async function getQuoteTemplate(orgOid: mongoose.Types.ObjectId): Promise<QuoteTemplate & { saved: Saved }> {
  const s = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('quoteTemplate').lean();
  const saved = ((s as { quoteTemplate?: Saved } | null)?.quoteTemplate ?? {}) as Saved;
  return { ...resolveTemplate(saved), saved };
}

export function resolveTemplate(saved: Saved): QuoteTemplate {
  const out = { ...QUOTE_TEMPLATE_DEFAULTS };
  for (const k of Object.keys(TEXT_LIMITS) as (keyof QuoteTemplate)[]) {
    const v = saved[k];
    // noEndDateText may be saved empty on purpose; the rest fall back to the default when empty.
    if (typeof v === 'string' && (v || k === 'noEndDateText')) (out as Record<string, unknown>)[k] = v;
  }
  for (const k of FLAGS) if (typeof saved[k] === 'boolean') out[k] = saved[k] as boolean;
  if (/^#[0-9a-f]{6}$/i.test(saved.accentColor ?? '')) out.accentColor = saved.accentColor!;
  return out;
}

/** Checks a template sent from settings. Only what was sent changes; a text sent empty goes back to its default. */
export function cleanQuoteTemplate(input: Record<string, unknown>): Saved {
  const out: Saved = {};
  for (const [k, max] of Object.entries(TEXT_LIMITS)) if (k in input) (out as Record<string, unknown>)[k] = str(input[k], max);
  if ('accentColor' in input) {
    const c = str(input.accentColor, 7);
    if (c && !/^#[0-9a-f]{6}$/i.test(c)) throw new ApiError(400, 'The colour must look like #4338ca');
    out.accentColor = c;
  }
  for (const k of FLAGS) if (k in input) out[k] = input[k] !== false;
  if (out.validityText && !out.validityText.includes('{date}')) throw new ApiError(400, 'The validity wording needs {date} where the end date goes');
  return out;
}

export async function saveQuoteTemplate(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>) {
  const clean = cleanQuoteTemplate(input);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(clean)) {
    // An empty text goes back to the default, except "no end date", where empty means say nothing.
    if (typeof v === 'string' && !v && k !== 'noEndDateText') $unset[`quoteTemplate.${k}`] = 1;
    else $set[`quoteTemplate.${k}`] = v;
  }
  await BillingSettings.updateOne({ taskflowOrganizationId: orgOid, quoteTemplate: { $in: [null] } }, { $set: { quoteTemplate: {} } });
  if (Object.keys($set).length || Object.keys($unset).length) {
    await BillingSettings.updateOne(
      { taskflowOrganizationId: orgOid },
      { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
      { upsert: true }
    );
  }
  return { template: await getQuoteTemplate(orgOid), changed: Object.keys(clean) };
}

/** Everything that decides how a quotation looks, kept on it when it is sent. */
export type QuoteLook = {
  template: QuoteTemplate;
  header: { legalName: string; address: string; taxIds: { label: string; value: string }[]; logoUrl: string; website: string };
  dateFormat: string;
  numberFormat: string;
};

type QuoteLike = {
  _id: unknown;
  taskflowOrganizationId: unknown;
  accountId?: unknown;
  customerOrgId?: unknown;
  leadId?: unknown;
  contactId?: unknown;
  dealId?: unknown;
  title?: string;
  status?: string;
  version?: number;
  issueDate?: Date | string;
  validUntil?: Date | string;
  currency?: string;
  optionalSections?: string[];
  lineItems?: Array<{ description?: string; category?: string; section?: string; quantity?: number; unitPrice?: number; billingType?: string; unit?: string; taxRate?: number; discountPercent?: number; amount?: number }>;
  subtotal?: number;
  discountPercent?: number;
  discountAmount?: number;
  taxTotal?: number;
  total?: number;
  taxCode?: string;
  notes?: string;
  sentLook?: Record<string, unknown> | null;
};

const idOf = (v: unknown) => (v && typeof v === 'object' && '_id' in (v as object) ? (v as { _id: unknown })._id : v);

/** The look a quotation is drawn with now: its customer's formats if set, else the workspace's. */
export async function currentQuoteLook(orgOid: mongoose.Types.ObjectId, accountId?: unknown, override?: Saved): Promise<QuoteLook> {
  const [inv, quoteT, company, fmt] = await Promise.all([
    getInvoiceTemplate(orgOid),
    getQuoteTemplate(orgOid),
    CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('website').lean(),
    workspaceDocumentFormat(orgOid),
  ]);
  const acct = accountId && mongoose.isValidObjectId(String(idOf(accountId)))
    ? await CrmAccount.findOne({ _id: idOf(accountId), taskflowOrganizationId: orgOid }).select('documentDateFormat documentNumberFormat').lean()
    : null;
  return {
    template: override ? resolveTemplate({ ...quoteT.saved, ...override }) : resolveTemplate(quoteT.saved),
    header: { legalName: inv.legalName, address: inv.address, taxIds: inv.taxIds, logoUrl: inv.logoUrl, website: String((company as { website?: string } | null)?.website ?? '') },
    dateFormat: (DATE_FORMATS as readonly string[]).includes(acct?.documentDateFormat ?? '') ? acct!.documentDateFormat! : fmt.dateFormat,
    numberFormat: (NUMBER_FORMATS as readonly string[]).includes(acct?.documentNumberFormat ?? '') ? acct!.documentNumberFormat! : fmt.numberFormat,
  };
}

/** The look kept on a sent quotation, if it is a complete one. */
function keptLook(v: unknown): QuoteLook | null {
  const l = v as QuoteLook | null | undefined;
  return l && l.template && l.header && l.dateFormat && l.numberFormat ? { ...l, template: resolveTemplate(l.template) } : null;
}

const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
const name = (v: unknown, ...keys: string[]) => {
  if (!v || typeof v !== 'object') return '';
  for (const k of keys) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === 'string' && x.trim()) return x.trim();
  }
  return '';
};

/** Draws a quotation with a look. */
export async function drawQuote(quote: QuoteLike, look: QuoteLook, currencyFallback: string, units?: UnitNames): Promise<Buffer> {
  const t = look.template;
  const currency = (quote.currency || currencyFallback).toUpperCase();
  // In the currency's decimal places: 3 for KWD, 0 for JPY (AUT-257).
  const money = (n: number) => `${moneyPrefix(currency)}${formatNumberAs(n, look.numberFormat, currencyDigits(currency))}`;
  const date = (d?: Date | string) => formatDateAs(d, look.dateFormat) || '-';
  const lines = quote.lineItems ?? [];
  const hours = lines.filter((l) => l.billingType === 'hourly').reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const customerName = name(quote.customerOrgId, 'name') || name(quote.accountId, 'name') || name(quote.leadId, 'companyName', 'title') || 'Customer';
  const attn = name(quote.contactId, 'name') || name(quote.leadId, 'contactName');
  const email = name(quote.contactId, 'email') || name(quote.leadId, 'contactEmail') || name(quote.customerOrgId, 'contactEmail');
  const deal = name(quote.dealId, 'title');
  const lead = name(quote.leadId, 'title');
  const anyDiscount = lines.some((l) => (l.discountPercent ?? 0) > 0);
  const columns: TemplateColumn[] = ['quantity', 'unitPrice', ...(anyDiscount ? (['discount'] as const) : []), 'tax'];
  const lineRow = (l: (typeof lines)[number]): DocLine => {
    const unit = l.billingType === 'hourly' ? ' h' : '';
    // A line with a unit (AUT-269) reads "40 hours"; lines saved before keep their old wording.
    const withUnit = l.billingType === 'milestone' ? null : quantityWithUnit(l.quantity ?? 0, l.unit, units);
    const sub = [l.category, l.billingType === 'hourly' ? 'Hourly' : l.billingType === 'milestone' ? 'Milestone' : ''].filter(Boolean).join(' | ');
    return {
      description: [l.description || '-', sub ? `(${sub})` : ''].filter(Boolean).join(' '),
      quantity: l.billingType === 'milestone' ? '1' : withUnit ?? `${r2(l.quantity ?? 0)}${unit}`,
      unitPrice: `${money(l.unitPrice ?? 0)}${l.billingType === 'hourly' ? '/h' : ''}`,
      discount: (l.discountPercent ?? 0) > 0 ? `${r2(l.discountPercent)}%` : '',
      tax: (l.taxRate ?? 0) > 0 ? `${r2(l.taxRate)}%` : '',
      amount: money(l.amount ?? 0),
    };
  };
  // Lines under their section headings, each section with its subtotal; optional ones say they're not in the total (AUT-380).
  const optional = quote.optionalSections ?? [];
  const sectioned = lines.some((l) => l.section);
  const docLines: DocLine[] = [];
  if (!sectioned) docLines.push(...lines.map(lineRow));
  else {
    const order = [...new Set(lines.map((l) => (l.section ?? '').trim()))].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : 0));
    for (const name of order) {
      const mine = lines.filter((l) => (l.section ?? '').trim() === name);
      const isOptional = Boolean(name) && optional.includes(name);
      if (name) docLines.push({ description: isOptional ? `${name} (optional, not in the total)` : name, amount: '', style: 'heading' });
      docLines.push(...mine.map(lineRow));
      if (name) docLines.push({ description: `Subtotal, ${name}`, amount: money(mine.reduce((s, l) => s + (l.amount ?? 0), 0)), style: 'subtotal' });
    }
  }
  const totals: DocModel['totals'] = [['Subtotal', money(quote.subtotal ?? 0)]];
  if ((quote.discountAmount ?? 0) > 0) totals.push([`Discount${quote.discountPercent ? ` (${r2(quote.discountPercent)}%)` : ''}`, `- ${money(quote.discountAmount ?? 0)}`]);
  if ((quote.taxTotal ?? 0) > 0) totals.push([`Tax${quote.taxCode ? ` (${quote.taxCode})` : ''}`, money(quote.taxTotal ?? 0)]);
  totals.push(['Total', money(quote.total ?? quote.subtotal ?? 0), true]);
  const validity = quote.validUntil ? t.validityText.replace(/\{date\}/g, date(quote.validUntil)) : t.noEndDateText;
  const summary = t.showSummary
    ? [`${lines.length} line item${lines.length === 1 ? '' : 's'}${t.showHours && hours > 0 ? ` | ${r2(hours)} estimated hours` : ''}`, validity, `All amounts in ${currency}.`].filter(Boolean)
    : validity
      ? [validity]
      : undefined;
  const meta: [string, string][] = [
    ['Issue date', date(quote.issueDate)],
    ['Valid until', quote.validUntil ? date(quote.validUntil) : ''],
    ['Version', `v${quote.version ?? 1}`],
    ['Status', quote.status && quote.status !== 'sent' ? quote.status[0].toUpperCase() + quote.status.slice(1) : ''],
  ];
  if (t.showHours && hours > 0) meta.push(['Est. effort', `${r2(hours)} hrs`]);
  const tmpl = {
    title: t.title,
    creditNoteTitle: t.title,
    legalName: look.header.legalName,
    address: look.header.address,
    taxIds: look.header.taxIds,
    logoUrl: look.header.logoUrl,
    bankDetails: '',
    terms: t.terms,
    footer: t.footer || [look.header.legalName, look.header.website].filter(Boolean).join(' | '),
    accentColor: t.accentColor,
    columns,
  };
  const issuer = look.header.legalName || 'us';
  return render(tmpl, await readLogo(look.header.logoUrl), {
    kind: 'quote',
    title: t.title,
    number: quoteNumber(quote._id),
    meta,
    billToHeading: 'Prepared for',
    billTo: [customerName, attn ? `Attn: ${attn}` : '', email],
    subject: { heading: 'Subject', lines: [quote.title || 'Quotation', deal ? `Deal: ${deal}` : '', lead && lead !== quote.title ? `Opportunity: ${lead}` : ''] },
    lines: docLines,
    columns,
    totals,
    summary,
    notes: quote.notes,
    notesHeading: 'Notes & terms',
    signatures: t.showAcceptance
      ? { wording: t.acceptanceText, left: [`For ${issuer}`, t.signatoryCaption], right: [`For ${customerName}`, t.customerCaption] }
      : undefined,
  });
}

export const quoteNumber = (id: unknown) => `Q-${String(id).slice(-8).toUpperCase()}`;
export const quotePdfFilename = (q: { _id: unknown; title?: string }) => {
  const slug = (q.title || 'quote').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return `quote-${slug || String(q._id)}.pdf`;
};

async function loadQuote(orgOid: mongoose.Types.ObjectId, id: string, filter: Record<string, unknown> = {}) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Quote not found');
  const q = await CrmQuote.findOne({ _id: id, taskflowOrganizationId: orgOid, ...filter })
    .populate('dealId', 'title')
    .populate('leadId', 'title companyName contactName contactEmail')
    .populate('customerOrgId', 'name contactEmail')
    .populate('accountId', 'name')
    .populate('contactId', 'name email')
    .lean();
  if (!q) throw new ApiError(404, 'Quote not found');
  return q;
}

/**
 * The quotation's PDF. A sent quotation keeps the look it went out with; a draft (or one sent before AUT-251) uses
 * the template as it is now.
 */
export async function buildQuotePdf(orgOid: mongoose.Types.ObjectId, id: string, filter: Record<string, unknown> = {}): Promise<{ filename: string; pdf: Buffer }> {
  const q = await loadQuote(orgOid, id, filter);
  const look = (q.status !== 'draft' && keptLook(q.sentLook)) || (await currentQuoteLook(orgOid, q.accountId));
  const pdf = await drawQuote(q as unknown as QuoteLike, look, await baseCurrencyOf(orgOid), await unitNames(orgOid));
  return { filename: quotePdfFilename(q), pdf };
}

/** Called when a quotation is sent: keeps the look it goes out with and returns the PDF made with it. */
export async function freezeQuoteLook(orgOid: mongoose.Types.ObjectId, id: string): Promise<{ filename: string; pdf: Buffer }> {
  const q = await loadQuote(orgOid, id);
  const look = await currentQuoteLook(orgOid, q.accountId);
  await CrmQuote.updateOne({ _id: q._id }, { $set: { sentLook: look } });
  return { filename: quotePdfFilename(q), pdf: await drawQuote(q as unknown as QuoteLike, look, await baseCurrencyOf(orgOid), await unitNames(orgOid)) };
}

/** A preview of a template not saved yet, drawn on the workspace's latest quotation or on a sample. */
export async function previewQuotePdf(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>): Promise<{ filename: string; pdf: Buffer }> {
  const draft = cleanQuoteTemplate(input);
  const latest = await CrmQuote.findOne({ taskflowOrganizationId: orgOid }).sort({ updatedAt: -1 }).select('_id').lean();
  const q: QuoteLike = latest
    ? ((await loadQuote(orgOid, String(latest._id))) as unknown as QuoteLike)
    : {
        _id: new mongoose.Types.ObjectId(),
        taskflowOrganizationId: orgOid,
        title: 'Website redesign',
        status: 'draft',
        version: 1,
        issueDate: new Date(),
        validUntil: new Date(Date.now() + 30 * 86_400_000),
        lineItems: [
          { description: 'Design', quantity: 40, unitPrice: 50, billingType: 'hourly', taxRate: 0, discountPercent: 0, amount: 2000 },
          { description: 'Build and launch', quantity: 1, unitPrice: 1234567, billingType: 'milestone', taxRate: 0, discountPercent: 0, amount: 1234567 },
        ],
        subtotal: 1236567,
        total: 1236567,
        customerOrgId: { name: 'Sample customer' },
      };
  const look = await currentQuoteLook(orgOid, q.accountId, draft);
  return { filename: 'quote-preview.pdf', pdf: await drawQuote({ ...q, status: 'draft' }, look, await baseCurrencyOf(orgOid), await unitNames(orgOid)) };
}
