/**
 * The invoice list (AUT-156): paged, filtered by status, account, project, currency, issue and due dates, and searched
 * by number or PO; exported as CSV or Excel with the same filters; and a receivables ageing report by customer and
 * currency. Everything stays inside the caller's workspace.
 */
import { baseTotaller } from '../core/fx.service';
import { roundMoney } from '../../shared/money';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { BillingInvoice } from './models/billingInvoice.model';

type Ws = string | null | undefined;
const DAY = 24 * 60 * 60 * 1000;
const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
const STATUSES = ['draft', 'sent', 'overdue', 'paid', 'void'];

export type InvoiceListQuery = Record<string, unknown>;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function dateParam(v: unknown, label: string, endOfDay = false): Date | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v);
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : s);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a valid date`);
  return endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(d.getTime() + DAY - 1) : d;
}

function idParam(v: unknown, label: string) {
  if (v === undefined || v === null || v === '') return undefined;
  if (!mongoose.isValidObjectId(String(v))) throw new ApiError(400, `Unknown ${label}`);
  return new mongoose.Types.ObjectId(String(v));
}

/** The Mongo filter for the list and the export. */
export function invoiceFilter(orgOid: mongoose.Types.ObjectId, q: InvoiceListQuery, now = new Date()) {
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (q.status) {
    const wanted = String(q.status).split(',').map((s) => s.trim()).filter(Boolean);
    const bad = wanted.find((s) => !STATUSES.includes(s));
    if (bad) throw new ApiError(400, `Unknown status ${bad}`);
    filter.status = wanted.length === 1 ? wanted[0] : { $in: wanted };
  }
  const accountId = idParam(q.accountId, 'account');
  if (accountId) filter.accountId = accountId;
  const projectId = idParam(q.projectId, 'project');
  if (projectId) filter.projectId = projectId;
  if (q.currency) {
    const c = String(q.currency).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new ApiError(400, 'Currency must be a three-letter code');
    filter.currency = c;
  }
  const issueFrom = dateParam(q.issueFrom, 'Issued from');
  const issueTo = dateParam(q.issueTo, 'Issued to', true);
  if (issueFrom || issueTo) filter.issueDate = { ...(issueFrom ? { $gte: issueFrom } : {}), ...(issueTo ? { $lte: issueTo } : {}) };
  const dueFrom = dateParam(q.dueFrom, 'Due from');
  const dueTo = dateParam(q.dueTo, 'Due to', true);
  if (dueFrom || dueTo) filter.dueDate = { ...(dueFrom ? { $gte: dueFrom } : {}), ...(dueTo ? { $lte: dueTo } : {}) };
  // Overdue as the customer sees it: past due with something left to pay, even before the nightly job marks it.
  if (q.overdue === 'true' || q.overdue === true) {
    filter.status = { $in: ['sent', 'overdue'] };
    filter.dueDate = { ...((filter.dueDate as object) ?? {}), $lt: now };
  }
  const text = String(q.q ?? '').trim().slice(0, 100);
  if (text) {
    const re = new RegExp(escapeRegex(text), 'i');
    filter.$or = [{ number: re }, { poNumber: re }];
  }
  return filter;
}

const SORTS: Record<string, Record<string, 1 | -1>> = {
  issueDate: { issueDate: -1, _id: -1 },
  '-issueDate': { issueDate: 1, _id: 1 },
  dueDate: { dueDate: 1, _id: 1 },
  '-dueDate': { dueDate: -1, _id: -1 },
  total: { total: -1, _id: -1 },
  number: { number: 1, _id: 1 },
};

export async function listInvoicesPaged(workspaceId: Ws, q: InvoiceListQuery, populate: unknown) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter = invoiceFilter(orgOid, q);
  const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
  const page = Math.max(1, Math.floor(Number(q.page) || 1));
  const sort = SORTS[String(q.sort ?? 'issueDate')] ?? SORTS.issueDate;
  const [rows, total] = await Promise.all([
    BillingInvoice.find(filter)
      .populate(populate as never)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    BillingInvoice.countDocuments(filter),
  ]);
  return { rows, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

export const EXPORT_LIMIT = 10_000;

const EXPORT_COLUMNS = ['Number', 'Status', 'Customer', 'Project', 'PO number', 'Issue date', 'Due date', 'Currency', 'Subtotal', 'Tax', 'Total', 'Paid', 'Credited', 'Balance'] as const;

function ymd(d?: Date | null) {
  return d ? new Date(d).toISOString().slice(0, 10) : '';
}

/** One row per invoice, the same filters as the list, at most EXPORT_LIMIT rows. */
export async function exportRows(workspaceId: Ws, q: InvoiceListQuery) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter = invoiceFilter(orgOid, q);
  const total = await BillingInvoice.countDocuments(filter);
  if (total > EXPORT_LIMIT) throw new ApiError(400, `That is ${total} invoices. Narrow the dates or filters to ${EXPORT_LIMIT} or fewer`);
  const rows = await BillingInvoice.find(filter)
    .select('number status accountId projectId poNumber issueDate dueDate currency subtotal taxTotal total amountPaid amountCredited')
    .populate('accountId', 'name')
    .populate('projectId', 'name')
    .sort(SORTS.issueDate)
    .lean();
  return rows.map((i) => {
    // In the invoice currency's decimal places: 3 for KWD, 0 for JPY (AUT-257).
    const r2 = (n: unknown) => roundMoney(n, i.currency);
    const balance = i.status === 'void' ? 0 : r2((i.total ?? 0) - (i.amountPaid ?? 0) - (i.amountCredited ?? 0));
    return [
      i.number,
      i.status,
      (i.accountId as { name?: string } | null)?.name ?? '',
      (i.projectId as { name?: string } | null)?.name ?? '',
      i.poNumber ?? '',
      ymd(i.issueDate),
      ymd(i.dueDate),
      i.currency,
      r2(i.subtotal),
      r2(i.taxTotal),
      r2(i.total),
      r2(i.amountPaid),
      r2(i.amountCredited),
      balance,
    ] as (string | number)[];
  });
}

/** CSV with a header row. Cells that a spreadsheet would run as a formula are quoted with a leading apostrophe. */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    let s = String(v ?? '');
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [EXPORT_COLUMNS as readonly string[], ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export async function toXlsx(rows: (string | number)[][]): Promise<Buffer> {
  const ExcelJS = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Invoices');
  ws.addRow([...EXPORT_COLUMNS]);
  ws.getRow(1).font = { bold: true };
  for (const r of rows) ws.addRow(r.map((v) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v)));
  ws.columns.forEach((c) => (c.width = 16));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const AGEING_BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
type Bucket = (typeof AGEING_BUCKETS)[number];

function bucketOf(dueDate: Date | null | undefined, asOf: Date): Bucket {
  if (!dueDate) return 'current';
  const days = Math.floor((asOf.getTime() - new Date(dueDate).getTime()) / DAY);
  if (days <= 0) return 'current';
  if (days <= 30) return 'd1_30';
  if (days <= 60) return 'd31_60';
  if (days <= 90) return 'd61_90';
  return 'd90_plus';
}

/**
 * Receivables ageing: what each customer still owes on sent and overdue invoices, by how far past due, per currency.
 * Amounts in different currencies are never added together.
 */
export async function receivablesAgeing(workspaceId: Ws, q: { asOf?: unknown; currency?: unknown; accountId?: unknown } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const asOf = dateParam(q.asOf, 'As of', true) ?? new Date();
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, status: { $in: ['sent', 'overdue'] }, issueDate: { $lte: asOf } };
  if (q.currency) filter.currency = String(q.currency).trim().toUpperCase();
  const accountId = idParam(q.accountId, 'account');
  if (accountId) filter.accountId = accountId;
  const invoices = await BillingInvoice.find(filter).select('accountId currency dueDate total amountPaid amountCredited').lean();

  type Row = { accountId: string; currency: string } & Record<Bucket, number> & { total: number; invoices: number };
  const rows = new Map<string, Row>();
  const totals = new Map<string, Record<Bucket, number> & { total: number }>();
  const zero = () => Object.fromEntries(AGEING_BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;
  for (const i of invoices) {
    const owed = r2((i.total ?? 0) - (i.amountPaid ?? 0) - (i.amountCredited ?? 0));
    if (owed <= 0) continue;
    const key = `${i.accountId}|${i.currency}`;
    const row = rows.get(key) ?? { accountId: String(i.accountId), currency: i.currency, ...zero(), total: 0, invoices: 0 };
    const b = bucketOf(i.dueDate, asOf);
    row[b] = r2(row[b] + owed);
    row.total = r2(row.total + owed);
    row.invoices++;
    rows.set(key, row);
    const t = totals.get(i.currency) ?? { ...zero(), total: 0 };
    t[b] = r2(t[b] + owed);
    t.total = r2(t.total + owed);
    totals.set(i.currency, t);
  }
  const names = new Map(
    (await CrmAccount.find({ _id: { $in: [...new Set([...rows.values()].map((r) => r.accountId))] } }).select('name').lean()).map((a) => [String(a._id), a.name])
  );
  return {
    asOf,
    buckets: AGEING_BUCKETS,
    rows: [...rows.values()].map((r) => ({ ...r, accountName: names.get(r.accountId) ?? 'Unknown customer' })).sort((a, b) => a.currency.localeCompare(b.currency) || b.total - a.total),
    totals: [...totals.entries()].map(([currency, t]) => ({ currency, ...t })).sort((a, b) => a.currency.localeCompare(b.currency)),
    // One owed total in the base currency, with the rate dates used (AUT-327).
    baseTotal: (await baseTotaller(orgOid, asOf)).total(
      [...totals.entries()].map(([currency, t]) => ({ currency, ...t })),
      [...AGEING_BUCKETS, 'total'] as Array<Bucket | 'total'>
    ),
  };
}
