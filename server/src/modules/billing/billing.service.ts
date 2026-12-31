import { assertOpeningItemEdit } from '../ledger/openingItems';
import { formatDateAs, workspaceDateFormat } from '../core/regional';
import { formatMoney, roundMoney } from '../../shared/money';
import { sendCustomerEmail } from '../../services/email.service';
import { assertApprovedOrSubmit, isApprovalChainEnabled } from '../approvals/approvals.service';
import { autoPost, postInvoice, voidSourceEntries, type PaidVia } from '../ledger/ledger.service';
import { paymentsOnInvoice, recordInvoicePayment, releaseInvoicePayments, type PaymentInput, type PaymentOrigin } from './billingPayments.service';
import { CreditNote, JournalEntry } from '../ledger/ledger.models';
import mongoose from 'mongoose';
import { logAudit } from '../auditLogs/logAudit';
import { guardSoon } from '../guard/guard.realtime';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { Project } from '../projects/project.model';
import { Issue } from '../issues/issue.model';
import { WorkLog } from '../workLogs/workLog.model';
import { BillingSubscription } from './models/billingSubscription.model';
import { BillingInvoice, type IBillingInvoiceLine, type IBillingInvoiceTaxPart, type BillingInvoiceLineType } from './models/billingInvoice.model';
import { BillingTaxRule } from './models/billingTaxRule.model';
import { resolveProjectHourlyRate } from '../crm/commercialHandoff.service';
import { BillingSettings } from './models/billingSettings.model';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { addCycles, prorate, servicePeriod, startOfUtcDay, usagePeriod } from './subscriptionPeriods';
import { brandOf } from '../core/brand';
import { cleanUnit } from './units';

function asDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

const UNITARY_TYPES: BillingInvoiceLineType[] = ['milestone', 'retainer', 'amc'];

function normalizeBillingType(value: unknown): BillingInvoiceLineType {
  const s = String(value ?? 'fixed');
  const allowed: BillingInvoiceLineType[] = [
    'hourly',
    'fixed',
    'milestone',
    'retainer',
    'amc',
    'support',
    'expense',
  ];
  return allowed.includes(s as BillingInvoiceLineType) ? (s as BillingInvoiceLineType) : 'fixed';
}

function calcLineAmount(line: {
  quantity?: number;
  unitPrice?: number;
  taxRate?: number;
  discountPercent?: number;
  billingType?: BillingInvoiceLineType;
}, currency?: string | null): { amount: number; tax: number; quantity: number } {
  const billingType = line.billingType ?? 'fixed';
  let qty = Number(line.quantity ?? 1);
  if (UNITARY_TYPES.includes(billingType) && !(qty > 0)) qty = 1;
  const unit = Number(line.unitPrice ?? 0);
  // In the currency's decimal places: 3 for KWD, 0 for JPY (AUT-257).
  const gross = roundMoney(qty * unit, currency);
  const discount = Math.min(100, Math.max(0, Number(line.discountPercent ?? 0)));
  const amount = roundMoney(gross * (1 - discount / 100), currency);
  const tax = roundMoney(amount * (Number(line.taxRate ?? 0) / 100), currency);
  return { amount, tax, quantity: qty };
}

function normalizeLines(lines: unknown, currency?: string | null): IBillingInvoiceLine[] {
  if (!Array.isArray(lines)) return [];
  return lines.map((raw) => {
    const l = raw as Record<string, unknown>;
    const billingType = normalizeBillingType(l.billingType);
    const { amount, quantity } = calcLineAmount({
      quantity: Number(l.quantity ?? 1),
      unitPrice: Number(l.unitPrice ?? 0),
      taxRate: Number(l.taxRate ?? 0),
      discountPercent: Number(l.discountPercent ?? 0),
      billingType,
    }, currency);
    return {
      description: String(l.description ?? 'Line').trim() || 'Line',
      quantity,
      unit: cleanUnit(l.unit),
      unitPrice: Number(l.unitPrice ?? 0),
      taxRate: Number(l.taxRate ?? 0),
      amount,
      billingType,
      category: l.category ? String(l.category) : undefined,
      discountPercent: Number(l.discountPercent ?? 0),
      periodStart: asDate(l.periodStart),
      periodEnd: asDate(l.periodEnd),
      hsnSac: l.hsnSac ? String(l.hsnSac) : undefined,
      sourceType: (l.sourceType as IBillingInvoiceLine['sourceType']) ?? 'manual',
      sourceId: l.sourceId ? String(l.sourceId) : undefined,
      taxRuleId: l.taxRuleId && mongoose.isValidObjectId(l.taxRuleId) ? new mongoose.Types.ObjectId(String(l.taxRuleId)) : undefined,
    };
  });
}

// ── Tax rules on lines (AUT-149) ──────────────────────────────────────────

type TaxRuleLean = { _id: unknown; code: string; name: string; rate: number; inclusive?: boolean; components?: { name: string; rate: number }[]; enabled?: boolean };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Split a line's tax over the rule's parts by their rates; the last part takes the rounding so the parts add up. */
function splitTax(rule: TaxRuleLean, tax: number, currency?: string | null): { name: string; rate: number; amount: number }[] {
  const r2 = (n: number) => roundMoney(n, currency);
  const parts = rule.components?.length ? rule.components : [{ name: rule.code, rate: rule.rate }];
  const totalRate = parts.reduce((s, p) => s + p.rate, 0) || 1;
  let left = tax;
  return parts.map((p, i) => {
    const amount = i === parts.length - 1 ? r2(left) : r2((tax * p.rate) / totalRate);
    left = r2(left - amount);
    return { name: p.name, rate: p.rate, amount };
  });
}

/**
 * Apply tax rules to lines. A line uses its own `taxRuleId`, or else the invoice's tax code when that rule has the
 * line's rate. With an inclusive rule the price already holds the tax, so `amount` becomes the net worked out from it.
 * Lines with no rule keep the old behaviour: `taxRate` added on top.
 */
export async function applyTaxRules(orgOid: mongoose.Types.ObjectId, lines: IBillingInvoiceLine[], taxCode?: unknown, currency?: string | null) {
  const money = (n: number) => roundMoney(n, currency);
  const ids = lines.map((l) => l.taxRuleId).filter(Boolean);
  const code = taxCode ? String(taxCode).trim().toUpperCase() : '';
  if (!ids.length && !code) return { lines, taxBreakdown: undefined as IBillingInvoiceTaxPart[] | undefined };
  const rules = (await BillingTaxRule.find({
    taskflowOrganizationId: orgOid,
    $or: [...(ids.length ? [{ _id: { $in: ids } }] : []), ...(code ? [{ code }] : [])],
  }).lean()) as unknown as TaxRuleLean[];
  const byId = new Map(rules.map((r) => [String(r._id), r]));
  const byCode = code ? rules.find((r) => r.code === code) : undefined;

  const breakdown = new Map<string, IBillingInvoiceTaxPart>();
  const out = lines.map((line) => {
    let rule = line.taxRuleId ? byId.get(String(line.taxRuleId)) : undefined;
    if (line.taxRuleId && !rule) throw new ApiError(400, `Unknown tax rule on line "${line.description}"`);
    if (!rule && byCode && r2(byCode.rate) === r2(line.taxRate ?? 0) && byCode.rate > 0) rule = byCode;
    if (!rule) {
      const { taxRuleId: _drop, taxInclusive: _i, tax: _t, taxComponents: _c, ...plain } = line;
      void _drop; void _i; void _t; void _c;
      return plain as IBillingInvoiceLine;
    }
    const { amount: priced } = calcLineAmount({ ...line, taxRate: 0 }, currency);
    const rate = Number(rule.rate) || 0;
    const net = rule.inclusive && rate > 0 ? money(priced / (1 + rate / 100)) : priced;
    const tax = rule.inclusive && rate > 0 ? money(priced - net) : money((priced * rate) / 100);
    const taxComponents = tax > 0 ? splitTax(rule, tax, currency) : [];
    for (const part of taxComponents) {
      const key = `${part.name}|${part.rate}`;
      const b = breakdown.get(key) ?? { name: part.name, rate: part.rate, amount: 0 };
      b.amount = money(b.amount + part.amount);
      breakdown.set(key, b);
    }
    return {
      ...line,
      taxRuleId: new mongoose.Types.ObjectId(String(rule._id)),
      taxRate: rate,
      taxInclusive: Boolean(rule.inclusive),
      amount: net,
      tax,
      taxComponents: taxComponents.length ? taxComponents : undefined,
      hsnSac: line.hsnSac ?? undefined,
    };
  });
  return { lines: out, taxBreakdown: breakdown.size ? [...breakdown.values()] : undefined };
}

/**
 * The tax rule for an invoice made without a person choosing one: the subscription's, else the account's, else the
 * workspace default, else the only enabled rule. With several rules and none chosen the tax is unclear, so the
 * invoice is marked for review and can't be sent until someone sets it (AUT-149).
 */
export async function chooseTaxRule(
  orgOid: mongoose.Types.ObjectId,
  from: { taxRuleId?: unknown; accountId?: unknown }
): Promise<{ rule: TaxRuleLean | null; needsReview: boolean }> {
  // A rule whose dates don't cover today isn't picked for a new invoice (AUT-267).
  const today = new Date();
  const enabled = ((await BillingTaxRule.find({ taskflowOrganizationId: orgOid, enabled: true }).lean()) as unknown as TaxRuleLean[]).filter((r) =>
    taxRuleAppliesOn(r as { validFrom?: Date | null; validTo?: Date | null }, today)
  );
  const find = (id: unknown) => (id ? enabled.find((r) => String(r._id) === String(id)) ?? null : null);
  const own = find(from.taxRuleId);
  if (own) return { rule: own, needsReview: false };
  if (from.accountId) {
    const account = await CrmAccount.findOne({ _id: from.accountId, taskflowOrganizationId: orgOid }).select('billingTaxRuleId').lean();
    const forAccount = find(account?.billingTaxRuleId);
    if (forAccount) return { rule: forAccount, needsReview: false };
  }
  const settings = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('defaultTaxRuleId').lean();
  const fallback = find(settings?.defaultTaxRuleId);
  if (fallback) return { rule: fallback, needsReview: false };
  if (enabled.length === 1) return { rule: enabled[0], needsReview: false };
  return { rule: null, needsReview: enabled.length > 1 };
}

function assertTaxReviewed(inv: { taxNeedsReview?: boolean }) {
  if (inv.taxNeedsReview) {
    throw new ApiError(400, 'Choose the tax for this invoice before sending it: no tax rule was set for the subscription, the account or the workspace');
  }
}

const invoicePopulate = [
  { path: 'accountId', select: 'name type customerOrgId' },
  { path: 'projectId', select: 'name key' },
  { path: 'contractId', select: 'title kind' },
  { path: 'customerOrgId', select: 'name contactEmail' },
];

async function populateInvoice(id: mongoose.Types.ObjectId | string) {
  return BillingInvoice.findById(id).populate(invoicePopulate).lean();
}

export function totalsFromLines(lines: IBillingInvoiceLine[], currency?: string | null) {
  const subtotal = roundMoney(lines.reduce((s, l) => s + l.amount, 0), currency);
  // A line taxed by a rule carries its own tax (inclusive rules included, AUT-149); others add the rate on top.
  const taxTotal = roundMoney(lines.reduce((s, l) => s + (l.tax != null ? l.tax : l.amount * ((l.taxRate ?? 0) / 100)), 0), currency);
  return { subtotal, taxTotal, total: roundMoney(subtotal + taxTotal, currency) };
}

function monthlyAmount(amount: number, cycle: string): number {
  if (cycle === 'annual') return amount / 12;
  if (cycle === 'quarterly') return amount / 3;
  return amount;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type InvoiceNumbering = { prefix: string; padding: number; year: 'calendar' | 'financial' | 'none' };

export async function getInvoiceNumbering(orgOid: mongoose.Types.ObjectId): Promise<InvoiceNumbering> {
  const doc = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  const year = doc?.invoiceNumberYear;
  return {
    prefix: doc?.invoiceNumberPrefix ?? 'INV-',
    padding: doc?.invoiceNumberPadding ?? 4,
    year: year === 'financial' || year === 'none' ? year : 'calendar',
  };
}

/** Year and month (1-12) of `at` in the workspace's time zone, falling back to UTC when none or an unknown one is set. */
function yearMonthIn(at: Date, timeZone?: string | null): { year: number; month: number } {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric' }).formatToParts(at);
      const year = Number(parts.find((p) => p.type === 'year')?.value);
      const month = Number(parts.find((p) => p.type === 'month')?.value);
      if (year && month) return { year, month };
    } catch {
      /* unknown time zone: use UTC */
    }
  }
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1 };
}

/** The part of the number between the prefix and the sequence, e.g. `2026-` or `2026-27-`; empty when numbering never restarts. */
export async function invoiceNumberPeriod(orgOid: mongoose.Types.ObjectId, numbering: InvoiceNumbering, at = new Date()): Promise<string> {
  if (numbering.year === 'none') return '';
  const [{ CoreCompanySettings }, { AccountsSettings }] = await Promise.all([
    import('../core/models/coreCompanySettings.model'),
    import('../ledger/ledger.models'),
  ]);
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('timezone').lean();
  const { year, month } = yearMonthIn(at, company?.timezone);
  if (numbering.year === 'calendar') return `${year}-`;
  const accounts = await AccountsSettings.findOne({ taskflowOrganizationId: orgOid }).select('fiscalYearStartMonth').lean();
  const startMonth = Number(accounts?.fiscalYearStartMonth ?? 4) || 4;
  if (startMonth === 1) return `${year}-`;
  const start = month >= startMonth ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}-`;
}

/**
 * The next invoice number, from an atomic per-workspace counter (AUT-148). The first time a prefix is used the
 * counter starts after the highest number already issued under it (compared as numbers, so 10000 follows 9999).
 */
export async function nextInvoiceNumber(orgOid: mongoose.Types.ObjectId, at = new Date()): Promise<string> {
  const numbering = await getInvoiceNumbering(orgOid);
  const fullPrefix = `${numbering.prefix}${await invoiceNumberPeriod(orgOid, numbering, at)}`;
  const scope = `invoice:${fullPrefix}`;
  const { BillingNumberCounter } = await import('./models/billingNumberCounter.model');

  if (!(await BillingNumberCounter.exists({ taskflowOrganizationId: orgOid, scope }))) {
    const existing = await BillingInvoice.find({ taskflowOrganizationId: orgOid, number: new RegExp(`^${escapeRegex(fullPrefix)}\\d+$`) })
      .select('number')
      .lean();
    const highest = existing.reduce((m, inv) => Math.max(m, Number(inv.number.slice(fullPrefix.length)) || 0), 0);
    try {
      await BillingNumberCounter.updateOne({ taskflowOrganizationId: orgOid, scope }, { $max: { seq: highest } }, { upsert: true });
    } catch (err) {
      // Another request started the same counter at the same moment: theirs is as good as ours.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }

  // A number typed by hand can already sit where the counter is; step past it.
  for (let i = 0; i < 50; i++) {
    const counter = await BillingNumberCounter.findOneAndUpdate(
      { taskflowOrganizationId: orgOid, scope },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    ).lean();
    const number = `${fullPrefix}${String(counter!.seq).padStart(numbering.padding, '0')}`;
    if (!(await BillingInvoice.exists({ taskflowOrganizationId: orgOid, number }))) return number;
  }
  throw new ApiError(409, 'Could not find a free invoice number. Check the numbering settings');
}

async function assertAccount(orgOid: mongoose.Types.ObjectId, accountId: unknown) {
  const account = await CrmAccount.findOne({ _id: accountId, taskflowOrganizationId: orgOid });
  if (!account) throw new ApiError(404, 'Account not found');
  return account;
}

// ── Workspace defaults: currency and payment terms (AUT-151) ──────────────

const CURRENCY_RE = /^[A-Z]{3}$/;

function currencyCode(value: unknown): string | undefined {
  const code = String(value ?? '').trim().toUpperCase();
  return CURRENCY_RE.test(code) ? code : undefined;
}

/**
 * The currency for a new invoice or subscription: the one given, else the account's billing currency, else the
 * contract's, else the workspace base currency. Never a built-in USD while the workspace has its own.
 */
export async function resolveBillingCurrency(
  orgOid: mongoose.Types.ObjectId,
  from: { currency?: unknown; accountId?: unknown; contractId?: unknown }
): Promise<string> {
  const given = currencyCode(from.currency);
  if (given) return given;
  if (from.accountId && mongoose.isValidObjectId(from.accountId)) {
    const account = await CrmAccount.findOne({ _id: from.accountId, taskflowOrganizationId: orgOid }).select('billingCurrency').lean();
    const own = currencyCode(account?.billingCurrency);
    if (own) return own;
  }
  if (from.contractId && mongoose.isValidObjectId(from.contractId)) {
    const { CrmContract } = await import('../crm/models/crmContract.model');
    const contract = await CrmContract.findOne({ _id: from.contractId, taskflowOrganizationId: orgOid }).select('currency').lean();
    const own = currencyCode((contract as { currency?: string } | null)?.currency);
    if (own) return own;
  }
  const { CoreCompanySettings } = await import('../core/models/coreCompanySettings.model');
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('baseCurrencyCode').lean();
  return currencyCode(company?.baseCurrencyCode) ?? 'USD';
}

export const DEFAULT_PAYMENT_TERMS_DAYS = 30;

/** Days in payment terms written as a number, "Net 15", "15 days" or "Due on receipt"; undefined when they can't be read. */
export function paymentTermsDays(terms: unknown): number | undefined {
  if (terms === null || terms === undefined || terms === '') return undefined;
  if (typeof terms === 'number') return Number.isInteger(terms) && terms >= 0 && terms <= 365 ? terms : undefined;
  const s = String(terms).trim().toLowerCase();
  if (/^(due )?(on|upon) receipt$|^immediate(ly)?$/.test(s)) return 0;
  const m = s.match(/^(?:net\s*)?(\d{1,3})(?:\s*days?)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n <= 365 ? n : undefined;
}

export function paymentTermsLabel(days: number): string {
  return days === 0 ? 'Due on receipt' : `Net ${days}`;
}

/** The workspace's default payment terms in days (billing settings). */
export async function defaultPaymentTermsDays(orgOid: mongoose.Types.ObjectId): Promise<number> {
  const settings = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('defaultPaymentTermsDays').lean();
  const days = settings?.defaultPaymentTermsDays;
  return typeof days === 'number' && days >= 0 ? days : DEFAULT_PAYMENT_TERMS_DAYS;
}

/**
 * Payment terms and due date for a new invoice: a due date given wins; otherwise the terms given (e.g. "Net 15"),
 * else the workspace default terms, counted from the issue date.
 */
export async function termsAndDueDate(
  orgOid: mongoose.Types.ObjectId,
  issueDate: Date,
  input: { dueDate?: unknown; paymentTerms?: unknown } = {}
): Promise<{ paymentTerms: string; dueDate: Date }> {
  const givenDays = paymentTermsDays(input.paymentTerms);
  const days = givenDays ?? (await defaultPaymentTermsDays(orgOid));
  const paymentTerms = givenDays === undefined && input.paymentTerms ? String(input.paymentTerms) : paymentTermsLabel(days);
  const dueDate = asDate(input.dueDate) ?? new Date(issueDate.getTime() + days * 24 * 60 * 60 * 1000);
  return { paymentTerms, dueDate };
}

// ── Dashboard ─────────────────────────────────────────────────────────────

export async function getBillingDashboard(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const now = new Date();

  const [subscriptions, invoices, taxRules, unbilled] = await Promise.all([
    BillingSubscription.find({ taskflowOrganizationId: orgOid }).lean(),
    BillingInvoice.find({ taskflowOrganizationId: orgOid }).lean(),
    BillingTaxRule.find({ taskflowOrganizationId: orgOid }).lean(),
    getUnbilledTimeSummary(workspaceId),
  ]);

  const activeSubs = subscriptions.filter((s) => s.status === 'active' || s.status === 'trial');
  const mrr = Math.round(
    activeSubs.reduce((s, sub) => s + monthlyAmount(sub.amount ?? 0, sub.billingCycle), 0) * 100
  ) / 100;
  const arr = Math.round(mrr * 12 * 100) / 100;

  const openInvoices = invoices.filter((i) => i.status === 'draft' || i.status === 'sent' || i.status === 'overdue');
  const overdue = invoices.filter((i) => {
    if (i.status === 'overdue') return true;
    if (i.status === 'sent' && i.dueDate && new Date(i.dueDate) < now) return true;
    return false;
  });
  const paid = invoices.filter((i) => i.status === 'paid');
  const outstanding = openInvoices.reduce((s, i) => s + Math.max(0, (i.total ?? 0) - (i.amountPaid ?? 0)), 0);
  const collected = paid.reduce((s, i) => s + (i.total ?? 0), 0);

  const byStatus = ['draft', 'sent', 'paid', 'overdue', 'void'].map((status) => ({
    name: status,
    count: invoices.filter((i) => i.status === status).length,
    value: invoices.filter((i) => i.status === status).reduce((s, i) => s + (i.total ?? 0), 0),
  }));

  const byCycle = ['monthly', 'quarterly', 'annual'].map((cycle) => ({
    name: cycle,
    count: activeSubs.filter((s) => s.billingCycle === cycle).length,
    mrr: Math.round(
      activeSubs
        .filter((s) => s.billingCycle === cycle)
        .reduce((sum, sub) => sum + monthlyAmount(sub.amount ?? 0, sub.billingCycle), 0) * 100
    ) / 100,
  }));

  const months: string[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  const invoiceTrend = months.map((month) => {
    const inMonth = invoices.filter((inv) => {
      const d = inv.issueDate ? new Date(inv.issueDate).toISOString().slice(0, 7) : '';
      return d === month;
    });
    return {
      month,
      invoiced: Math.round(inMonth.reduce((s, i) => s + (i.total ?? 0), 0) * 100) / 100,
      paid: Math.round(
        inMonth.filter((i) => i.status === 'paid').reduce((s, i) => s + (i.total ?? 0), 0) * 100
      ) / 100,
      count: inMonth.length,
    };
  });

  const upcomingBilling = activeSubs
    .filter((s) => s.nextBillingDate)
    .map((s) => ({
      _id: String(s._id),
      name: s.name,
      amount: s.amount ?? 0,
      currency: s.currency ?? 'USD',
      nextBillingDate: s.nextBillingDate,
      daysUntil: Math.ceil((new Date(s.nextBillingDate!).getTime() - now.getTime()) / (24 * 60 * 60 * 1000)),
      billingCycle: s.billingCycle,
      accountId: String(s.accountId),
    }))
    .filter((s) => s.daysUntil >= 0 && s.daysUntil <= 60)
    .sort((a, b) => a.daysUntil - b.daysUntil)
    .slice(0, 12);

  // Contract invoices the payment schedules will make, by month and currency (AUT-300).
  const { upcomingContractInvoices } = await import('../crm/contracts/contractBilling.service');
  const contractInvoices = await upcomingContractInvoices(orgOid, now);

  const recentInvoices = [...invoices]
    .sort((a, b) => new Date(b.issueDate).getTime() - new Date(a.issueDate).getTime())
    .slice(0, 8)
    .map((i) => ({
      _id: String(i._id),
      number: i.number,
      status: i.status,
      total: i.total ?? 0,
      currency: i.currency ?? 'USD',
      issueDate: i.issueDate,
      accountId: String(i.accountId),
    }));

  return {
    counts: {
      activeSubscriptions: activeSubs.length,
      drafts: invoices.filter((i) => i.status === 'draft').length,
      overdue: overdue.length,
      taxRules: taxRules.filter((t) => t.enabled).length,
      unbilledProjects: unbilled.projects.length,
      /** Projects with unbilled time but no hourly rate (AUT-42); their hours are not in unbilledValue. */
      unbilledProjectsWithoutRate: unbilled.projects.filter((p) => p.rateMissing).length,
    },
    mrr,
    arr,
    outstanding: Math.round(outstanding * 100) / 100,
    collected: Math.round(collected * 100) / 100,
    unbilledHours: unbilled.totalHours,
    unbilledValue: unbilled.estimatedValue,
    unbilledHoursWithoutRate: unbilled.hoursWithoutRate ?? 0,
    byStatus,
    byCycle,
    invoiceTrend,
    upcomingBilling,
    upcomingContractInvoices: contractInvoices,
    recentInvoices,
  };
}

// ── Subscriptions ─────────────────────────────────────────────────────────

export async function listSubscriptions(
  workspaceId: string | null | undefined,
  query: { status?: string; accountId?: string } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (query.status) filter.status = query.status;
  if (query.accountId) filter.accountId = query.accountId;
  return BillingSubscription.find(filter)
    .populate('accountId', 'name type')
    .sort({ nextBillingDate: 1, createdAt: -1 })
    .lean();
}

function timingFrom(value: unknown): 'advance' | 'arrears' | undefined {
  return value === 'advance' || value === 'arrears' ? value : undefined;
}

/** Usage billed on top of a subscription (AUT-152): this workspace's projects, rates and allowances of zero or more. */
async function usageFrom(orgOid: mongoose.Types.ObjectId, input: unknown) {
  if (input === undefined || input === null || input === '') return undefined;
  if (typeof input !== 'object') throw new ApiError(400, 'Usage must be an object');
  const u = input as Record<string, unknown>;
  const num = (key: string) => {
    const v = u[key];
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${key} must be zero or more`);
    return round2(n);
  };
  const ids = Array.isArray(u.projectIds) ? u.projectIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(String(id))) : [];
  if (ids.length) {
    const found = await Project.countDocuments({ _id: { $in: ids }, taskflowOrganizationId: orgOid });
    if (found !== ids.length) throw new ApiError(400, 'Unknown project in usage');
  }
  const usage = {
    projectIds: ids.length ? ids : undefined,
    hourlyRate: num('hourlyRate'),
    includedHours: num('includedHours'),
    ticketRate: num('ticketRate'),
    includedTickets: num('includedTickets'),
  };
  if (usage.projectIds && !(usage.hourlyRate! > 0) && usage.includedHours === undefined) {
    throw new ApiError(400, 'Set an hourly rate for time over what is included');
  }
  return Object.values(usage).some((v) => v !== undefined) ? usage : undefined;
}

export async function createSubscription(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  await assertAccount(orgOid, input.accountId);
  if (!input.name || !String(input.name).trim()) throw new ApiError(400, 'Name is required');
  if (!input.startDate) throw new ApiError(400, 'Start date is required');

  const seats = Math.max(1, Number(input.seats ?? 1));
  const unitPrice = Number(input.unitPrice ?? input.amount ?? 0);
  const amount = input.amount != null ? Number(input.amount) : seats * unitPrice;

  const billingTiming = timingFrom(input.billingTiming) ?? 'advance';
  const billingCycle = String(input.billingCycle ?? 'monthly');
  const startDate = asDate(input.startDate)!;
  if (!startDate) throw new ApiError(400, 'Start date is not a date');
  // In arrears the first invoice comes at the end of the first period (AUT-152).
  const firstBilling = billingTiming === 'arrears' ? addCycles(startOfUtcDay(startDate), billingCycle, 1) : startDate;

  const doc = await BillingSubscription.create({
    taskflowOrganizationId: orgOid,
    accountId: input.accountId,
    contractId: input.contractId || undefined,
    name: String(input.name).trim(),
    planCode: input.planCode ? String(input.planCode).trim() : undefined,
    status: input.status ?? 'active',
    billingCycle,
    billingTiming,
    usage: await usageFrom(orgOid, input.usage),
    amount,
    currency: await resolveBillingCurrency(orgOid, { currency: input.currency, accountId: input.accountId, contractId: input.contractId }),
    seats,
    unitPrice,
    startDate,
    nextBillingDate: asDate(input.nextBillingDate) ?? firstBilling,
    endDate: asDate(input.endDate),
    autoRenew: input.autoRenew !== false,
    notes: input.notes,
    taxRuleId: (await assertTaxRule(orgOid, input.taxRuleId)) ?? undefined,
    createdBy: userId,
  });
  return BillingSubscription.findById(doc._id).populate('accountId', 'name type').lean();
}

export async function updateSubscription(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await BillingSubscription.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!existing) throw new ApiError(404, 'Subscription not found');

  const fields = [
    'name',
    'planCode',
    'status',
    'billingCycle',
    'amount',
    'currency',
    'seats',
    'unitPrice',
    'startDate',
    'nextBillingDate',
    'endDate',
    'autoRenew',
    'notes',
    'contractId',
    'accountId',
  ] as const;

  for (const key of fields) {
    if (!(key in input)) continue;
    const val = input[key];
    if (key === 'startDate' || key === 'nextBillingDate' || key === 'endDate') {
      (existing as unknown as Record<string, unknown>)[key] = val === null || val === '' ? undefined : asDate(val);
    } else if (key === 'autoRenew') {
      existing.autoRenew = Boolean(val);
    } else if (key === 'amount' || key === 'seats' || key === 'unitPrice') {
      (existing as unknown as Record<string, unknown>)[key] = Number(val);
    } else if (key === 'currency') {
      if (val === undefined || val === null || val === '') continue;
      const code = currencyCode(val);
      if (!code) throw new ApiError(400, 'Currency must be a three-letter code, like INR or USD');
      existing.currency = code;
    } else if (val !== undefined) {
      (existing as unknown as Record<string, unknown>)[key] = val === '' ? undefined : val;
    }
  }
  if (input.seats != null || input.unitPrice != null) {
    if (input.amount == null) {
      existing.amount = existing.seats * existing.unitPrice;
    }
  }
  if ('taxRuleId' in input) existing.taxRuleId = (await assertTaxRule(orgOid, input.taxRuleId)) ?? undefined;
  if ('billingTiming' in input) {
    const timing = timingFrom(input.billingTiming);
    if (!timing) throw new ApiError(400, 'Bill in advance or in arrears');
    existing.billingTiming = timing;
  }
  if ('usage' in input) existing.usage = await usageFrom(orgOid, input.usage);
  await existing.save();
  return BillingSubscription.findById(existing._id).populate('accountId', 'name type').lean();
}

/**
 * Change seats, price or plan mid-cycle (AUT-152), settling the part of the current period already billed (in
 * advance) or about to be billed at the new price (in arrears):
 * - `prorate: 'next_invoice'` (default) adds the charge or credit to the next invoice;
 * - `'invoice_now'` makes a draft invoice for a charge now (a credit always waits for the next invoice);
 * - `'none'` changes the price from the next invoice without settling anything.
 * With `preview: true` nothing is saved: the answer says what the change would add.
 */
export async function changeSubscription(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const sub = await BillingSubscription.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!sub) throw new ApiError(404, 'Subscription not found');
  if (sub.status === 'cancelled') throw new ApiError(400, 'This subscription is cancelled');
  const mode = input.prorate == null || input.prorate === '' ? 'next_invoice' : String(input.prorate);
  if (!['next_invoice', 'invoice_now', 'none'].includes(mode)) throw new ApiError(400, 'Settle the change on the next invoice, on an invoice now, or not at all');

  const seats = input.seats != null && input.seats !== '' ? Number(input.seats) : sub.seats;
  if (!Number.isInteger(seats) || seats < 1) throw new ApiError(400, 'Seats must be a whole number, 1 or more');
  const unitPrice = input.unitPrice != null && input.unitPrice !== '' ? Number(input.unitPrice) : sub.unitPrice;
  if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new ApiError(400, 'Unit price must be zero or more');
  const priceGiven = input.amount != null && input.amount !== '';
  const seatsOrPriceGiven = (input.seats != null && input.seats !== '') || (input.unitPrice != null && input.unitPrice !== '');
  const newAmount = priceGiven ? Number(input.amount) : seatsOrPriceGiven ? round2(seats * unitPrice) : sub.amount;
  if (!Number.isFinite(newAmount) || newAmount < 0) throw new ApiError(400, 'Amount must be zero or more');
  const effective = asDate(input.effectiveDate) ?? new Date();

  const what = [
    seats !== sub.seats ? `${sub.seats} to ${seats} seats` : '',
    input.planCode && String(input.planCode) !== (sub.planCode ?? '') ? `plan ${sub.planCode || 'none'} to ${String(input.planCode)}` : '',
  ].filter(Boolean).join(', ');
  const proration =
    mode === 'none'
      ? null
      : prorate({
          oldAmount: sub.amount,
          newAmount,
          effective,
          nextBillingDate: sub.nextBillingDate,
          startDate: sub.startDate,
          cycle: sub.billingCycle,
          timing: sub.billingTiming,
          label: `${sub.name}${what ? ` (${what})` : ' price change'}`,
        });
  const result = {
    from: { seats: sub.seats, unitPrice: sub.unitPrice, amount: sub.amount, planCode: sub.planCode ?? null },
    to: { seats, unitPrice, amount: newAmount, planCode: input.planCode != null ? String(input.planCode) : sub.planCode ?? null },
    proration,
    settledOn: proration ? (mode === 'invoice_now' && proration.amount > 0 ? 'invoice_now' : 'next_invoice') : null,
  };
  if (input.preview) return { ...result, subscription: null, invoice: null };

  sub.seats = seats;
  sub.unitPrice = unitPrice;
  sub.amount = newAmount;
  if (input.planCode != null) sub.planCode = String(input.planCode).trim() || undefined;
  if (input.name != null && String(input.name).trim()) sub.name = String(input.name).trim();

  let invoice: unknown = null;
  if (proration && result.settledOn === 'invoice_now') {
    const { rule, needsReview } = await chooseTaxRule(orgOid, { taxRuleId: sub.taxRuleId, accountId: sub.accountId });
    const { lines, taxBreakdown } = await applyTaxRules(
      orgOid,
      normalizeLines([
        {
          description: proration.description,
          quantity: 1,
          unitPrice: proration.amount,
          taxRate: rule?.rate ?? 0,
          taxRuleId: rule?._id,
          sourceType: 'adjustment',
          sourceId: String(sub._id),
          periodStart: proration.periodStart.toISOString(),
          periodEnd: proration.periodLastDay.toISOString(),
        },
      ], sub.currency),
      undefined,
      sub.currency
    );
    const totals = totalsFromLines(lines, sub.currency);
    const issueDate = new Date();
    const account = await CrmAccount.findOne({ _id: sub.accountId, taskflowOrganizationId: orgOid }).select('customerOrgId').lean();
    const doc = await BillingInvoice.create({
      taskflowOrganizationId: orgOid,
      accountId: sub.accountId,
      customerOrgId: account?.customerOrgId,
      subscriptionId: sub._id,
      contractId: sub.contractId,
      number: await nextInvoiceNumber(orgOid),
      status: 'draft',
      issueDate,
      ...(await termsAndDueDate(orgOid, issueDate)),
      currency: sub.currency,
      servicePeriodStart: proration.periodStart,
      servicePeriodEnd: proration.periodLastDay,
      ...totals,
      amountPaid: 0,
      lines,
      taxBreakdown,
      taxNeedsReview: needsReview || undefined,
      taxCode: rule?.code,
      createdBy: userId,
    });
    invoice = await populateInvoice(doc._id);
  } else if (proration) {
    sub.pendingAdjustments = [
      ...(sub.pendingAdjustments ?? []),
      {
        kind: 'proration',
        description: proration.description,
        amount: proration.amount,
        periodStart: proration.periodStart,
        periodEnd: proration.periodLastDay,
        createdAt: new Date(),
        createdBy: userId && mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : undefined,
      },
    ];
  }
  await sub.save();
  logAudit({
    userId,
    action: 'billing.subscription.changed',
    resourceType: 'subscription',
    resourceId: String(sub._id),
    meta: { from: result.from, to: result.to, prorate: mode, adjustment: proration?.amount ?? 0, settledOn: result.settledOn },
  });
  return { ...result, subscription: await BillingSubscription.findById(sub._id).populate('accountId', 'name type').lean(), invoice };
}

/** A subscription that has invoices is cancelled, not deleted, so those invoices keep pointing at it (AUT-147). */
export async function deleteSubscription(id: string, workspaceId: string | null | undefined, actorUserId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await BillingSubscription.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!existing) throw new ApiError(404, 'Subscription not found');
  const invoiced = await BillingInvoice.exists({ taskflowOrganizationId: orgOid, subscriptionId: existing._id });
  if (invoiced) {
    if (existing.status !== 'cancelled') {
      existing.status = 'cancelled';
      existing.autoRenew = false;
      if (!existing.endDate || existing.endDate > new Date()) existing.endDate = new Date();
      await existing.save();
      logAudit({ userId: actorUserId, action: 'billing.subscription.cancelled', resourceType: 'subscription', resourceId: id, meta: { name: existing.name, reason: 'delete asked; it has invoices' } });
    }
    return { deleted: false, cancelled: true, message: 'This subscription has invoices, so it was cancelled instead of deleted' };
  }
  await existing.deleteOne();
  logAudit({ userId: actorUserId, action: 'billing.subscription.deleted', resourceType: 'subscription', resourceId: id, meta: { name: existing.name } });
  return { deleted: true };
}

/** Billable time and tickets for a subscription's usage period, as invoice lines (AUT-152). */
async function subscriptionUsageLines(
  orgOid: mongoose.Types.ObjectId,
  sub: { _id: unknown; accountId: unknown; startDate: Date; usage?: { projectIds?: unknown[]; hourlyRate?: number; includedHours?: number; ticketRate?: number; includedTickets?: number } },
  usage: { start: Date; end: Date; lastDay: Date }
): Promise<{ lines: Record<string, unknown>[]; workLogIds: string[] }> {
  const u = sub.usage;
  const lines: Record<string, unknown>[] = [];
  const workLogIds: string[] = [];
  // Nothing was used before the subscription started.
  const from = usage.start < startOfUtcDay(sub.startDate) ? startOfUtcDay(sub.startDate) : usage.start;
  if (!u || from >= usage.end) return { lines, workLogIds };
  const period = { periodStart: from.toISOString(), periodEnd: usage.lastDay.toISOString() };
  const label = `${from.toISOString().slice(0, 10)} to ${usage.lastDay.toISOString().slice(0, 10)}`;

  const projectIds = (u.projectIds ?? []).filter((id) => mongoose.isValidObjectId(id));
  if (projectIds.length) {
    const projects = await Project.find({ _id: { $in: projectIds }, taskflowOrganizationId: orgOid }).distinct('_id');
    const issueIds = projects.length ? await Issue.find({ project: { $in: projects } }).distinct('_id') : [];
    const logs = issueIds.length
      ? await WorkLog.find({ ...(await unbilledWorkLogFilter(issueIds, from, new Date(usage.end.getTime() - 1))) }).select('_id minutesSpent').lean()
      : [];
    const hours = Math.round((logs.reduce((t, l) => t + (l.minutesSpent ?? 0), 0) / 60) * 100) / 100;
    const extra = Math.round(Math.max(0, hours - (Number(u.includedHours) || 0)) * 100) / 100;
    // The logs are covered by the subscription, so they are billed here and never again through time to invoice.
    workLogIds.push(...logs.map((l) => String(l._id)));
    if (extra > 0 && Number(u.hourlyRate) > 0) {
      lines.push({
        description: `Hours over the ${Number(u.includedHours) || 0} included (${hours} logged, ${label})`,
        quantity: extra,
        unitPrice: Number(u.hourlyRate),
        billingType: 'hourly',
        unit: 'hour',
        sourceType: 'usage',
        sourceId: `hours:${String(sub._id)}:${from.toISOString().slice(0, 10)}`,
        ...period,
      });
    }
  }

  if (Number(u.ticketRate) > 0) {
    const { ServiceTicket } = await import('../service-desk/models/serviceTicket.model');
    const tickets = await ServiceTicket.countDocuments({
      taskflowOrganizationId: orgOid,
      accountId: sub.accountId,
      createdAt: { $gte: from, $lt: usage.end },
    });
    const extra = Math.max(0, tickets - (Number(u.includedTickets) || 0));
    if (extra > 0) {
      lines.push({
        description: `Support tickets over the ${Number(u.includedTickets) || 0} included (${tickets} raised, ${label})`,
        quantity: extra,
        unitPrice: Number(u.ticketRate),
        billingType: 'support',
        sourceType: 'usage',
        sourceId: `tickets:${String(sub._id)}:${from.toISOString().slice(0, 10)}`,
        ...period,
      });
    }
  }
  return { lines, workLogIds };
}

/**
 * The invoice for a subscription's next billing date (AUT-152): the plan for its service period (ahead in advance,
 * just ended in arrears), seats as the quantity, charges and credits waiting from mid-cycle changes, and usage over
 * what is included for the period that just ended.
 */
export async function generateSubscriptionInvoice(
  id: string,
  workspaceId: string | null | undefined,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const sub = await BillingSubscription.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!sub) throw new ApiError(404, 'Subscription not found');
  if (sub.status === 'cancelled') throw new ApiError(400, 'This subscription is cancelled');

  // The subscription's tax rule, else the account's, else the workspace default; never "whichever comes first" (AUT-149).
  const { rule: defaultTax, needsReview } = await chooseTaxRule(orgOid, { taxRuleId: sub.taxRuleId, accountId: sub.accountId });
  const tax = { taxRate: defaultTax?.rate ?? 0, taxRuleId: defaultTax?._id };

  const billingDate = sub.nextBillingDate ? new Date(sub.nextBillingDate) : startOfUtcDay(new Date());
  const timing = sub.billingTiming === 'arrears' ? 'arrears' : 'advance';
  const service = servicePeriod(billingDate, sub.billingCycle, timing);
  const span = `${service.start.toISOString().slice(0, 10)} to ${service.lastDay.toISOString().slice(0, 10)}`;
  // Seats as the quantity when the price is seats × unit price; otherwise the plan as one line.
  const perSeat = sub.seats > 1 && round2(sub.seats * sub.unitPrice) === round2(sub.amount);
  const raw: Record<string, unknown>[] = [
    {
      description: `${sub.name} (${sub.billingCycle}${timing === 'arrears' ? ', in arrears' : ''}) ${span}` + (sub.seats > 1 ? ` × ${sub.seats} seats` : ''),
      quantity: perSeat ? sub.seats : 1,
      unitPrice: perSeat ? sub.unitPrice : sub.amount,
      ...tax,
      sourceType: 'subscription',
      sourceId: String(sub._id),
      periodStart: service.start.toISOString(),
      periodEnd: service.lastDay.toISOString(),
    },
  ];
  const pending = (sub.pendingAdjustments ?? []).filter((a) => !a.invoiceId);
  for (const a of pending) {
    raw.push({
      description: a.description,
      quantity: 1,
      unitPrice: a.amount,
      ...tax,
      sourceType: 'adjustment',
      sourceId: String(a._id),
      periodStart: a.periodStart?.toISOString(),
      periodEnd: a.periodEnd?.toISOString(),
    });
  }
  const usage = await subscriptionUsageLines(orgOid, sub, usagePeriod(billingDate, sub.billingCycle));
  for (const l of usage.lines) raw.push({ ...l, ...tax });

  const invoiceCurrency = sub.currency || (await resolveBillingCurrency(orgOid, { accountId: sub.accountId, contractId: sub.contractId }));
  const { lines, taxBreakdown } = await applyTaxRules(orgOid, normalizeLines(raw, invoiceCurrency), undefined, invoiceCurrency);
  const { subtotal, taxTotal, total } = totalsFromLines(lines, invoiceCurrency);
  if (total < 0) throw new ApiError(400, 'The credits waiting on this subscription are more than this invoice. Issue a credit note instead');
  const issueDate = new Date();
  // The workspace's payment terms, not a fixed 14 days (AUT-151).
  const { paymentTerms, dueDate } = await termsAndDueDate(orgOid, issueDate);
  const account = await CrmAccount.findOne({ _id: sub.accountId, taskflowOrganizationId: orgOid }).select('customerOrgId').lean();

  const invoice = await BillingInvoice.create({
    taskflowOrganizationId: orgOid,
    accountId: sub.accountId,
    // The customer's portal company, so the invoice shows in their portal (AUT-153) and can be emailed to them.
    customerOrgId: account?.customerOrgId,
    subscriptionId: sub._id,
    contractId: sub.contractId,
    number: await nextInvoiceNumber(orgOid),
    status: 'draft',
    issueDate,
    dueDate,
    paymentTerms,
    currency: invoiceCurrency,
    servicePeriodStart: service.start,
    servicePeriodEnd: service.lastDay,
    subtotal,
    taxTotal,
    total,
    amountPaid: 0,
    lines,
    taxBreakdown,
    taxNeedsReview: needsReview || undefined,
    taxCode: defaultTax?.code,
    createdBy: userId,
  });

  if (usage.workLogIds.length) await markWorkLogsBilled(orgOid, usage.workLogIds, invoice._id as mongoose.Types.ObjectId);
  for (const a of pending) a.invoiceId = invoice._id as mongoose.Types.ObjectId;
  // Advance next billing date by one cycle, keeping the day of the month.
  sub.nextBillingDate = addCycles(billingDate, sub.billingCycle, 1);
  await sub.save();

  return BillingInvoice.findById(invoice._id).populate('accountId', 'name type').lean();
}

// ── Invoices ──────────────────────────────────────────────────────────────

/** One page of invoices with the filters of AUT-156 (status, account, project, currency, dates, number or PO). */
export async function listInvoices(workspaceId: string | null | undefined, query: Record<string, unknown> = {}) {
  const { listInvoicesPaged } = await import('./invoiceList.service');
  return listInvoicesPaged(workspaceId, query, invoicePopulate);
}

export async function getInvoiceById(id: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const invoice = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) })
    .populate(invoicePopulate)
    .lean();
  if (!invoice) throw new ApiError(404, 'Invoice not found');
  return invoice;
}

function invoiceHeaderFields(input: Record<string, unknown>) {
  return {
    subscriptionId: input.subscriptionId || undefined,
    contractId: input.contractId || undefined,
    projectId: input.projectId || undefined,
    customerOrgId: input.customerOrgId || undefined,
    paymentTerms: input.paymentTerms ? String(input.paymentTerms) : undefined,
    poNumber: input.poNumber ? String(input.poNumber) : undefined,
    servicePeriodStart: asDate(input.servicePeriodStart),
    servicePeriodEnd: asDate(input.servicePeriodEnd),
  };
}

export async function createInvoice(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  // A new invoice is a draft, or sent straight away; payments and posting are recorded by the server (AUT-145).
  const status = input.status == null || input.status === '' ? 'draft' : String(input.status);
  if (status !== 'draft' && status !== 'sent') throw new ApiError(400, 'A new invoice is a draft or sent. Record payments on it once it is sent');
  if (Number(input.amountPaid ?? 0) !== 0) throw new ApiError(400, 'Record a payment on the invoice instead of typing what was paid');
  if (status === 'sent' && (await isApprovalChainEnabled(orgId, 'invoice'))) {
    throw new ApiError(400, 'Invoices need approval before they are sent: create it as a draft, then send it');
  }
  await assertAccount(orgOid, input.accountId);
  const account = await CrmAccount.findOne({ _id: input.accountId, taskflowOrganizationId: orgOid }).lean();
  if (input.currency && !currencyCode(input.currency)) throw new ApiError(400, 'Currency must be a three-letter code, like INR or USD');
  // Currency from the account, contract or workspace (AUT-151); amounts in its decimal places (AUT-257).
  const currency = await resolveBillingCurrency(orgOid, { currency: input.currency, accountId: input.accountId, contractId: input.contractId });
  const normalized = normalizeLines(input.lines, currency);
  if (normalized.length === 0) throw new ApiError(400, 'At least one line item is required');
  const { lines, taxBreakdown } = await applyTaxRules(orgOid, normalized, input.taxCode, currency);
  const { subtotal, taxTotal, total } = totalsFromLines(lines, currency);
  const issueDate = asDate(input.issueDate) ?? new Date();
  // Due date from the payment terms, else the workspace default terms.
  const { paymentTerms, dueDate } = await termsAndDueDate(orgOid, issueDate, { dueDate: input.dueDate, paymentTerms: input.paymentTerms });

  const doc = await BillingInvoice.create({
    taskflowOrganizationId: orgOid,
    accountId: input.accountId,
    ...invoiceHeaderFields(input),
    paymentTerms,
    customerOrgId: input.customerOrgId || account?.customerOrgId,
    number: input.number ? String(input.number) : await nextInvoiceNumber(orgOid),
    status,
    issueDate,
    dueDate,
    currency,
    subtotal,
    taxTotal,
    total,
    amountPaid: 0,
    lines,
    taxBreakdown,
    notes: input.notes,
    taxCode: input.taxCode,
    createdBy: userId,
  });

  guardSoon(orgId, 'invoice_reissued_lower');
  logAudit({ userId, action: 'billing.invoice.created', resourceType: 'invoice', resourceId: String(doc._id), meta: { number: doc.number, status, total, currency: doc.currency } });
  if (status === 'sent') {
    autoPost(() => postInvoice(orgId, String(doc._id)), `invoice ${doc.number}`);
    emitWorkspaceEvent(orgId, 'invoice.sent', invoicePayload(doc));
  }
  const workLogIds = input.workLogIds as string[] | undefined;
  if (workLogIds?.length) {
    await markWorkLogsBilled(orgOid, workLogIds, doc._id);
  }

  return populateInvoice(doc._id);
}

/**
 * Allowed status moves (AUT-145): a draft is sent (or voided); a sent invoice goes overdue and back; any invoice can
 * be voided with a reason. Paid is set only by recording the payment.
 */
const INVOICE_MOVES: Record<string, string[]> = {
  draft: ['sent', 'void'],
  sent: ['overdue', 'void'],
  overdue: ['sent', 'void'],
  paid: ['void'],
  void: [],
};

function assertInvoiceMove(from: string, to: string): void {
  if (from === to) return;
  if (!INVOICE_MOVES[to] && to !== 'void') throw new ApiError(400, 'Unknown invoice status');
  if (to === 'paid') throw new ApiError(400, 'Record the payment to mark the invoice paid');
  if (!INVOICE_MOVES[from]?.includes(to)) {
    throw new ApiError(400, from === 'void' ? 'A void invoice cannot be changed back. Issue a new invoice' : `An invoice can't go from ${from} to ${to}`);
  }
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** The calendar day of a date (UTC), so the same day sent back in another form is not a change. */
const dayOf = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : '');
/** A tax code as it is matched to a tax rule: trimmed, upper case, empty when none. */
const taxCodeKey = (v: unknown) => (v == null ? '' : String(v).trim().toUpperCase());

/** The same lines, as far as the amounts and what is billed go. */
function sameLines(a: IBillingInvoiceLine[], b: IBillingInvoiceLine[]): boolean {
  const key = (l: IBillingInvoiceLine) => [l.description, round2(l.quantity), round2(l.unitPrice), round2(l.taxRate ?? 0), round2(l.discountPercent ?? 0), round2(l.amount)].join('|');
  return a.length === b.length && a.every((l, i) => key(l) === key(b[i]));
}

/**
 * An invoice with money on it is voided only so that the money still has somewhere to be (AUT-307, AUT-309). What was
 * paid goes to the customer's credit when the person says so; a credit note can't be undone, so an invoice with credit
 * notes is credited for the rest instead.
 */
async function assertVoidable(orgOid: mongoose.Types.ObjectId, inv: { _id: unknown; currency: string; amountPaid?: number; amountCredited?: number }, paymentsTo: unknown) {
  const credited = round2(inv.amountCredited ?? 0);
  if (credited > 0) {
    throw new ApiError(400, `${credited} ${inv.currency} of this invoice was credited by credit notes, so it can't be voided. Issue a credit note for the rest instead`);
  }
  const paid = round2(inv.amountPaid ?? 0);
  if (paid <= 0) return;
  const onPayments = await paymentsOnInvoice(orgOid, inv._id as mongoose.Types.ObjectId, inv.currency);
  if (Math.abs(onPayments - paid) > 0.005) {
    throw new ApiError(400, `${paid} ${inv.currency} was paid on this invoice, but only ${onPayments} ${inv.currency} of it is on recorded payments that can move to the customer's credit. Reverse or refund the payment first, then void the invoice`);
  }
  if (paymentsTo !== 'credit') {
    throw new ApiError(400, `${paid} ${inv.currency} was paid on this invoice. Voiding it keeps that money as the customer's credit, to put on another invoice or refund. Confirm that to void it`);
  }
}

const AUDITED_FIELDS = ['status', 'amountPaid', 'lines', 'subtotal', 'taxTotal', 'total', 'currency', 'accountId', 'contractId', 'projectId', 'customerOrgId', 'issueDate', 'dueDate', 'notes', 'taxCode', 'paymentTerms', 'poNumber', 'servicePeriodStart', 'servicePeriodEnd', 'voidReason'];

export async function updateInvoice(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  actorUserId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!existing) throw new ApiError(404, 'Invoice not found');
  assertOpeningItemEdit(existing, input, ['dueDate', 'notes', 'paymentTerms', 'poNumber', 'status'].filter((k) => k !== 'status' || input.status === existing.status));
  const previousStatus = existing.status;
  const to = input.status == null || input.status === '' ? previousStatus : (String(input.status) as typeof existing.status);
  assertInvoiceMove(previousStatus, to);

  // What was paid and what is posted change only through payments and posting (AUT-145).
  if (input.amountPaid != null && round2(Number(input.amountPaid)) !== round2(existing.amountPaid ?? 0)) {
    throw new ApiError(400, 'Record a payment on the invoice instead of typing what was paid');
  }
  if (input.postedToAccounts != null && Boolean(input.postedToAccounts) !== Boolean(existing.postedToAccounts)) {
    throw new ApiError(400, 'An invoice is posted to the books when it is sent; that is not set by hand');
  }
  // Once sent, the amounts, the customer and the currency stay as they were sent.
  const taxCodeNext = input.taxCode !== undefined ? input.taxCode : existing.taxCode;
  const currencyNext = input.currency ? String(input.currency).toUpperCase() : existing.currency;
  const priced = input.lines ? await applyTaxRules(orgOid, normalizeLines(input.lines, currencyNext), taxCodeNext, currencyNext) : null;
  const nextLines = priced?.lines ?? null;
  if (previousStatus !== 'draft') {
    const changed: string[] = [];
    if (nextLines && !sameLines(nextLines, existing.lines ?? [])) changed.push('lines');
    if (input.currency && String(input.currency) !== existing.currency) changed.push('currency');
    if (input.accountId && String(input.accountId) !== String(existing.accountId)) changed.push('account');
    // The issue date sets the period it is posted in, and the tax code how it reads for tax (AUT-305).
    if (input.issueDate !== undefined && dayOf(asDate(input.issueDate)) !== dayOf(existing.issueDate)) changed.push('issue date');
    if (input.taxCode !== undefined && taxCodeKey(input.taxCode) !== taxCodeKey(existing.taxCode)) changed.push('tax code');
    if (changed.length) {
      throw new ApiError(400, `A ${previousStatus} invoice's ${changed.join(', ')} can't change. Issue a credit note, or void it and issue a new invoice`);
    }
  }
  if (nextLines && nextLines.length === 0) throw new ApiError(400, 'At least one line item is required');
  if (input.accountId && String(input.accountId) !== String(existing.accountId)) await assertAccount(orgOid, input.accountId);
  let voidReason = '';
  if (to === 'void' && previousStatus !== 'void') {
    voidReason = String(input.voidReason ?? '').trim();
    if (!voidReason) throw new ApiError(400, 'Give a reason for voiding the invoice');
    await assertVoidable(orgOid, existing, input.paymentsTo);
  }

  if (previousStatus === 'draft' && to !== 'draft' && to !== 'void') {
    if (!nextLines) assertTaxReviewed(existing);
    if (nextLines && totalsFromLines(nextLines, currencyNext).total !== existing.total) {
      // Approval is for the amount that will be sent: save the new lines first, then send.
      throw new ApiError(400, 'Save the changed invoice lines first, then send it');
    }
    await assertApprovedOrSubmit(orgId, 'invoice', id, actorUserId ?? (existing.createdBy ? String(existing.createdBy) : ''), 'send this invoice');
  }

  const before = existing.toObject() as unknown as Record<string, unknown>;
  const previousTotal = existing.total;
  if (nextLines && previousStatus === 'draft') {
    existing.lines = nextLines;
    existing.taxBreakdown = priced?.taxBreakdown;
    // A person set the lines and their tax: the automatic invoice's tax is reviewed (AUT-149).
    existing.taxNeedsReview = undefined;
    const t = totalsFromLines(existing.lines, currencyNext);
    existing.subtotal = t.subtotal;
    existing.taxTotal = t.taxTotal;
    existing.total = t.total;
  }
  existing.status = to;
  if (to === 'void' && previousStatus !== 'void') {
    existing.voidReason = voidReason.slice(0, 1000);
    existing.voidedAt = new Date();
    if (actorUserId && mongoose.isValidObjectId(actorUserId)) existing.voidedBy = new mongoose.Types.ObjectId(actorUserId);
  }
  if (input.notes !== undefined) existing.notes = String(input.notes ?? '');
  // On a sent invoice the same tax code and issue date can be sent back unchanged; only a draft takes new ones (AUT-305).
  if (input.taxCode !== undefined && previousStatus === 'draft') existing.taxCode = String(input.taxCode ?? '');
  if (input.dueDate !== undefined) existing.dueDate = asDate(input.dueDate);
  if (input.issueDate !== undefined && previousStatus === 'draft') existing.issueDate = asDate(input.issueDate) ?? existing.issueDate;
  if (input.currency) existing.currency = String(input.currency);
  if (input.accountId) existing.accountId = input.accountId as mongoose.Types.ObjectId;
  if (input.contractId !== undefined) {
    existing.contractId = input.contractId ? (input.contractId as mongoose.Types.ObjectId) : undefined;
  }
  if (input.projectId !== undefined) {
    existing.projectId = input.projectId ? (input.projectId as mongoose.Types.ObjectId) : undefined;
  }
  if (input.customerOrgId !== undefined) {
    existing.customerOrgId = input.customerOrgId ? (input.customerOrgId as mongoose.Types.ObjectId) : undefined;
  }
  if (input.paymentTerms !== undefined) existing.paymentTerms = String(input.paymentTerms ?? '');
  if (input.poNumber !== undefined) existing.poNumber = String(input.poNumber ?? '');
  if (input.servicePeriodStart !== undefined) existing.servicePeriodStart = asDate(input.servicePeriodStart);
  if (input.servicePeriodEnd !== undefined) existing.servicePeriodEnd = asDate(input.servicePeriodEnd);

  // auto overdue
  if (
    existing.status === 'sent' &&
    existing.dueDate &&
    existing.dueDate < new Date() &&
    (existing.amountPaid ?? 0) < existing.total
  ) {
    existing.status = 'overdue';
  }

  let toCredit: Awaited<ReturnType<typeof releaseInvoicePayments>> | null = null;
  if (to === 'void' && previousStatus !== 'void' && (existing.amountPaid ?? 0) > 0) {
    // What was paid goes back onto the payments as the customer's credit (AUT-307, AUT-309).
    toCredit = await releaseInvoicePayments(orgOid, existing._id as mongoose.Types.ObjectId, existing.currency);
    if (toCredit.total > 0) {
      const now = new Date();
      existing.amountPaid = round2(Math.max(0, (existing.amountPaid ?? 0) - toCredit.total));
      existing.payments = [...(existing.payments ?? []), ...toCredit.moved.map((m) => ({ amount: -m.amount, date: now, ref: `${m.paymentId}:void` }))];
    }
  }

  await existing.save();
  if (toCredit?.moved.length) {
    logAudit({ userId: actorUserId, action: 'billing.invoice.payments_to_credit', resourceType: 'invoice', resourceId: id, meta: { number: existing.number, amount: toCredit.total, currency: existing.currency, payments: toCredit.moved } });
    for (const m of toCredit.moved) {
      logAudit({ userId: actorUserId, action: 'billing.payment.credit_from_void', resourceType: 'billing_payment', resourceId: m.paymentId, meta: { invoiceId: id, number: existing.number, amount: m.amount, currency: existing.currency } });
    }
  }
  // Every change is kept with who made it (AUT-145).
  const after = existing.toObject() as unknown as Record<string, unknown>;
  const changed = AUDITED_FIELDS.filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));
  if (changed.length) {
    logAudit({
      userId: actorUserId,
      action: existing.status !== previousStatus ? 'billing.invoice.status' : 'billing.invoice.updated',
      resourceType: 'invoice',
      resourceId: id,
      meta: { number: existing.number, changed, ...(existing.status !== previousStatus ? { from: previousStatus, to: existing.status } : {}), ...(voidReason ? { reason: voidReason } : {}) },
    });
  }
  if (previousStatus !== 'draft' && existing.total !== previousTotal) {
    logAudit({ userId: actorUserId, action: 'billing.invoice.amount', resourceType: 'invoice', resourceId: id, meta: { number: existing.number, from: previousTotal, to: existing.total, currency: existing.currency, status: previousStatus } });
    guardSoon(orgId, 'invoice_lowered_after_sending');
  }
  if (existing.status === 'void' && previousStatus !== 'void') {
    logAudit({ userId: actorUserId, action: 'billing.invoice.void', resourceType: 'invoice', resourceId: id, meta: { number: existing.number, from: previousStatus, total: existing.total, currency: existing.currency, reason: voidReason } });
    guardSoon(orgId, 'invoice_reissued_lower');
  }
  if (existing.status !== previousStatus && previousStatus === 'draft' && existing.status !== 'void') {
    autoPost(() => postInvoice(orgId, String(existing._id)), `invoice ${existing.number}`);
  }
  if (existing.status === 'void' && previousStatus !== 'void') {
    // Voided in place while its date is open, reversed on the next open day when the period is closed (AUT-158).
    await voidSourceEntries(orgId, 'invoice', String(existing._id), `Invoice ${existing.number} voided: ${voidReason}`, actorUserId).catch((err) =>
      console.error(`[ledger] void entries for invoice ${existing.number} failed:`, err)
    );
  }
  if (existing.status !== previousStatus && ['sent', 'paid', 'overdue', 'void'].includes(existing.status)) {
    emitWorkspaceEvent(orgId, `invoice.${existing.status}` as 'invoice.sent', invoicePayload(existing));
  }
  return populateInvoice(existing._id);
}

function invoicePayload(inv: { _id: unknown; number: string; status: string; total: number; amountPaid?: number; currency: string; dueDate?: Date }) {
  return {
    invoiceId: String(inv._id),
    number: inv.number,
    status: inv.status,
    total: inv.total,
    amountPaid: inv.amountPaid ?? 0,
    currency: inv.currency,
    dueDate: inv.dueDate,
  };
}

export async function recordPayment(
  id: string,
  workspaceId: string | null | undefined,
  input: PaymentInput & { markPaid?: boolean },
  /** Post now, to this bank account and day, under this reference (a matched bank line, AUT-117). */
  posting?: PaidVia & { ref: string },
  /** Who recorded it, for the audit log (AUT-145). */
  actorUserId?: string,
  /** Where it came from: typed in, a gateway webhook or a matched bank line (AUT-150). */
  source?: PaymentOrigin['source']
) {
  // Each payment is its own record with date, method, reference, fees and tax withheld (AUT-150).
  await recordInvoicePayment(id, workspaceId, input, { posting, actorUserId, source: source ?? (posting ? 'bank_match' : 'manual') });
  return populateInvoice(id);
}

/**
 * Only a draft that was never sent, posted, paid or credited can be deleted (AUT-147). Anything else is voided with a
 * reason and stays in the list, so its journal entries, payments and credit notes keep an invoice behind them.
 */
export async function deleteInvoice(id: string, workspaceId: string | null | undefined, actorUserId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!existing) throw new ApiError(404, 'Invoice not found');
  const voidInstead = 'Void it with a reason instead, so it stays on record';
  if (existing.status !== 'draft') throw new ApiError(400, `Only a draft can be deleted. This invoice is ${existing.status}. ${voidInstead}`);
  const [entries, credits] = await Promise.all([
    JournalEntry.countDocuments({ taskflowOrganizationId: orgOid, sourceType: 'invoice', sourceId: String(existing._id) }),
    CreditNote.countDocuments({ taskflowOrganizationId: orgOid, invoiceId: existing._id }),
  ]);
  if (
    (existing.amountPaid ?? 0) > 0 ||
    (existing.amountCredited ?? 0) > 0 ||
    existing.postedToAccounts ||
    (existing.paymentRefs?.length ?? 0) > 0 ||
    existing.paymentLink?.url ||
    entries > 0 ||
    credits > 0
  ) {
    throw new ApiError(400, `This draft already has payments, credit notes, a payment link or entries in the books. ${voidInstead}`);
  }
  await WorkLog.updateMany({ invoiceId: existing._id }, { $unset: { invoiceId: 1, billedAt: 1 } });
  // Charges and credits from subscription changes wait for the next invoice again (AUT-152).
  if (existing.subscriptionId) {
    await BillingSubscription.updateOne(
      { _id: existing.subscriptionId, taskflowOrganizationId: orgOid },
      { $unset: { 'pendingAdjustments.$[a].invoiceId': 1 } },
      { arrayFilters: [{ 'a.invoiceId': existing._id }] }
    );
  }
  await existing.deleteOne();
  logAudit({
    userId: actorUserId,
    action: 'billing.invoice.deleted',
    resourceType: 'invoice',
    resourceId: String(existing._id),
    meta: { number: existing.number, status: existing.status, total: existing.total, currency: existing.currency },
  });
  return { deleted: true };
}

// ── Tax ───────────────────────────────────────────────────────────────────

export async function listTaxRules(workspaceId: string | null | undefined): Promise<Array<Record<string, unknown> & { isDefault: boolean }>> {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const [rules, settings] = await Promise.all([
    BillingTaxRule.find({ taskflowOrganizationId: orgOid }).sort({ code: 1 }).lean(),
    BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('defaultTaxRuleId').lean(),
  ]);
  const def = settings?.defaultTaxRuleId ? String(settings.defaultTaxRuleId) : '';
  return rules.map((r) => ({ ...r, isDefault: String(r._id) === def }));
}

/** The workspace's default tax rule, used when neither the subscription nor the account chooses one (AUT-149). */
export async function setDefaultTaxRule(workspaceId: string | null | undefined, taxRuleId: unknown, actorUserId?: string): Promise<Array<Record<string, unknown> & { isDefault: boolean }>> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  let value: mongoose.Types.ObjectId | null = null;
  if (taxRuleId) {
    const rule = mongoose.isValidObjectId(taxRuleId) ? await BillingTaxRule.findOne({ _id: taxRuleId, taskflowOrganizationId: orgOid }).lean() : null;
    if (!rule) throw new ApiError(404, 'Tax rule not found');
    if (!rule.enabled) throw new ApiError(400, 'Turn the tax rule on before making it the default');
    value = rule._id as mongoose.Types.ObjectId;
  }
  await BillingSettings.findOneAndUpdate({ taskflowOrganizationId: orgOid }, { $set: { defaultTaxRuleId: value } }, { upsert: true });
  logAudit({ userId: actorUserId, action: 'billing.settings.default_tax', resourceType: 'billing_settings', resourceId: String(orgOid), meta: { taxRuleId: value ? String(value) : null } });
  return listTaxRules(workspaceId);
}

async function assertTaxRule(orgOid: mongoose.Types.ObjectId, id: unknown) {
  if (!id) return null;
  if (!mongoose.isValidObjectId(id) || !(await BillingTaxRule.exists({ _id: id, taskflowOrganizationId: orgOid }))) throw new ApiError(400, 'Unknown tax rule');
  return new mongoose.Types.ObjectId(String(id));
}

/** Parts of a tax rule (AUT-149): each named, with a rate; together they make up the rule's rate. */
function taxComponentsFrom(input: unknown): { name: string; rate: number }[] | undefined {
  if (input === undefined) return undefined;
  if (input === null || (Array.isArray(input) && input.length === 0)) return [];
  if (!Array.isArray(input)) throw new ApiError(400, 'Tax parts must be a list');
  const parts = input.map((raw) => {
    const p = raw as Record<string, unknown>;
    const name = String(p.name ?? '').trim();
    const rate = Number(p.rate);
    if (!name) throw new ApiError(400, 'Each tax part needs a name, e.g. CGST');
    if (!Number.isFinite(rate) || rate < 0) throw new ApiError(400, `${name}: the rate must be zero or more`);
    return { name: name.slice(0, 40), rate };
  });
  if (parts.length > 5) throw new ApiError(400, 'A tax rule has at most 5 parts');
  return parts;
}

function checkComponents(rate: number, parts: { name: string; rate: number }[] | undefined) {
  if (!parts?.length) return;
  const sum = r2(parts.reduce((s, p) => s + p.rate, 0));
  if (Math.abs(sum - r2(rate)) > 0.001) throw new ApiError(400, `The parts add up to ${sum}%, but the rule's rate is ${r2(rate)}%`);
}

/** Valid-from and valid-to dates of a tax rule (AUT-267): empty means open. The end can't come before the start. */
function validityFrom(input: Record<string, unknown>, existing?: { validFrom?: Date | null; validTo?: Date | null }) {
  const out: { validFrom?: Date | null; validTo?: Date | null } = {};
  for (const k of ['validFrom', 'validTo'] as const) {
    if (input[k] === undefined) continue;
    if (input[k] === null || input[k] === '') out[k] = null;
    else {
      const d = new Date(String(input[k]));
      if (Number.isNaN(d.getTime())) throw new ApiError(400, `${k === 'validFrom' ? 'Valid from' : 'Valid to'} must be a date`);
      out[k] = d;
    }
  }
  const from = out.validFrom !== undefined ? out.validFrom : existing?.validFrom ?? null;
  const to = out.validTo !== undefined ? out.validTo : existing?.validTo ?? null;
  if (from && to && to < from) throw new ApiError(400, 'Valid to must be on or after valid from');
  return out;
}

/** Does a tax rule apply on a day? Rules with no dates always do. */
export function taxRuleAppliesOn(rule: { validFrom?: Date | null; validTo?: Date | null }, day: Date): boolean {
  return (!rule.validFrom || new Date(rule.validFrom) <= day) && (!rule.validTo || new Date(rule.validTo) >= day);
}

export async function createTaxRule(workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!input.name || !input.code) throw new ApiError(400, 'Name and code are required');
  const components = taxComponentsFrom(input.components);
  const noRate = input.rate == null || input.rate === '';
  const rate = noRate ? (components?.length ? r2(components.reduce((s, p) => s + p.rate, 0)) : NaN) : Number(input.rate);
  // The form starts with no rate (AUT-267), so a missing one is a mistake rather than 0%.
  if (!Number.isFinite(rate) || rate < 0) throw new ApiError(400, 'Enter the tax rate, e.g. 5 for 5%');
  checkComponents(rate, components);
  try {
    const doc = await BillingTaxRule.create({
      taskflowOrganizationId: toOrgOid(orgId),
      name: String(input.name).trim(),
      code: String(input.code).trim().toUpperCase(),
      rate,
      jurisdiction: input.jurisdiction,
      hsnSac: input.hsnSac,
      inclusive: Boolean(input.inclusive),
      components: components?.length ? components : undefined,
      enabled: input.enabled !== false,
      notes: input.notes,
      ...validityFrom(input),
    });
    return doc.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'Tax code already exists');
    throw err;
  }
}

export async function updateTaxRule(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>
) {
  const orgId = requireWorkspaceId(workspaceId);
  const existing = await BillingTaxRule.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
  if (!existing) throw new ApiError(404, 'Tax rule not found');
  const components = taxComponentsFrom(input.components);
  checkComponents(input.rate != null ? Number(input.rate) : existing.rate, components ?? existing.components);
  const updated = await BillingTaxRule.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: toOrgOid(orgId) },
    {
      $set: {
        ...(input.name != null ? { name: String(input.name).trim() } : {}),
        ...(input.code != null ? { code: String(input.code).trim().toUpperCase() } : {}),
        ...(input.rate != null ? { rate: Number(input.rate) } : {}),
        ...(input.jurisdiction !== undefined ? { jurisdiction: input.jurisdiction } : {}),
        ...(input.hsnSac !== undefined ? { hsnSac: input.hsnSac } : {}),
        ...(input.inclusive != null ? { inclusive: Boolean(input.inclusive) } : {}),
        ...(components !== undefined ? { components: components.length ? components : undefined } : {}),
        ...(input.enabled != null ? { enabled: Boolean(input.enabled) } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...validityFrom(input, existing),
      },
    },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(404, 'Tax rule not found');
  return updated;
}

export async function deleteTaxRule(id: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const deleted = await BillingTaxRule.findOneAndDelete({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!deleted) throw new ApiError(404, 'Tax rule not found');
  return { deleted: true };
}

// ── Time to invoice ───────────────────────────────────────────────────────

async function unbilledWorkLogFilter(issueIds: mongoose.Types.ObjectId[], from: Date, to: Date) {
  return {
    issue: { $in: issueIds },
    date: { $gte: from, $lte: to },
    // Non-billable time (internal work) never reaches an invoice.
    billable: { $ne: false },
    $or: [{ invoiceId: null }, { invoiceId: { $exists: false } }],
  };
}

export async function markWorkLogsBilled(
  orgOid: mongoose.Types.ObjectId,
  workLogIds: string[],
  invoiceId: mongoose.Types.ObjectId
) {
  const ids = workLogIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
  if (ids.length === 0) return;
  await WorkLog.updateMany({ _id: { $in: ids } }, { $set: { invoiceId, billedAt: new Date() } });
}

export async function getUnbilledWorkLogsForProject(
  workspaceId: string | null | undefined,
  projectId: string,
  from?: Date,
  to?: Date
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const project = await Project.findOne({ _id: projectId, taskflowOrganizationId: orgOid }).lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const end = to ?? new Date();
  const start = from ?? new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  const issueIds = await Issue.find({ project: project._id }).distinct('_id');
  if (issueIds.length === 0) return { from: start, to: end, logs: [] as unknown[], hours: 0 };

  const logs = await WorkLog.find(await unbilledWorkLogFilter(issueIds, start, end))
    .select('_id issue minutesSpent date description')
    .sort({ date: 1 })
    .lean();
  const hours = Math.round((logs.reduce((s, l) => s + (l.minutesSpent ?? 0), 0) / 60) * 10) / 10;
  return { from: start, to: end, logs, hours, workLogIds: logs.map((l) => String(l._id)) };
}

/** One project's unbilled time in the time-to-invoice summary. */
export type UnbilledProjectRow = {
  projectId: string;
  projectName: string;
  projectKey: string;
  accountId?: string;
  hours: number;
  /** null when the project has no hourly rate (AUT-42). */
  estimatedValue: number | null;
  rate: number | null;
  rateSource: 'contract' | 'quote' | 'default' | null;
  rateMissing: boolean;
  periodFrom: string;
  periodTo: string;
  workLogIds: string[];
};

export async function getUnbilledTimeSummary(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

  const projects = await Project.find({ taskflowOrganizationId: orgOid })
    .select('name key crmAccountId')
    .lean();
  if (projects.length === 0) {
    return { from, to, totalHours: 0, estimatedValue: 0, projectsWithoutRate: 0, hoursWithoutRate: 0, defaultRate: null, projects: [] as UnbilledProjectRow[] };
  }

  const projectIds = projects.map((p) => p._id);
  const issues = await Issue.find({ project: { $in: projectIds } }).select('_id project').lean();
  const issueToProject = new Map(issues.map((i) => [String(i._id), String(i.project)]));
  const issueIds = issues.map((i) => i._id);

  const logs =
    issueIds.length === 0
      ? []
      : await WorkLog.find(await unbilledWorkLogFilter(issueIds, from, to))
          .select('issue minutesSpent')
          .lean();

  const minutesByProject = new Map<string, number>();
  const workLogIdsByProject = new Map<string, string[]>();
  for (const log of logs) {
    const pid = issueToProject.get(String(log.issue));
    if (!pid) continue;
    minutesByProject.set(pid, (minutesByProject.get(pid) ?? 0) + (log.minutesSpent ?? 0));
    const ids = workLogIdsByProject.get(pid) ?? [];
    ids.push(String(log._id));
    workLogIdsByProject.set(pid, ids);
  }

  // No built-in rate (AUT-42): a project without a contract, quote or default rate shows as missing a rate.
  const settings = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).select('defaultHourlyRate').lean();
  const defaultRate = settings?.defaultHourlyRate != null && settings.defaultHourlyRate > 0 ? settings.defaultHourlyRate : null;
  const projectRows: UnbilledProjectRow[] = [];
  for (const p of projects) {
    const minutes = minutesByProject.get(String(p._id)) ?? 0;
    const hours = Math.round((minutes / 60) * 10) / 10;
    if (hours <= 0) continue;
    const { rate, source } = await resolveProjectHourlyRate(orgId, String(p._id));
    projectRows.push({
      projectId: String(p._id),
      projectName: p.name,
      projectKey: p.key,
      accountId: p.crmAccountId ? String(p.crmAccountId) : undefined,
      hours,
      estimatedValue: rate == null ? null : Math.round(hours * rate * 100) / 100,
      rate,
      rateSource: source,
      rateMissing: rate == null,
      periodFrom: from.toISOString(),
      periodTo: to.toISOString(),
      workLogIds: workLogIdsByProject.get(String(p._id)) ?? [],
    });
  }
  projectRows.sort((a, b) => b.hours - a.hours);

  const totalHours = Math.round(projectRows.reduce((s, p) => s + p.hours, 0) * 10) / 10;
  /** Value of the time that has a rate; hours without one are counted separately, not guessed. */
  const estimatedValue = Math.round(projectRows.reduce((s, p) => s + (p.estimatedValue ?? 0), 0) * 100) / 100;
  const missing = projectRows.filter((p) => p.rateMissing);
  const hoursWithoutRate = Math.round(missing.reduce((s, p) => s + p.hours, 0) * 10) / 10;

  return { from, to, totalHours, estimatedValue, defaultRate, projectsWithoutRate: missing.length, hoursWithoutRate, projects: projectRows };
}

export async function createInvoiceFromTime(
  workspaceId: string | null | undefined,
  input: {
    accountId: string;
    projectId: string;
    hours: number;
    rate?: number;
    taxRate?: number;
    description?: string;
    from?: string;
    to?: string;
    workLogIds?: string[];
    currency?: string;
  },
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  await assertAccount(orgOid, input.accountId);
  const project = await Project.findOne({ _id: input.projectId, taskflowOrganizationId: orgOid });
  if (!project) throw new ApiError(404, 'Project not found');

  // A rate given by the caller wins; otherwise the project's own. There is no built-in fallback (AUT-42).
  let rate: number;
  if (input.rate !== undefined && input.rate !== null && String(input.rate) !== '') {
    rate = Number(input.rate);
    if (!Number.isFinite(rate) || rate <= 0) throw new ApiError(400, 'Hourly rate must be greater than zero');
  } else {
    const resolved = await resolveProjectHourlyRate(orgId, input.projectId);
    if (resolved.rate == null) {
      throw new ApiError(
        400,
        `${project.name} has no hourly rate. Set one on its contract or accepted quote, set a default rate in billing settings, or enter the rate for this invoice.`
      );
    }
    rate = resolved.rate;
  }
  const hours = Number(input.hours);
  if (hours <= 0) throw new ApiError(400, 'Hours must be greater than zero');

  // A rate given by the caller wins; otherwise the account's or the workspace's tax rule (AUT-149).
  const chosen = input.taxRate ? { rule: null, needsReview: false } : await chooseTaxRule(orgOid, { accountId: input.accountId });
  const taxRate = input.taxRate ? Number(input.taxRate) : chosen.rule?.rate ?? 0;

  const from = input.from ? asDate(input.from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const to = input.to ? asDate(input.to) : new Date();
  const periodLabel =
    from && to
      ? await workspaceDateFormat(orgId).then((f) => `${formatDateAs(from, f)} – ${formatDateAs(to, f)}`)
      : '';

  let workLogIds = input.workLogIds ?? [];
  if (workLogIds.length === 0) {
    const summary = await getUnbilledWorkLogsForProject(orgId, input.projectId, from, to);
    workLogIds = summary.workLogIds ?? [];
  }

  const currency = await resolveBillingCurrency(orgOid, { currency: input.currency, accountId: input.accountId });
  const { lines, taxBreakdown } = await applyTaxRules(orgOid, normalizeLines([
    {
      description:
        input.description ??
        `Development services — ${project.name}${periodLabel ? ` (${periodLabel})` : ''}`,
      quantity: hours,
      unitPrice: rate,
      taxRate,
      taxRuleId: chosen.rule?._id,
      billingType: 'hourly',
      // Hours from time logs are in the hour unit (AUT-269).
      unit: 'hour',
      category: 'Backend',
      sourceType: 'time',
      sourceId: workLogIds[0] ?? String(project._id),
      periodStart: from?.toISOString(),
      periodEnd: to?.toISOString(),
    },
  ], currency), undefined, currency);
  const { subtotal, taxTotal, total } = totalsFromLines(lines, currency);
  const issueDate = new Date();

  const account = await CrmAccount.findById(input.accountId).lean();

  const doc = await BillingInvoice.create({
    taskflowOrganizationId: orgOid,
    accountId: input.accountId,
    customerOrgId: account?.customerOrgId,
    projectId: project._id,
    number: await nextInvoiceNumber(orgOid),
    status: 'draft',
    issueDate,
    ...(await termsAndDueDate(orgOid, issueDate)),
    currency,
    servicePeriodStart: from,
    servicePeriodEnd: to,
    subtotal,
    taxTotal,
    total,
    amountPaid: 0,
    lines,
    taxBreakdown,
    taxNeedsReview: chosen.needsReview || undefined,
    taxCode: chosen.rule?.code,
    createdBy: userId,
  });

  if (workLogIds.length) {
    await markWorkLogsBilled(orgOid, workLogIds, doc._id as mongoose.Types.ObjectId);
  }

  return populateInvoice(doc._id);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Email an invoice with its PDF made on the server (AUT-155) and mark it sent; includes the online payment link when one exists. */
export async function emailInvoice(
  id: string,
  workspaceId: string | null | undefined,
  input: { toEmail?: string; message?: string; pdfBase64?: string; companyName?: string },
  actorUserId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const inv = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!inv) throw new ApiError(404, 'Invoice not found');
  if (inv.status === 'void') throw new ApiError(400, 'Cannot send a void invoice');
  if (inv.status === 'draft') assertTaxReviewed(inv);
  if (inv.status === 'draft') await assertApprovedOrSubmit(orgId, 'invoice', id, actorUserId ?? (inv.createdBy ? String(inv.createdBy) : ''), 'send this invoice');
  const to = String(input.toEmail ?? '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new ApiError(400, 'A valid recipient email is required');
  const outstanding = Math.round((inv.total - (inv.amountPaid ?? 0) - (inv.amountCredited ?? 0)) * 100) / 100;
  const payLink = inv.paymentLink?.url;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px">
${input.message ? `<p style="white-space:pre-wrap">${escapeHtml(String(input.message).slice(0, 3000))}</p>` : '<p>Please find your invoice attached.</p>'}
<p><strong>Invoice ${escapeHtml(inv.number)}</strong><br>Amount due: ${escapeHtml(inv.currency)} ${formatMoney(outstanding, inv.currency)}${inv.dueDate ? `<br>Due: ${inv.dueDate.toDateString()}` : ''}</p>
${payLink ? `<p><a href="${escapeHtml(payLink)}" style="display:inline-block;padding:10px 16px;background:#4f46e5;color:#fff;border-radius:6px;text-decoration:none">Pay online</a></p>` : ''}
</div>`;
  // Every email carries the same PDF as the app and the portal, from the workspace template (AUT-155).
  const { buildInvoicePdf } = await import('./pdf/invoicePdf');
  const file = await buildInvoicePdf(orgOid, id, { sending: true });
  await sendCustomerEmail(to, `Invoice ${inv.number}${input.companyName ? ` from ${input.companyName}` : ''}`, html, [
    { filename: file.filename, content: file.pdf.toString('base64'), contentType: 'application/pdf', encoding: 'base64' },
  ], await brandOf(orgOid));
  if (inv.status === 'draft') return updateInvoice(id, orgId, { status: 'sent' }, actorUserId);
  return populateInvoice(inv._id);
}

// ── Settings ──────────────────────────────────────────────────────────────

export async function getBillingSettings(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const doc = await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  const numbering = await getInvoiceNumbering(orgOid);
  const nextExample = `${numbering.prefix}${await invoiceNumberPeriod(orgOid, numbering)}${'1'.padStart(numbering.padding, '0')}`;
  return {
    defaultHourlyRate: doc?.defaultHourlyRate ?? null,
    invoiceNumberPrefix: numbering.prefix,
    invoiceNumberPadding: numbering.padding,
    invoiceNumberYear: numbering.year,
    invoiceNumberExample: nextExample,
    defaultTaxRuleId: doc?.defaultTaxRuleId ? String(doc.defaultTaxRuleId) : null,
    defaultPaymentTermsDays: typeof doc?.defaultPaymentTermsDays === 'number' ? doc.defaultPaymentTermsDays : DEFAULT_PAYMENT_TERMS_DAYS,
    autoInvoice: autoInvoiceOn(doc?.autoInvoice),
    autoInvoiceMode: (doc?.autoInvoiceMode === 'send' ? 'send' : 'draft') as 'draft' | 'send',
    renewalNoticeDays: typeof doc?.renewalNoticeDays === 'number' ? doc.renewalNoticeDays : 30,
    /** Whether the server has switched automatic invoicing off for every workspace (BILLING_AUTO_INVOICE=false). */
    autoInvoiceBlockedByServer: process.env.BILLING_AUTO_INVOICE === 'false',
  };
}

/**
 * Whether a workspace makes subscription invoices automatically (AUT-151). Its own setting wins; a workspace that
 * never chose follows the old server switch BILLING_AUTO_INVOICE=true. BILLING_AUTO_INVOICE=false switches it off
 * for every workspace.
 */
export function autoInvoiceOn(setting: boolean | null | undefined): boolean {
  if (process.env.BILLING_AUTO_INVOICE === 'false') return false;
  if (setting === true || setting === false) return setting;
  return process.env.BILLING_AUTO_INVOICE === 'true';
}

/**
 * `defaultHourlyRate`: a positive number, or null / '' for no default (AUT-42). `defaultPaymentTermsDays`,
 * `autoInvoice` and `autoInvoiceMode` (AUT-151).
 */
export async function updateBillingSettings(workspaceId: string | null | undefined, input: Record<string, unknown>, actorUserId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = {};
  if ('defaultHourlyRate' in input) {
    const v = input.defaultHourlyRate;
    if (v === null || v === '') $set.defaultHourlyRate = null;
    else {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, 'Default hourly rate must be greater than zero, or empty for none');
      $set.defaultHourlyRate = Math.round(n * 100) / 100;
    }
  }
  if ('defaultPaymentTermsDays' in input) {
    const n = Number(input.defaultPaymentTermsDays);
    if (!Number.isInteger(n) || n < 0 || n > 365) throw new ApiError(400, 'Payment terms must be a whole number of days from 0 to 365');
    $set.defaultPaymentTermsDays = n;
  }
  if ('autoInvoice' in input) $set.autoInvoice = Boolean(input.autoInvoice);
  if ('renewalNoticeDays' in input) {
    const n = Number(input.renewalNoticeDays);
    if (!Number.isInteger(n) || n < 0 || n > 365) throw new ApiError(400, 'Renewal notices are sent 0 to 365 days ahead (0 for none)');
    $set.renewalNoticeDays = n;
  }
  if ('autoInvoiceMode' in input) {
    const mode = String(input.autoInvoiceMode);
    if (mode !== 'draft' && mode !== 'send') throw new ApiError(400, 'Automatic invoices are left as drafts or sent');
    $set.autoInvoiceMode = mode;
  }
  if (Object.keys($set).length) {
    await BillingSettings.findOneAndUpdate({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true });
    const audited = Object.keys($set).filter((k) => k !== 'defaultHourlyRate');
    if (audited.length) logAudit({ userId: actorUserId, action: 'billing.settings.updated', resourceType: 'billing_settings', resourceId: String(orgOid), meta: Object.fromEntries(audited.map((k) => [k, $set[k]])) });
  }
  return getBillingSettings(workspaceId);
}

/**
 * Invoice numbering (AUT-148). Changing it never renumbers invoices already issued; new invoices number under the new
 * format, continuing after the highest number already issued under it.
 */
export async function updateInvoiceNumbering(workspaceId: string | null | undefined, input: Record<string, unknown>, actorUserId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = {};
  if (input.invoiceNumberPrefix !== undefined) {
    const prefix = String(input.invoiceNumberPrefix ?? '').trim();
    if (!prefix || prefix.length > 20 || !/^[A-Za-z0-9/_.-]+$/.test(prefix)) {
      throw new ApiError(400, 'The prefix needs 1 to 20 letters, digits or - / _ . characters');
    }
    $set.invoiceNumberPrefix = prefix;
  }
  if (input.invoiceNumberPadding !== undefined) {
    const n = Number(input.invoiceNumberPadding);
    if (!Number.isInteger(n) || n < 1 || n > 10) throw new ApiError(400, 'Digits must be a whole number from 1 to 10');
    $set.invoiceNumberPadding = n;
  }
  if (input.invoiceNumberYear !== undefined) {
    const y = String(input.invoiceNumberYear);
    if (!['calendar', 'financial', 'none'].includes(y)) throw new ApiError(400, 'Restart numbering each calendar year, each financial year, or never');
    $set.invoiceNumberYear = y;
  }
  if (Object.keys($set).length) {
    await BillingSettings.findOneAndUpdate({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true });
    logAudit({ userId: actorUserId, action: 'billing.settings.numbering', resourceType: 'billing_settings', resourceId: String(orgOid), meta: $set });
  }
  return getBillingSettings(workspaceId);
}
