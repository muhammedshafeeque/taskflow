/**
 * Invoice and credit note PDFs made on the server (AUT-155), from the workspace's template in billing settings. The
 * same file is downloaded from the app, opened from the customer portal, attached to emails, reminders and automatic
 * invoices, and returned to the API.
 */
import { quantityWithUnit, unitNames, type UnitNames } from '../units';
import { currencyDigits, roundMoney } from '../../../shared/money';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../../../config/env';
import { ApiError } from '../../../utils/ApiError';
import { readStoredObject } from '../../../services/storage';
import { CoreCompanySettings } from '../../core/models/coreCompanySettings.model';
import { formatDateAs, workspaceDateFormat } from '../../core/regional';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { CreditNote } from '../../ledger/ledger.models';
import { BillingInvoice } from '../models/billingInvoice.model';
import { BillingSettings } from '../models/billingSettings.model';
import { canShowText, loadImage, SimplePdf, wrapText, type Rgb } from './simplePdf';

export const TEMPLATE_COLUMNS = ['period', 'quantity', 'unitPrice', 'discount', 'tax'] as const;
export type TemplateColumn = (typeof TEMPLATE_COLUMNS)[number];

export type InvoiceTemplate = {
  title: string;
  creditNoteTitle: string;
  legalName: string;
  address: string;
  taxIds: { label: string; value: string }[];
  logoUrl: string;
  bankDetails: string;
  terms: string;
  footer: string;
  accentColor: string;
  columns: TemplateColumn[];
};

const DEFAULT_COLUMNS: TemplateColumn[] = ['quantity', 'unitPrice', 'tax'];
const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
const str = (v: unknown, max: number) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));

/** The template as saved, filled in from the company profile where it leaves something empty. */
export async function getInvoiceTemplate(orgOid: mongoose.Types.ObjectId): Promise<InvoiceTemplate & { saved: Partial<InvoiceTemplate> }> {
  const [settings, company] = await Promise.all([
    BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('invoiceTemplate').lean(),
    CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).lean(),
  ]);
  const t = ((settings as { invoiceTemplate?: Partial<InvoiceTemplate> } | null)?.invoiceTemplate ?? {}) as Partial<InvoiceTemplate>;
  const companyAddress = [company?.address, company?.city, company?.country].filter(Boolean).join('\n');
  return {
    saved: t,
    title: t.title || 'INVOICE',
    creditNoteTitle: t.creditNoteTitle || 'CREDIT NOTE',
    legalName: t.legalName || company?.legalName || company?.companyName || '',
    address: t.address || companyAddress,
    taxIds: t.taxIds?.length ? t.taxIds : company?.taxId ? [{ label: 'Tax ID', value: company.taxId }] : [],
    logoUrl: t.logoUrl || company?.logoUrl || '',
    bankDetails: t.bankDetails || '',
    terms: t.terms || '',
    footer: t.footer || '',
    accentColor: /^#[0-9a-f]{6}$/i.test(t.accentColor ?? '') ? t.accentColor! : '#4f46e5',
    columns: t.columns?.length ? t.columns.filter((c) => TEMPLATE_COLUMNS.includes(c)) : DEFAULT_COLUMNS,
  };
}

/** Checks and cleans a template sent from settings. Empty fields fall back to the company profile. */
export function cleanTemplate(input: Record<string, unknown>): Partial<InvoiceTemplate> {
  const limits: Record<string, number> = { title: 40, creditNoteTitle: 40, legalName: 200, address: 500, logoUrl: 500, bankDetails: 1000, terms: 2000, footer: 300, accentColor: 7 };
  // Only what was sent changes; a field sent empty goes back to the company profile.
  const out: Partial<InvoiceTemplate> = {};
  for (const [k, max] of Object.entries(limits)) if (k in input) (out as Record<string, unknown>)[k] = str(input[k], max);
  if (out.accentColor && !/^#[0-9a-f]{6}$/i.test(out.accentColor)) throw new ApiError(400, 'The colour must look like #4f46e5');
  if (out.logoUrl && !/^\/api\/uploads\/[A-Za-z0-9._~%-]+$/.test(out.logoUrl.replace(/\?.*$/, ''))) {
    throw new ApiError(400, 'Upload the logo in the app first. Logos from other websites are not used');
  }
  if (out.logoUrl) out.logoUrl = out.logoUrl.replace(/\?.*$/, '');
  if (input.taxIds !== undefined) {
    if (!Array.isArray(input.taxIds) || input.taxIds.length > 6) throw new ApiError(400, 'Give up to 6 tax IDs');
    out.taxIds = input.taxIds
      .map((t) => ({ label: str((t as { label?: unknown })?.label, 40), value: str((t as { value?: unknown })?.value, 60) }))
      .filter((t) => t.value);
  }
  if (input.columns !== undefined) {
    if (!Array.isArray(input.columns)) throw new ApiError(400, 'Columns must be a list');
    const cols = input.columns.map(String);
    const bad = cols.find((c) => !TEMPLATE_COLUMNS.includes(c as TemplateColumn));
    if (bad) throw new ApiError(400, `Unknown column ${bad}. Use ${TEMPLATE_COLUMNS.join(', ')}`);
    out.columns = [...new Set(cols)] as TemplateColumn[];
  }
  return out;
}

export async function readLogo(url: string): Promise<Buffer | null> {
  const m = /^\/api\/uploads\/([A-Za-z0-9._~%-]+)$/.exec(url);
  if (!m) return null;
  try {
    const obj = await readStoredObject(decodeURIComponent(m[1]));
    if (!obj) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of obj.stream) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += b.length;
      if (size > 2 * 1024 * 1024) return null; // A logo over 2 MB is left out rather than slowing every invoice.
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

/**
 * The sign for a currency as documents show it: the rupee sign for INR, $ for USD, CA$ for Canadian dollars (AUT-310).
 * A currency with no well-known sign, or one the PDF fonts can't show, keeps its code.
 */
export function currencySign(currency: string): string {
  const code = String(currency || '').toUpperCase();
  try {
    const sign = new Intl.NumberFormat('en', { style: 'currency', currency: code, currencyDisplay: 'symbol' }).formatToParts(0).find((p) => p.type === 'currency')?.value;
    if (sign && sign !== code && canShowText(sign)) return sign;
  } catch {
    // Not a currency Intl knows: the code is used.
  }
  return code;
}

/** Amounts with the currency sign (or code), in the currency's decimal places (AUT-257, AUT-310): ₹1,200.00, KWD 1,234.500. */
export function pdfMoney(n: number, currency: string): string {
  const v = roundMoney(n, currency);
  const d = currencyDigits(currency);
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${v < 0 ? '-' : ''}${moneyPrefix(currency)}${s}`;
}

/** What goes before an amount: a symbol right next to it (₹, $, CA$), a code with a space (KWD ). */
export function moneyPrefix(currency: string): string {
  const sign = currencySign(currency);
  return /^[A-Za-z]+$/.test(sign) ? `${sign} ` : sign;
}

/** Dates on invoices and credit notes follow the workspace's date format (AUT-214). */
const dateWriter = (format: string) => (d?: Date | string | null) => formatDateAs(d, format);
/** Day month year, for documents that don't follow the workspace format yet. */
export const fmtDate = (d?: Date | string | null) => (d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');

export function hexRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export type DocLine = {
  description: string;
  period?: string;
  quantity?: string;
  unitPrice?: string;
  discount?: string;
  tax?: string;
  amount: string;
  /** A section heading or a section's subtotal row (AUT-380), drawn in bold. */
  style?: 'heading' | 'subtotal';
};
/** One document for the shared PDF layout: invoices, credit notes and quotations (AUT-251) look alike. */
export type DocModel = {
  kind: 'invoice' | 'credit_note' | 'quote';
  /** The big title; by default the template's for the kind. */
  title?: string;
  number: string;
  meta: [string, string][];
  /** Heading over the customer; "Bill to" by default. */
  billToHeading?: string;
  billTo: string[];
  /** A second column beside the customer, e.g. a quotation's subject. */
  subject?: { heading: string; lines: string[] };
  lines: DocLine[];
  /** Overrides the template's columns. */
  columns?: TemplateColumn[];
  totals: [string, string, boolean?][];
  /** Short lines in a shaded box under the totals. */
  summary?: string[];
  notes?: string;
  notesHeading?: string;
  /** Signature lines at the end: the wording above them, then each side's name and caption. */
  signatures?: { wording: string; left: [string, string]; right: [string, string] };
};

const MUTED: Rgb = [110, 110, 110];
const TEXT: Rgb = [33, 33, 33];

export function render(t: InvoiceTemplate, logo: Buffer | null, d: DocModel): Buffer {
  const pdf = new SimplePdf();
  const M = 42;
  const right = pdf.width - M;
  const accent = hexRgb(t.accentColor);
  let y = M;

  // Header: logo or name on the left, document title on the right.
  const img = loadImage(logo);
  let headerBottom = y;
  if (img) {
    const { h } = pdf.image(img, M, y, 150, 50);
    headerBottom = y + h;
  }
  let sy = img ? headerBottom + 14 : y + 14;
  if (t.legalName) {
    pdf.text(M, sy, t.legalName, { size: img ? 11 : 16, font: 'bold' });
    sy += img ? 13 : 18;
  }
  for (const l of t.address.split(/\r?\n/).filter(Boolean)) {
    pdf.text(M, sy, l, { size: 9, color: MUTED });
    sy += 11;
  }
  for (const tax of t.taxIds) {
    pdf.text(M, sy, `${tax.label ? `${tax.label}: ` : ''}${tax.value}`, { size: 9, color: MUTED });
    sy += 11;
  }
  const title = d.title ?? (d.kind === 'credit_note' ? t.creditNoteTitle : t.title);
  pdf.text(right, y + 16, title, { size: 20, font: 'bold', color: accent, align: 'right' });
  let my = y + 34;
  for (const [k, v] of [['Number', d.number] as [string, string], ...d.meta]) {
    if (!v) continue;
    pdf.text(right - 110, my, k, { size: 9, color: MUTED, align: 'right' });
    pdf.text(right, my, v, { size: 9, font: k === 'Number' ? 'bold' : 'regular', align: 'right' });
    my += 12;
  }
  y = Math.max(sy, my) + 16;

  // Bill to, and beside it the subject when there is one.
  const half = (right - M) / 2;
  const colText = (x: number, heading: string, lines: string[], width: number) => {
    let cy = y;
    pdf.text(x, cy, heading, { size: 9, font: 'bold', color: MUTED });
    cy += 13;
    lines.filter(Boolean).forEach((l, i) => {
      for (const w of wrapText(l, width, 10, i === 0 ? 'bold' : 'regular')) {
        pdf.text(x, cy, w, { size: 10, font: i === 0 ? 'bold' : 'regular' });
        cy += 12;
      }
    });
    return cy;
  };
  const leftEnd = colText(M, d.billToHeading ?? 'Bill to', d.billTo, d.subject ? half - 12 : right - M);
  const rightEnd = d.subject ? colText(M + half + 12, d.subject.heading, d.subject.lines, half - 12) : leftEnd;
  y = Math.max(leftEnd, rightEnd) + 14;

  // Lines table: description takes what the chosen columns leave.
  const cols = d.columns ?? t.columns;
  const colW: Record<TemplateColumn, number> = { period: 105, quantity: 50, unitPrice: 80, discount: 55, tax: 45 };
  const amountW = 90;
  const descW = right - M - amountW - cols.reduce((s, c) => s + colW[c], 0);
  const heads: Record<TemplateColumn, string> = { period: 'Period', quantity: 'Qty', unitPrice: 'Rate', discount: 'Discount', tax: 'Tax' };
  const drawHead = () => {
    pdf.rect(M, y - 11, right - M, 17, [245, 245, 248]);
    let x = M + 4;
    pdf.text(x, y, 'Description', { size: 9, font: 'bold' });
    x = M + descW;
    for (const c of cols) {
      pdf.text(x + colW[c] - 4, y, heads[c], { size: 9, font: 'bold', align: 'right' });
      x += colW[c];
    }
    pdf.text(right - 4, y, 'Amount', { size: 9, font: 'bold', align: 'right' });
    y += 18;
  };
  drawHead();
  const bottomLimit = pdf.height - 90;
  for (const line of d.lines) {
    const wrapped = wrapText(line.description || '-', descW - 10, 9.5);
    const h = wrapped.length * 11.5 + 6;
    if (y + h > bottomLimit) {
      pdf.addPage();
      y = M + 10;
      drawHead();
    }
    const font = line.style ? 'bold' : 'regular';
    wrapped.forEach((w, i) => pdf.text(M + 4, y + i * 11.5, w, { size: 9.5, font }));
    let x = M + descW;
    for (const c of cols) {
      pdf.text(x + colW[c] - 4, y, line[c] ?? '', { size: 9.5, align: 'right' });
      x += colW[c];
    }
    pdf.text(right - 4, y, line.amount, { size: 9.5, align: 'right', font });
    y += h;
    pdf.line(M, y - 8, right, y - 8, [230, 230, 235]);
  }

  // Totals.
  if (y + d.totals.length * 15 + 10 > bottomLimit) {
    pdf.addPage();
    y = M + 10;
  }
  y += 6;
  for (const [label, value, strong] of d.totals) {
    pdf.text(right - 110, y, label, { size: strong ? 11 : 9.5, font: strong ? 'bold' : 'regular', color: strong ? TEXT : MUTED, align: 'right' });
    pdf.text(right - 4, y, value, { size: strong ? 11 : 9.5, font: strong ? 'bold' : 'regular', align: 'right' });
    y += strong ? 17 : 14;
  }
  y += 12;

  // A shaded box of short facts, e.g. a quotation's line count, hours and validity.
  if (d.summary?.length) {
    const wrapped = d.summary.flatMap((l) => wrapText(l, right - M - 20, 9));
    const h = wrapped.length * 11 + 14;
    if (y + h > bottomLimit) {
      pdf.addPage();
      y = M + 10;
    }
    pdf.rect(M, y - 10, right - M, h, [244, 245, 250]);
    wrapped.forEach((w, i) => pdf.text(M + 10, y + 2 + i * 11, w, { size: 9 }));
    y += h + 6;
  }

  // Notes, bank details and terms, each wrapped and moved to a new page when it doesn't fit.
  const block = (heading: string, text?: string) => {
    if (!text?.trim()) return;
    const wrapped = wrapText(text, right - M, 9);
    if (y + 14 + wrapped.length * 11 > bottomLimit) {
      pdf.addPage();
      y = M + 10;
    }
    pdf.text(M, y, heading, { size: 9, font: 'bold', color: MUTED });
    y += 13;
    for (const w of wrapped) {
      pdf.text(M, y, w, { size: 9 });
      y += 11;
    }
    y += 10;
  };
  block(d.notesHeading ?? 'Notes', d.notes);
  if (d.kind === 'invoice') block('Payment details', t.bankDetails);
  block('Terms', t.terms);

  // Signature lines.
  if (d.signatures) {
    const s = d.signatures;
    const wording = s.wording ? wrapText(s.wording, right - M, 9) : [];
    if (y + 60 + wording.length * 11 > bottomLimit) {
      pdf.addPage();
      y = M + 10;
    }
    pdf.text(M, y, 'Acceptance', { size: 9, font: 'bold', color: MUTED });
    y += 13;
    for (const w of wording) {
      pdf.text(M, y, w, { size: 9 });
      y += 11;
    }
    y += 34;
    const sigW = (right - M) / 2 - 20;
    pdf.line(M, y, M + sigW, y, [150, 150, 150]);
    pdf.line(right - sigW, y, right, y, [150, 150, 150]);
    pdf.text(M, y + 13, s.left[0], { size: 9, font: 'bold' });
    pdf.text(right - sigW, y + 13, s.right[0], { size: 9, font: 'bold' });
    pdf.text(M, y + 25, s.left[1], { size: 8, color: MUTED });
    pdf.text(right - sigW, y + 25, s.right[1], { size: 8, color: MUTED });
    y += 36;
  }

  // Footer and page numbers on every page, drawn once the page count is known.
  const count = pdf.pageCount;
  pdf.forEachPage((page) => {
    if (t.footer) pdf.text(pdf.width / 2, pdf.height - 30, t.footer, { size: 8, color: MUTED, align: 'center' });
    if (count > 1) pdf.text(right, pdf.height - 30, `Page ${page + 1} of ${count}`, { size: 8, color: MUTED, align: 'right' });
  });
  return pdf.toBuffer({ title: `${title} ${d.number}` });
}

function lineCells(
  l: { description?: string; quantity?: number; unitPrice?: number; discount?: number; taxRate?: number; amount?: number; periodStart?: Date; periodEnd?: Date; billingType?: string; unit?: string },
  currency: string,
  fmtDate: (d?: Date | string | null) => string,
  units?: UnitNames
): DocLine {
  const type = l.billingType ?? 'fixed';
  const unit = type === 'hourly' || type === 'support' ? ' hrs' : type === 'retainer' || type === 'amc' ? ' mo' : '';
  // A line with a unit (AUT-269) reads "10 hours"; lines saved before keep their old wording.
  const withUnit = quantityWithUnit(l.quantity ?? 1, l.unit, units);
  const period = l.periodStart || l.periodEnd ? [fmtDate(l.periodStart), fmtDate(l.periodEnd)].filter(Boolean).join(' - ') : '';
  return {
    description: l.description ?? '',
    period,
    quantity: withUnit ?? `${r2(l.quantity ?? 1)}${unit}`,
    unitPrice: pdfMoney(l.unitPrice ?? 0, currency),
    discount: l.discount ? `${r2(l.discount)}%` : '',
    tax: l.taxRate ? `${r2(l.taxRate)}%` : '',
    amount: pdfMoney(l.amount ?? 0, currency),
  };
}

async function billToLines(orgOid: mongoose.Types.ObjectId, accountId: unknown) {
  const acct = accountId
    ? await CrmAccount.findOne({ _id: accountId, taskflowOrganizationId: orgOid }).lean()
    : null;
  if (!acct) return ['Customer'];
  const a = acct as unknown as Record<string, unknown>;
  const address = [a.billingAddress, a.address, a.city, a.country].map((v) => (typeof v === 'string' ? v : '')).filter(Boolean);
  const taxId = typeof a.taxId === 'string' && a.taxId ? `Tax ID: ${a.taxId}` : '';
  return [String(a.name ?? 'Customer'), ...address.flatMap((v) => v.split(/\r?\n/)), taxId];
}

/** The invoice's PDF, from the workspace template. */
export async function buildInvoicePdf(
  orgOid: mongoose.Types.ObjectId,
  invoiceId: string,
  /** Being sent now: a draft is not marked as one on the copy that goes to the customer. */
  opts: { sending?: boolean } = {}
): Promise<{ filename: string; pdf: Buffer }> {
  if (!mongoose.isValidObjectId(invoiceId)) throw new ApiError(404, 'Invoice not found');
  const inv = await BillingInvoice.findOne({ _id: invoiceId, taskflowOrganizationId: orgOid }).lean();
  if (!inv) throw new ApiError(404, 'Invoice not found');
  const t = await getInvoiceTemplate(orgOid);
  const fmtDate = dateWriter(await workspaceDateFormat(orgOid));
  const currency = inv.currency || 'USD';
  const paid = r2(inv.amountPaid);
  const credited = r2(inv.amountCredited);
  const balance = r2((inv.total ?? 0) - paid - credited);
  const taxParts = (inv.taxBreakdown ?? []).filter((p) => p.amount);
  const totals: DocModel['totals'] = [['Subtotal', pdfMoney(inv.subtotal ?? 0, currency)]];
  if (taxParts.length) for (const p of taxParts) totals.push([`${p.name} ${r2(p.rate)}%`, pdfMoney(p.amount, currency)]);
  else if (inv.taxTotal) totals.push([`Tax${inv.taxCode ? ` (${inv.taxCode})` : ''}`, pdfMoney(inv.taxTotal, currency)]);
  totals.push(['Total', pdfMoney(inv.total ?? 0, currency), true]);
  if (paid) totals.push(['Paid', pdfMoney(-paid, currency)]);
  if (credited) totals.push(['Credited', pdfMoney(-credited, currency)]);
  if (paid || credited || inv.status !== 'paid') totals.push(['Balance due', pdfMoney(Math.max(0, balance), currency), true]);
  const status = inv.status === 'void' ? 'VOID' : inv.status === 'paid' ? 'Paid' : inv.status === 'draft' && !opts.sending ? 'Draft' : '';
  const units = await unitNames(orgOid);
  const pdf = render(t, await readLogo(t.logoUrl), {
    kind: 'invoice',
    number: inv.number,
    meta: [
      ['Issue date', fmtDate(inv.issueDate)],
      ['Due date', fmtDate(inv.dueDate)],
      ['PO number', inv.poNumber ?? ''],
      ['Status', status],
    ],
    billTo: await billToLines(orgOid, inv.accountId),
    lines: (inv.lines ?? []).map((l) => lineCells(l as never, currency, fmtDate, units)),
    totals,
    notes: [inv.paymentTerms ? `Payment terms: ${inv.paymentTerms}` : '', inv.notes ?? ''].filter(Boolean).join('\n'),
  });
  return { filename: `invoice-${inv.number}.pdf`, pdf };
}

/** A credit note's PDF, from the same template. */
export async function buildCreditNotePdf(orgOid: mongoose.Types.ObjectId, creditNoteId: string): Promise<{ filename: string; pdf: Buffer }> {
  if (!mongoose.isValidObjectId(creditNoteId)) throw new ApiError(404, 'Credit note not found');
  const cn = await CreditNote.findOne({ _id: creditNoteId, taskflowOrganizationId: orgOid }).lean();
  if (!cn) throw new ApiError(404, 'Credit note not found');
  const inv = cn.invoiceId ? await BillingInvoice.findOne({ _id: cn.invoiceId, taskflowOrganizationId: orgOid }).select('number accountId').lean() : null;
  const t = await getInvoiceTemplate(orgOid);
  const fmtDate = dateWriter(await workspaceDateFormat(orgOid));
  const currency = cn.currency || 'USD';
  const tax = r2((cn as { taxAmount?: number }).taxAmount);
  const totals: DocModel['totals'] = [];
  if (tax) {
    totals.push(['Before tax', pdfMoney(r2(cn.amount - tax), currency)]);
    totals.push(['Tax', pdfMoney(tax, currency)]);
  }
  totals.push(['Total credited', pdfMoney(cn.amount, currency), true]);
  const pdf = render(t, await readLogo(t.logoUrl), {
    kind: 'credit_note',
    number: cn.number,
    meta: [
      ['Date', fmtDate(cn.date)],
      ['For invoice', inv?.number ?? ''],
    ],
    billTo: await billToLines(orgOid, inv?.accountId),
    lines: [{ description: (cn as { reason?: string }).reason || `Credit against invoice ${inv?.number ?? ''}`, amount: pdfMoney(cn.amount, currency) }],
    totals,
  });
  return { filename: `credit-note-${cn.number}.pdf`, pdf };
}

// ── Signed download links ──────────────────────────────────────────────────

/**
 * A short-lived link that opens one invoice's PDF without signing in, for emails and the portal (as uploads do since
 * AUT-82). It names the workspace and the invoice and expires; nothing else can be opened with it.
 */
const PDF_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function pdfLinkSecret(): Buffer {
  return crypto.createHmac('sha256', env.jwtSecret).update('invoice-pdf-link').digest();
}

export function signPdfLink(kind: 'invoice' | 'credit_note', orgId: string, id: string, now = Date.now()) {
  const exp = Math.ceil((now + PDF_LINK_TTL_MS) / 3_600_000) * 3600;
  const sig = crypto.createHmac('sha256', pdfLinkSecret()).update(`${kind}\n${orgId}\n${id}\n${exp}`).digest('base64url').slice(0, 32);
  return `/api/billing/pdf/${kind === 'invoice' ? 'invoice' : 'credit-note'}/${orgId}/${id}?e=${exp}&s=${sig}`;
}

export function verifyPdfLink(kind: 'invoice' | 'credit_note', orgId: string, id: string, e: unknown, s: unknown, now = Date.now()): boolean {
  const exp = Number(e);
  if (!Number.isInteger(exp) || exp * 1000 < now || typeof s !== 'string' || !s) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', pdfLinkSecret()).update(`${kind}\n${orgId}\n${id}\n${exp}`).digest('base64url').slice(0, 32));
  const given = Buffer.from(s);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Saves the template. Fields left empty fall back to the company profile again. */
export async function saveInvoiceTemplate(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>) {
  const clean = cleanTemplate(input);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(clean)) {
    if (v === undefined) continue;
    if ((typeof v === 'string' && !v) || (Array.isArray(v) && !v.length)) $unset[`invoiceTemplate.${k}`] = 1;
    else $set[`invoiceTemplate.${k}`] = v;
  }
  // A template saved for the first time needs its parent first, or Mongo refuses the dotted paths on null.
  await BillingSettings.updateOne({ taskflowOrganizationId: orgOid, invoiceTemplate: { $in: [null] } }, { $set: { invoiceTemplate: {} } }, { upsert: false });
  if (Object.keys($set).length || Object.keys($unset).length) {
    await BillingSettings.updateOne(
      { taskflowOrganizationId: orgOid },
      { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
      { upsert: true }
    );
  }
  return getInvoiceTemplate(orgOid);
}
