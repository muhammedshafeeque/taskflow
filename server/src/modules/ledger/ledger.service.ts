import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { logAudit } from '../auditLogs/logAudit';
import { fxFor } from '../core/fx.service';
import { missingAccounts, notPosted, postingForced, tracked } from './postingIssues.service';
import { baseLines, exchangeDifference } from './ledgerFx';
import { dayString, endOfDay, firstOpenDay, fiscalYear, isClosed, parseDay, periodPresets } from './ledgerPeriods';
import {
  AccountsSettings,
  BankAccount,
  BankTransaction,
  CreditNote,
  JournalEntry,
  LedgerAccount,
  POSTING_KEYS,
  VendorBill,
  type AccountType,
  type PostingKey,
} from './ledger.models';
import { baseCurrencyOf, chosenBaseCurrencyOf } from '../core/baseCurrency';
import { roundMoney } from '../../shared/money';

// Amounts are rounded to their currency's decimal places (AUT-359): 3 for KWD, 0 for JPY. With no currency, 2.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);

/** The workspace's base currency from Core settings, or null when none is set. */
export async function baseCurrencyFor(orgOid: mongoose.Types.ObjectId): Promise<string | null> {
  return chosenBaseCurrencyOf(orgOid);
}

/**
 * The base currency and a converter to it, from Core → Exchange rates (AUT-157). With no base currency set, the books
 * keep USD as before.
 */
async function fxContext(orgOid: mongoose.Types.ObjectId) {
  const base = await baseCurrencyOf(orgOid);
  // The shared conversion service (AUT-194), loaded once for this piece of work.
  let fx: Awaited<ReturnType<typeof fxFor>> | null = null;
  const rate = async (currency: string | undefined, on: Date): Promise<number | null> => {
    const c = String(currency || base).toUpperCase();
    if (c === base) return 1;
    fx ??= await fxFor(orgOid, { base });
    return fx.rate(c, on);
  };
  return { base, rate };
}

/** Fill in base amounts for posted entries that have none yet in the current base currency, where a rate is now known. */
async function ensureBaseAmounts(orgOid: mongoose.Types.ObjectId, fx: Awaited<ReturnType<typeof fxContext>>) {
  const todo = await JournalEntry.find({ taskflowOrganizationId: orgOid, status: 'posted', baseCurrency: { $ne: fx.base } })
    .select('date requestedDate currency lines')
    .limit(20_000)
    .lean();
  const ops: Array<{ updateOne: { filter: { _id: unknown }; update: { $set: Record<string, string | number> } } }> = [];
  for (const e of todo) {
    const rate = await fx.rate(e.currency, e.requestedDate ?? e.date);
    if (rate === null) continue;
    const $set: Record<string, string | number> = { baseCurrency: fx.base, exchangeRate: rate };
    baseLines(e.lines, rate, fx.base).forEach((b, i) => {
      $set[`lines.${i}.baseDebit`] = b.baseDebit;
      $set[`lines.${i}.baseCredit`] = b.baseCredit;
    });
    ops.push({ updateOne: { filter: { _id: e._id }, update: { $set } } });
  }
  for (let i = 0; i < ops.length; i += 500) await JournalEntry.bulkWrite(ops.slice(i, i + 500) as never);
}
const oid = (id: string) => new mongoose.Types.ObjectId(id);
type Ws = string | null | undefined;

// ── Settings ─────────────────────────────────────────────────────────────

export async function getAccountsSettings(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const doc = await AccountsSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  const toObj = (m: unknown) => (m instanceof Map ? Object.fromEntries(m) : ((m as Record<string, unknown>) ?? {}));
  return {
    accountMap: Object.fromEntries(Object.entries(toObj(doc?.accountMap)).map(([k, v]) => [k, String(v)])) as Partial<Record<PostingKey, string>>,
    expenseCategoryAccounts: Object.fromEntries(Object.entries(toObj(doc?.expenseCategoryAccounts)).map(([k, v]) => [k, String(v)])) as Record<string, string>,
    expenseCategories: doc?.expenseCategories ?? ['payroll', 'software', 'hardware', 'infrastructure', 'travel', 'marketing', 'office', 'professional_services', 'other'],
    fiscalYearStartMonth: doc?.fiscalYearStartMonth ?? 4,
    autoPost: doc?.autoPost ?? true,
    /** Base currency of the books, from Core settings (AUT-157). */
    baseCurrency: await baseCurrencyOf(orgOid),
    /** Books closed through this day (YYYY-MM-DD), or null when no period is closed (AUT-159). */
    booksClosedThrough: doc?.booksClosedThrough ? dayString(doc.booksClosedThrough) : null,
    billNumberPrefix: doc?.billNumberPrefix ?? 'BILL-',
    creditNotePrefix: doc?.creditNotePrefix ?? 'CN-',
    journalNumberPrefix: doc?.journalNumberPrefix ?? 'JE-',
    postingKeys: POSTING_KEYS,
  };
}

export async function updateAccountsSettings(ws: Ws, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const $set: Record<string, unknown> = {};
  const validAccountIds = new Set((await LedgerAccount.find({ taskflowOrganizationId: orgOid }).distinct('_id')).map(String));
  if (input.accountMap && typeof input.accountMap === 'object') {
    for (const [k, v] of Object.entries(input.accountMap as Record<string, unknown>)) {
      if (!(POSTING_KEYS as readonly string[]).includes(k)) continue;
      if (v && !validAccountIds.has(String(v))) throw new ApiError(400, `Unknown account for ${k}`);
      $set[`accountMap.${k}`] = v ? oid(String(v)) : undefined;
    }
  }
  if (input.expenseCategoryAccounts && typeof input.expenseCategoryAccounts === 'object') {
    for (const [k, v] of Object.entries(input.expenseCategoryAccounts as Record<string, unknown>)) {
      if (v && !validAccountIds.has(String(v))) throw new ApiError(400, `Unknown account for category ${k}`);
      $set[`expenseCategoryAccounts.${k.replace(/[.$]/g, '_')}`] = v ? oid(String(v)) : undefined;
    }
  }
  if (Array.isArray(input.expenseCategories)) {
    const cats = [...new Set(input.expenseCategories.map((c) => String(c).trim().toLowerCase().replace(/\s+/g, '_')).filter(Boolean))].slice(0, 50);
    if (!cats.length) throw new ApiError(400, 'Keep at least one expense category');
    $set.expenseCategories = cats;
  }
  if (input.fiscalYearStartMonth !== undefined) $set.fiscalYearStartMonth = Math.min(12, Math.max(1, Number(input.fiscalYearStartMonth) || 1));
  if (typeof input.autoPost === 'boolean') $set.autoPost = input.autoPost;
  for (const k of ['billNumberPrefix', 'creditNotePrefix'] as const) if (typeof input[k] === 'string') $set[k] = (input[k] as string).slice(0, 12);
  if (input.journalNumberPrefix !== undefined) {
    const prefix = String(input.journalNumberPrefix ?? '').trim();
    if (!prefix || prefix.length > 12 || !/^[A-Za-z0-9/_.-]+$/.test(prefix)) {
      throw new ApiError(400, 'The journal number prefix needs 1 to 12 letters, digits or - / _ . characters');
    }
    $set.journalNumberPrefix = prefix;
  }
  await AccountsSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true });
  return getAccountsSettings(String(orgOid));
}

// ── Period lock and year-end close (AUT-159) ─────────────────────────────

/** The day the books are closed through, or null. */
export async function closedThrough(orgOid: mongoose.Types.ObjectId): Promise<Date | null> {
  const doc = await AccountsSettings.findOne({ taskflowOrganizationId: orgOid }).select('booksClosedThrough').lean();
  return doc?.booksClosedThrough ? endOfDay(new Date(doc.booksClosedThrough)) : null;
}

/**
 * Close the books through a day, or reopen them (an earlier day, or none). Needs the period close permission (checked
 * by the route). Reopening needs a reason. Every move is audited.
 */
export async function setPeriodLock(ws: Ws, input: { closedThrough?: unknown; reason?: unknown }, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const current = await closedThrough(orgOid);
  const next = input.closedThrough === null || input.closedThrough === '' ? null : parseDay(input.closedThrough, 'end');
  if (input.closedThrough !== null && input.closedThrough !== '' && !next) throw new ApiError(400, 'Give the date the books are closed through as YYYY-MM-DD');
  if (next && next.getTime() > endOfDay(new Date()).getTime()) throw new ApiError(400, 'The books can only be closed through today or an earlier day');
  const reason = String(input.reason ?? '').trim().slice(0, 500);
  const reopening = Boolean(current) && (!next || next.getTime() < current!.getTime());
  if (reopening && reason.length < 3) throw new ApiError(400, 'Give a reason for reopening a closed period');
  if ((current?.getTime() ?? null) === (next?.getTime() ?? null)) return getAccountsSettings(String(orgOid));
  await AccountsSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: { booksClosedThrough: next ? new Date(dayString(next)) : null } }, { upsert: true });
  logAudit({
    userId,
    action: reopening ? 'accounts.period.reopen' : 'accounts.period.close',
    resourceType: 'accounts_settings',
    resourceId: String(orgOid),
    meta: { from: current ? dayString(current) : null, to: next ? dayString(next) : null, ...(reason ? { reason } : {}) },
  });
  return getAccountsSettings(String(orgOid));
}

/** Report periods (this and last financial year, quarters, months) from the financial-year setting. */
export async function reportPeriods(ws: Ws) {
  const s = await getAccountsSettings(requireWorkspaceId(ws));
  return { fiscalYearStartMonth: s.fiscalYearStartMonth, presets: periodPresets(new Date(), s.fiscalYearStartMonth) };
}

/**
 * Year-end close: one entry dated the last day of the financial year that moves every income and expense balance for
 * the year into retained earnings. Running it again replaces the earlier closing entry, unless that year is locked.
 */
export async function yearEndClose(ws: Ws, input: { startYear?: unknown }, userId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const s = await getAccountsSettings(orgId);
  const startYear = Math.round(Number(input.startYear));
  if (!Number.isFinite(startYear) || startYear < 1990 || startYear > 2200) throw new ApiError(400, 'Choose the financial year to close');
  const fy = fiscalYear(startYear, s.fiscalYearStartMonth);
  if (fy.to.getTime() > Date.now()) throw new ApiError(400, `${fy.label} hasn't ended yet. It ends on ${dayString(fy.to)}`);
  const retained = s.accountMap.retainedEarnings;
  if (!retained) throw new ApiError(400, 'Choose a retained earnings account in Books settings first');
  const lock = await closedThrough(orgOid);
  const existing = await JournalEntry.findOne({ taskflowOrganizationId: orgOid, sourceType: 'year_end_close', sourceId: fy.label, status: 'posted' }).lean();
  if (existing && isClosed(existing.date, lock)) {
    throw new ApiError(409, `${fy.label} is already closed and its books are locked. Reopen the period to close the year again`);
  }
  const year = await balances(orgOid, fy.to, fy.from, { excludeClosing: true });
  // The closing entry is in the base currency; entries that can't be converted yet would be left behind (AUT-157).
  const stuck = year.unconverted.filter((u) => u.rows.some((r) => r.type === 'income' || r.type === 'expense'));
  if (stuck.length) throw new ApiError(400, `Add exchange rates first. ${year.warnings[0] ?? ''}`.trim());
  const rows = year.rows.filter((r) => (r.type === 'income' || r.type === 'expense') && r.balance);
  if (!rows.length) throw new ApiError(400, `${fy.label} has no income or expenses to close`);
  const lines: LineInput[] = [];
  let profit = 0;
  for (const r of rows) {
    // Bring each account to zero: income has a credit balance (debit it), expenses a debit balance (credit them).
    const amount = Math.abs(r.balance);
    const debitIt = (r.type === 'income') === r.balance > 0;
    lines.push({ accountId: r.accountId, ...(debitIt ? { debit: amount } : { credit: amount }), description: `Close ${r.code} ${r.name}` });
    profit += r.type === 'income' ? r.balance : -r.balance;
  }
  profit = round2(profit, await baseCurrencyOf(orgOid));
  if (profit) lines.push({ accountId: retained, ...(profit > 0 ? { credit: profit } : { debit: -profit }), description: profit > 0 ? 'Profit for the year' : 'Loss for the year' });
  if (existing) {
    await JournalEntry.updateOne({ _id: existing._id }, { $set: { status: 'void', voidReason: 'Replaced by a new year-end close', voidedAt: new Date(), voidedBy: oid(userId) } });
  }
  const entry = await createJournal(
    orgId,
    {
      date: new Date(Date.UTC(fy.to.getUTCFullYear(), fy.to.getUTCMonth(), fy.to.getUTCDate(), 23, 59, 59)),
      memo: `Year-end close ${fy.label}`,
      lines,
      sourceType: 'year_end_close',
      sourceId: fy.label,
      allowClosedPeriod: true,
    },
    userId
  );
  logAudit({ userId, action: 'accounts.year_end_close', resourceType: 'journal_entry', resourceId: String(entry?._id ?? ''), meta: { year: fy.label, profit, replaced: existing ? String(existing.number) : undefined } });
  return { year: fy.label, from: dayString(fy.from), to: dayString(fy.to), profit, entry };
}

// ── Chart of accounts ────────────────────────────────────────────────────

export async function listAccounts(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return LedgerAccount.find({ taskflowOrganizationId: orgOid }).sort({ code: 1 }).lean();
}

export async function saveAccount(ws: Ws, input: Record<string, unknown>, id?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const data: Record<string, unknown> = {};
  for (const k of ['code', 'name', 'description'] as const) if (typeof input[k] === 'string') data[k] = (input[k] as string).trim().slice(0, k === 'description' ? 500 : 80);
  if (['asset', 'liability', 'equity', 'income', 'expense'].includes(String(input.type))) data.type = input.type;
  if (typeof input.active === 'boolean') data.active = input.active;
  if (input.cashFlowGroup !== undefined) {
    const g = input.cashFlowGroup === '' ? null : input.cashFlowGroup;
    if (g !== null && !['cash', 'operating', 'investing', 'financing'].includes(String(g))) throw new ApiError(400, 'Cash flow group must be cash, operating, investing or financing');
    data.cashFlowGroup = g;
  }
  if (input.parentId !== undefined) data.parentId = input.parentId ? oid(String(input.parentId)) : undefined;
  try {
    if (id) {
      const doc = await LedgerAccount.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, { $set: data }, { new: true }).lean();
      if (!doc) throw new ApiError(404, 'Account not found');
      return doc;
    }
    if (!data.code || !data.name || !data.type) throw new ApiError(400, 'code, name and type are required');
    return (await LedgerAccount.create({ ...data, taskflowOrganizationId: orgOid })).toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'An account with that code already exists');
    throw err;
  }
}

/**
 * Optional starter chart (only when the chart is empty). Everything it creates
 * is ordinary data the company can rename, renumber or delete.
 */
export async function applyStarterChart(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (await LedgerAccount.exists({ taskflowOrganizationId: orgOid })) throw new ApiError(409, 'Chart of accounts already has accounts');
  const starter: Array<[string, string, AccountType, PostingKey?]> = [
    ['1000', 'Bank', 'asset', 'bank'],
    ['1100', 'Accounts receivable', 'asset', 'receivable'],
    ['1200', 'Input tax recoverable', 'asset', 'inputTax'],
    ['1300', 'Tax withheld by customers', 'asset', 'taxWithheld'],
    ['1400', 'Employee advances and loans', 'asset', 'employeeAdvances'],
    ['2000', 'Accounts payable', 'liability', 'payable'],
    ['2100', 'Tax payable', 'liability', 'taxPayable'],
    ['2200', 'Employee reimbursements payable', 'liability', 'employeeReimbursements'],
    ['2300', 'Payroll deductions payable', 'liability', 'payrollDeductions'],
    ['2310', 'Statutory contributions payable', 'liability', 'statutoryPayable'],
    ['3000', 'Owner equity', 'equity'],
    ['3100', 'Retained earnings', 'equity', 'retainedEarnings'],
    ['4000', 'Revenue', 'income', 'revenue'],
    ['4100', 'Interest income', 'income', 'interestIncome'],
    ['4900', 'Exchange gains and losses', 'income', 'fxGainLoss'],
    ['5000', 'Salaries & wages', 'expense', 'salaryExpense'],
    ['5010', 'Employer contributions', 'expense', 'employerContributionExpense'],
    ['5100', 'General expenses', 'expense', 'expenseDefault'],
    ['5200', 'Bank and payment fees', 'expense', 'paymentFees'],
  ];
  const map: Record<string, mongoose.Types.ObjectId> = {};
  for (const [code, name, type, key] of starter) {
    const a = await LedgerAccount.create({ taskflowOrganizationId: orgOid, code, name, type });
    if (key) map[`accountMap.${key}`] = a._id as mongoose.Types.ObjectId;
  }
  await AccountsSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: map }, { upsert: true });
  return listAccounts(String(orgOid));
}

// ── Journals ─────────────────────────────────────────────────────────────

type LineInput = { accountId: string | mongoose.Types.ObjectId; debit?: number; credit?: number; description?: string; projectId?: unknown };

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The next journal number, from an atomic per-workspace counter under the prefix set in Accounts settings (AUT-160),
 * so postings made at the same moment never share a number. The first time a prefix is used the counter starts after
 * the highest number already issued under it.
 */
export async function nextJournalNumber(orgOid: mongoose.Types.ObjectId): Promise<string> {
  const settings = await AccountsSettings.findOne({ taskflowOrganizationId: orgOid }).select('journalNumberPrefix').lean();
  const prefix = settings?.journalNumberPrefix || 'JE-';
  const scope = `journal:${prefix}`;
  const { BillingNumberCounter } = await import('../billing/models/billingNumberCounter.model');

  if (!(await BillingNumberCounter.exists({ taskflowOrganizationId: orgOid, scope }))) {
    const existing = await JournalEntry.find({ taskflowOrganizationId: orgOid, number: new RegExp(`^${escapeRegex(prefix)}\\d+$`) })
      .select('number')
      .lean();
    const highest = existing.reduce((m, e) => Math.max(m, Number(e.number.slice(prefix.length)) || 0), 0);
    try {
      await BillingNumberCounter.updateOne({ taskflowOrganizationId: orgOid, scope }, { $max: { seq: highest } }, { upsert: true });
    } catch (err) {
      // Another posting started the same counter at the same moment.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  const counter = await BillingNumberCounter.findOneAndUpdate({ taskflowOrganizationId: orgOid, scope }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return `${prefix}${String(counter!.seq).padStart(5, '0')}`;
}

/** True when a duplicate-key error is about the journal number rather than the source (which means already posted). */
function isNumberClash(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string };
  if (e.code !== 11000) return false;
  if (e.keyPattern) return 'number' in e.keyPattern;
  return /number_1/.test(String(e.message ?? ''));
}

export function validateLines(lines: LineInput[], currency?: string | null) {
  if (lines.length < 2) throw new ApiError(400, 'A journal entry needs at least two lines');
  const R = (n: number) => round2(n, currency);
  let dr = 0;
  let cr = 0;
  for (const l of lines) {
    const d = R(Number(l.debit) || 0);
    const c = R(Number(l.credit) || 0);
    if (d < 0 || c < 0 || (d > 0 && c > 0) || (d === 0 && c === 0)) throw new ApiError(400, 'Each line is either a debit or a credit');
    dr += d;
    cr += c;
  }
  if (R(dr) !== R(cr)) throw new ApiError(400, `Debits (${R(dr)}) must equal credits (${R(cr)})`);
}

export type JournalInput = {
  date?: unknown;
  memo?: string;
  currency?: string;
  lines: LineInput[];
  sourceType?: string;
  sourceId?: string;
  /** Only the year-end close may post on a day the books are closed through (AUT-159). */
  allowClosedPeriod?: boolean;
};

/**
 * Every posting goes through here. On a day the books are closed through (AUT-159), a manual entry is refused and an
 * automatic one moves to the next open day, with a note of the date it asked for.
 */
export async function createJournal(ws: Ws, input: JournalInput, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const lines = (input.lines ?? []).filter((l) => (Number(l.debit) || 0) !== 0 || (Number(l.credit) || 0) !== 0);
  // Base-currency amounts at the rate on the day the posting is for (AUT-157). A manual entry is in the base currency unless it says otherwise.
  const fx = await fxContext(orgOid);
  const currency = String(input.currency || fx.base).toUpperCase();
  validateLines(lines, currency);
  const ids = [...new Set(lines.map((l) => String(l.accountId)))];
  const found = await LedgerAccount.countDocuments({ taskflowOrganizationId: orgOid, _id: { $in: ids } });
  if (found !== ids.length) throw new ApiError(400, 'Unknown account in journal lines');
  let date = input.date ? new Date(String(input.date)) : new Date();
  if (Number.isNaN(date.getTime())) throw new ApiError(400, 'Invalid date');
  const sourceType = input.sourceType ?? 'manual';
  let memo = String(input.memo ?? '').slice(0, 300) || 'Journal entry';
  let requestedDate: Date | undefined;
  const lock = input.allowClosedPeriod ? null : await closedThrough(orgOid);
  if (lock && isClosed(date, lock)) {
    if (sourceType === 'manual') {
      throw new ApiError(400, `The books are closed through ${dayString(lock)}. Date this entry after that, or ask someone who can close periods to reopen it`);
    }
    requestedDate = date;
    date = firstOpenDay(lock);
    memo = `${memo} (dated ${dayString(requestedDate)}, in a closed period, so posted on ${dayString(date)})`.slice(0, 400);
  }
  const rate = await fx.rate(currency, requestedDate ?? date);
  const bl = rate === null ? null : baseLines(lines, rate, fx.base);
  // A number taken by hand-made data or an old duplicate is stepped past; a clash on the source means already posted.
  for (let attempt = 0; ; attempt++) {
    try {
      return (
        await JournalEntry.create({
          taskflowOrganizationId: orgOid,
          number: await nextJournalNumber(orgOid),
          date,
          ...(requestedDate ? { requestedDate } : {}),
          memo,
          currency,
          ...(bl ? { baseCurrency: fx.base, exchangeRate: rate } : {}),
          lines: lines.map((l, i) => ({
            accountId: oid(String(l.accountId)),
            debit: round2(Number(l.debit) || 0, currency),
            credit: round2(Number(l.credit) || 0, currency),
            ...(bl ? bl[i] : {}),
            description: l.description,
            projectId: l.projectId && mongoose.Types.ObjectId.isValid(String(l.projectId)) ? oid(String(l.projectId)) : undefined,
          })),
          sourceType,
          sourceId: input.sourceId,
          createdBy: userId && mongoose.Types.ObjectId.isValid(userId) ? oid(userId) : undefined,
        })
      ).toObject();
    } catch (err) {
      if (isNumberClash(err) && attempt < 50) continue;
      if ((err as { code?: number }).code === 11000) return null; // already posted
      throw err;
    }
  }
}

/** What made an automatic entry, as people see it, so they know where to void it (AUT-158). */
const SOURCE_LABELS: Record<string, string> = {
  invoice: 'invoice',
  payment: 'invoice payment',
  payment_refund: 'customer refund',
  credit_note: 'credit note',
  expense: 'expense claim',
  expense_payment: 'expense payment',
  bill: 'vendor bill',
  bill_payment: 'bill payment',
  payroll: 'payroll run',
  loan_payout: 'employee advance or loan',
  loan_recovery: 'payroll run',
  settlement: 'full and final settlement',
  bank: 'bank statement line',
  year_end_close: 'year-end close',
  // AUT-168: changed on the opening balances screen, and voided from the repeating journal.
  opening_balance: 'opening balances',
  recurring_journal: 'repeating journal',
  accrual_reversal: 'repeating journal',
  // AUT-212: fixed assets.
  depreciation: 'depreciation run',
  asset_disposal: 'asset disposal',
};

type EntryDoc = { _id: unknown; number: string; date: Date; memo: string; currency?: string; lines: Array<{ accountId: unknown; debit?: number; credit?: number; description?: string; projectId?: unknown }> };

/** The same entry with debits and credits swapped. */
function reversingLines(entry: EntryDoc): LineInput[] {
  return entry.lines.map((l) => ({
    accountId: String(l.accountId),
    debit: Number(l.credit) || 0,
    credit: Number(l.debit) || 0,
    description: l.description,
    projectId: l.projectId,
  }));
}

/**
 * A statement line matched to an entry that is voided or reversed is no longer reconciled (AUT-163): it is opened
 * again, with the reason, so the reconciliation never counts money the books took back.
 */
export async function unreconcileLinesFor(orgOid: mongoose.Types.ObjectId, entryId: unknown, number: string, reason: string) {
  const res = await BankTransaction.updateMany(
    { taskflowOrganizationId: orgOid, $or: [{ matchedEntryId: entryId }, { matchedEntryIds: entryId }] },
    {
      $unset: { matchedEntryId: 1, matchedEntryIds: 1, reconciledAt: 1, reconciledBy: 1 },
      $set: { unreconciledReason: `${number} was voided: ${reason}`.slice(0, 500), unreconciledAt: new Date() },
    }
  );
  return res.modifiedCount;
}

/** Post the reversing entry for `entry`, dated `on` (moved to the next open day when that is closed), and mark the original. */
async function reverseEntry(orgOid: mongoose.Types.ObjectId, entry: EntryDoc, on: Date, reason: string, userId?: string) {
  const reversal = await createJournal(
    String(orgOid),
    {
      date: on.getTime() < entry.date.getTime() ? entry.date : on,
      memo: `Reversal of ${entry.number}: ${reason}`,
      currency: entry.currency,
      lines: reversingLines(entry),
      sourceType: 'reversal',
      sourceId: String(entry._id),
    },
    userId
  );
  if (!reversal) throw new ApiError(409, `${entry.number} has already been reversed`);
  await JournalEntry.updateOne({ _id: reversal._id }, { $set: { reversesEntryId: entry._id } });
  await JournalEntry.updateOne(
    { _id: entry._id },
    { $set: { reversedById: reversal._id, voidReason: reason, voidedAt: new Date(), ...(userId && mongoose.isValidObjectId(userId) ? { voidedBy: oid(userId) } : {}) } }
  );
  await unreconcileLinesFor(orgOid, entry._id, entry.number, reason);
  return reversal;
}

/**
 * Reverse every posted entry of a source on a date (AUT-150): a payment reversed because the cheque bounced keeps its
 * original entry as history and gets a reversing entry, linked both ways, on the next open day if `on` is closed.
 */
export async function reverseSourceEntries(orgId: string, sourceType: string, sourceId: string, on: Date, reason: string, userId?: string) {
  const orgOid = toOrgOid(orgId);
  const entries = await JournalEntry.find({ taskflowOrganizationId: orgOid, sourceType, sourceId, status: 'posted', reversedById: { $exists: false } }).lean();
  const reversals: Awaited<ReturnType<typeof reverseEntry>>[] = [];
  for (const entry of entries) reversals.push(await reverseEntry(orgOid, entry as unknown as EntryDoc, on, reason, userId));
  return reversals;
}

/**
 * Void a manual journal entry (AUT-158). It needs a reason and is never changed in place: a reversing entry is posted,
 * dated today or the date given, or the next open day when that is in a closed period, so earlier periods keep their
 * figures. Entries posted from an invoice, payment, bill, payroll and so on can only be voided from that document,
 * so the books and the document never disagree. A second void is refused. Every void is audited.
 */
export async function voidJournal(ws: Ws, id: string, input: { reason?: unknown; date?: unknown } = {}, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Journal entry not found');
  const entry = await JournalEntry.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!entry) throw new ApiError(404, 'Journal entry not found');
  if (entry.status === 'void' || entry.reversedById) throw new ApiError(409, `${entry.number} has already been voided`);
  if (entry.sourceType === 'reversal') throw new ApiError(400, `${entry.number} reverses another entry. Post a new manual entry if it needs correcting`);
  if (entry.sourceType !== 'manual') {
    const label = SOURCE_LABELS[entry.sourceType] ?? entry.sourceType.replace(/_/g, ' ');
    throw new ApiError(400, `${entry.number} was posted automatically from its ${label}. Void or correct the ${label} itself, and its entries follow`);
  }
  const reason = String(input.reason ?? '').trim().slice(0, 500);
  if (reason.length < 3) throw new ApiError(400, 'Give a reason for voiding this entry');
  if (await BankTransaction.exists({ taskflowOrganizationId: orgOid, $or: [{ matchedEntryId: entry._id }, { matchedEntryIds: entry._id }] })) {
    throw new ApiError(400, `${entry.number} is matched to a bank statement line. Unmatch the line first`);
  }
  const on = parseDay(input.date, 'start') ?? new Date();
  const reversal = await reverseEntry(orgOid, entry as unknown as EntryDoc, on, reason, userId);
  logAudit({
    userId,
    action: 'accounts.journal.void',
    resourceType: 'journal_entry',
    resourceId: String(entry._id),
    meta: { number: entry.number, reason, reversal: reversal.number, reversalDate: dayString(reversal.date) },
  });
  return JournalEntry.findById(entry._id).populate('reversedById', 'number date').lean();
}

/**
 * The entries of a document that was voided (an invoice, a bill): voided in place while their date is open, or reversed
 * on the next open day when it is in a closed period (AUT-158, AUT-159). Each is audited with the reason.
 */
export async function voidSourceEntries(orgId: string, sourceType: string, sourceId: string, reason: string, userId?: string) {
  const orgOid = toOrgOid(orgId);
  const lock = await closedThrough(orgOid);
  const entries = await JournalEntry.find({ taskflowOrganizationId: orgOid, sourceType, sourceId, status: 'posted', reversedById: { $exists: false } }).lean();
  for (const entry of entries) {
    let reversal: { number: string } | null = null;
    if (isClosed(entry.date, lock)) {
      // On the first open day, as the doc comment says: the closed period keeps its figures, and the entry is gone from
      // the first day it could be changed.
      reversal = await reverseEntry(orgOid, entry as unknown as EntryDoc, firstOpenDay(lock!), reason, userId);
    } else {
      await JournalEntry.updateOne(
        { _id: entry._id, status: 'posted' },
        { $set: { status: 'void', voidReason: reason, voidedAt: new Date(), ...(userId && mongoose.isValidObjectId(userId) ? { voidedBy: oid(userId) } : {}) } }
      );
      await unreconcileLinesFor(orgOid, entry._id, entry.number, reason);
    }
    logAudit({ userId, action: 'accounts.journal.void', resourceType: 'journal_entry', resourceId: String(entry._id), meta: { number: entry.number, reason, source: sourceType, ...(reversal ? { reversal: reversal.number } : {}) } });
  }
  return entries.length;
}

export async function listJournals(ws: Ws, query: { from?: string; to?: string; accountId?: string; sourceType?: string; page?: number }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.from || query.to) filter.date = { ...(query.from ? { $gte: new Date(query.from) } : {}), ...(query.to ? { $lte: new Date(query.to) } : {}) };
  if (query.accountId) filter['lines.accountId'] = oid(query.accountId);
  if (query.sourceType) filter.sourceType = query.sourceType;
  const page = Math.max(1, Number(query.page) || 1);
  const [data, total] = await Promise.all([
    JournalEntry.find(filter)
      .sort({ date: -1, createdAt: -1 })
      .skip((page - 1) * 50)
      .limit(50)
      .populate('lines.accountId', 'code name')
      .populate('reversedById', 'number date')
      .populate('reversesEntryId', 'number date')
      .lean(),
    JournalEntry.countDocuments(filter),
  ]);
  return { data, total, page };
}

// ── Automatic posting ────────────────────────────────────────────────────

async function postingContext(orgId: string) {
  const settings = await getAccountsSettings(orgId);
  // "Post now" on a document that was not posted goes ahead even while automatic posting is off (AUT-164).
  const s = postingForced() ? { ...settings, autoPost: true } : settings;
  const acct = (k: PostingKey) => s.accountMap[k];
  /** Stops the posting with the reason, so it is listed as not posted, when automatic posting is off or an account is missing. */
  const need = (...keys: PostingKey[]) => {
    if (!s.autoPost) notPosted('Automatic posting is off in Accounts settings');
    const missing = keys.filter((k) => !acct(k));
    if (missing.length) notPosted(missingAccounts(missing));
  };
  return { s, acct, need };
}

type PostedEntry = Awaited<ReturnType<typeof createJournal>>;

/**
 * Realised exchange difference (AUT-157). A payment, credit note or bill payment in a foreign currency takes the
 * receivable or payable off at the rate on its own day, while the document put it there at the document's rate. The
 * difference goes to the exchange gains and losses account in one base-currency entry, so the receivable or payable
 * is cleared in the base currency too. Nothing is posted when the documents are in the base currency, when either
 * rate is missing or when no exchange account is chosen in Books settings.
 */
export async function postExchangeDifference(
  orgId: string,
  settlement: PostedEntry,
  doc: { sourceType: string; sourceId: string },
  control: string,
  controlSide: 'debit' | 'credit',
  label: string
) {
  if (!settlement?.baseCurrency || !settlement.exchangeRate || settlement.currency === settlement.baseCurrency) return null;
  const { acct } = await postingContext(orgId);
  const fxAccount = acct('fxGainLoss');
  if (!fxAccount) return null;
  const docEntry = await JournalEntry.findOne({ taskflowOrganizationId: toOrgOid(orgId), sourceType: doc.sourceType, sourceId: doc.sourceId, status: 'posted', baseCurrency: settlement.baseCurrency })
    .select('exchangeRate currency')
    .lean();
  if (!docEntry?.exchangeRate || docEntry.currency !== settlement.currency) return null;
  const line = settlement.lines.find((l) => String(l.accountId) === String(control) && (controlSide === 'credit' ? l.credit > 0 : l.debit > 0));
  if (!line) return null;
  const amount = controlSide === 'credit' ? line.credit : line.debit;
  const settledBase = Number(controlSide === 'credit' ? line.baseCredit : line.baseDebit) || 0;
  const diff = exchangeDifference(controlSide, settledBase, round2(amount * docEntry.exchangeRate, settlement.baseCurrency), settlement.baseCurrency);
  if (!diff) return null;
  const controlLine = { accountId: control, [diff.controlAdjustment]: diff.amount, description: label };
  const fxLine = { accountId: fxAccount, [diff.controlAdjustment === 'debit' ? 'credit' : 'debit']: diff.amount, description: diff.gain ? 'Exchange gain' : 'Exchange loss' };
  return createJournal(orgId, {
    date: settlement.date,
    memo: `Exchange difference: ${label}`,
    currency: settlement.baseCurrency,
    lines: [controlLine, fxLine],
    sourceType: 'fx_realised',
    sourceId: String(settlement._id),
  });
}

/** Invoice sent: DR receivable / CR revenue (+ CR tax payable). */
export async function postInvoice(orgId: string, invoiceId: string) {
  return tracked(orgId, { sourceType: 'invoice', sourceId: String(invoiceId), poster: 'invoice', args: [String(invoiceId)] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  const inv = await BillingInvoice.findById(invoiceId).lean();
  // An opening balance item is already in the opening entry (AUT-317).
  if (!inv || inv.status === 'draft' || inv.status === 'void' || inv.openingBalance) return null;
  const R = (n: number) => round2(n, inv.currency);
  doc.label = `Invoice ${inv.number}`;
  need('receivable', 'revenue');
  const tax = R(inv.taxTotal ?? 0);
  const net = R((inv.total ?? 0) - tax);
  const lines: LineInput[] = [{ accountId: acct('receivable')!, debit: inv.total, description: `Invoice ${inv.number}` }];
  if (net) lines.push({ accountId: acct('revenue')!, credit: net, projectId: inv.projectId });
  // Tax parts (e.g. CGST and SGST) are posted as their own lines when they add up to the tax (AUT-149).
  const parts = (inv.taxBreakdown ?? []).filter((p) => p.amount > 0);
  const partsAddUp = parts.length > 1 && Math.abs(R(parts.reduce((t, p) => t + p.amount, 0)) - tax) < 0.005;
  if (tax && acct('taxPayable') && partsAddUp) {
    for (const p of parts) lines.push({ accountId: acct('taxPayable')!, credit: R(p.amount), description: `${p.name} ${p.rate}%` });
  } else if (tax && acct('taxPayable')) lines.push({ accountId: acct('taxPayable')!, credit: tax });
  else if (tax) lines[1] = { accountId: acct('revenue')!, credit: inv.total, projectId: inv.projectId };
  return createJournal(orgId, { date: inv.issueDate, memo: `Invoice ${inv.number}`, currency: inv.currency, lines, sourceType: 'invoice', sourceId: String(inv._id) });
  });
}

/** Where a payment landed: a given bank account and day (a matched bank line, AUT-117), else the default bank today. */
export type PaidVia = { bank?: unknown; date?: Date };

/** Customer payment: DR bank / CR receivable. */
export async function postPayment(orgId: string, invoiceId: string, amount: number, ref: string, via: PaidVia = {}) {
  return tracked(orgId, { sourceType: 'payment', sourceId: ref, poster: 'payment', args: [invoiceId, amount, ref, via] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  if (!(amount > 0)) return null;
  const inv = await BillingInvoice.findById(invoiceId).select('number currency').lean();
  doc.label = `Payment for invoice ${inv?.number ?? ''}`.trim();
  need(...(via.bank ? [] : (['bank'] as const)), 'receivable');
  const bank = via.bank ?? acct('bank');
  const entry = await createJournal(orgId, {
    ...(via.date ? { date: via.date } : {}),
    memo: `Payment for invoice ${inv?.number ?? ''}`,
    currency: inv?.currency,
    lines: [
      { accountId: bank as never, debit: amount },
      { accountId: acct('receivable')!, credit: amount },
    ],
    sourceType: 'payment',
    sourceId: ref,
  });
  await postExchangeDifference(orgId, entry, { sourceType: 'invoice', sourceId: invoiceId }, acct('receivable')!, 'credit', `payment for invoice ${inv?.number ?? ''}`);
  return entry;
  });
}

/** Expense approved: DR expense account / CR payable (or employee reimbursements). */
export async function postExpense(orgId: string, expenseId: string) {
  return tracked(orgId, { sourceType: 'expense', sourceId: String(expenseId), poster: 'expense', args: [String(expenseId)] }, async (doc) => {
  const { s, acct, need } = await postingContext(orgId);
  const exp = await AccountExpense.findById(expenseId).lean();
  // A voided claim posts nothing (AUT-162).
  if (!exp || exp.status === 'void') return null;
  doc.label = `Expense ${exp.reference}`;
  const expenseAcct = s.expenseCategoryAccounts[exp.category] ?? acct('expenseDefault');
  need(...(s.expenseCategoryAccounts[exp.category] ? [] : (['expenseDefault'] as const)), exp.reimbursable ? 'employeeReimbursements' : 'payable');
  const credit = exp.reimbursable ? acct('employeeReimbursements') : acct('payable');
  return createJournal(orgId, {
    date: exp.expenseDate,
    memo: `Expense ${exp.reference} — ${exp.description}`,
    currency: exp.currency,
    lines: [
      { accountId: expenseAcct!, debit: exp.amount, projectId: exp.projectId },
      { accountId: credit!, credit: exp.amount },
    ],
    sourceType: 'expense',
    sourceId: String(exp._id),
  });
  });
}

/** Expense paid out: DR payable/reimbursements / CR bank. */
export async function postExpensePayment(orgId: string, expenseId: string) {
  return tracked(orgId, { sourceType: 'expense_payment', sourceId: String(expenseId), poster: 'expense_payment', args: [String(expenseId)] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  const exp = await AccountExpense.findById(expenseId).lean();
  if (!exp || exp.status === 'void') return null;
  doc.label = `Paid expense ${exp.reference}`;
  need('bank', exp.reimbursable ? 'employeeReimbursements' : 'payable');
  const debit = exp.reimbursable ? acct('employeeReimbursements')! : acct('payable')!;
  const entry = await createJournal(orgId, {
    date: exp.paidDate ?? new Date(),
    memo: `Paid expense ${exp.reference}`,
    currency: exp.currency,
    lines: [
      { accountId: debit, debit: exp.amount },
      { accountId: acct('bank')!, credit: exp.amount },
    ],
    sourceType: 'expense_payment',
    sourceId: String(exp._id),
  });
  await postExchangeDifference(orgId, entry, { sourceType: 'expense', sourceId: String(exp._id) }, debit, 'debit', `paid expense ${exp.reference}`);
  return entry;
  });
}

/** Vendor bill approved: DR expense lines (+ input tax) / CR payable. */
export async function postBill(orgId: string, billId: string) {
  return tracked(orgId, { sourceType: 'bill', sourceId: String(billId), poster: 'bill', args: [String(billId)] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  const bill = await VendorBill.findById(billId).lean();
  if (!bill || bill.status === 'void' || bill.status === 'draft' || bill.status === 'pending_approval' || bill.openingBalance) return null;
  const R = (n: number) => round2(n, bill.currency);
  doc.label = `Bill ${bill.number}`;
  need('payable', ...(bill.lines.some((l) => !l.accountId) ? (['expenseDefault'] as const) : []));
  const lines: LineInput[] = [];
  for (const l of bill.lines) {
    const a = l.accountId ? String(l.accountId) : acct('expenseDefault')!;
    lines.push({ accountId: a, debit: R(l.amount - (l.amount * (l.taxRate ?? 0)) / (100 + (l.taxRate ?? 0))), projectId: bill.projectId, description: l.description });
  }
  const netSum = R(lines.reduce((x, l) => x + (Number(l.debit) || 0), 0));
  const tax = R(bill.total - netSum);
  if (tax > 0) {
    if (acct('inputTax')) lines.push({ accountId: acct('inputTax')!, debit: tax });
    else lines[0] = { ...lines[0], debit: R((Number(lines[0].debit) || 0) + tax) };
  }
  lines.push({ accountId: acct('payable')!, credit: bill.total });
  return createJournal(orgId, { date: bill.billDate, memo: `Bill ${bill.number}`, currency: bill.currency, lines, sourceType: 'bill', sourceId: String(bill._id) });
  });
}

/** Bill paid (AUT-166: on its own day, from its bank): DR payable, DR fees / CR bank (what left it, fees included). */
export async function postBillPayment(orgId: string, billId: string, amount: number, ref: string, via: PaidVia = {}, fees = 0) {
  return tracked(orgId, { sourceType: 'bill_payment', sourceId: ref, poster: 'bill_payment', args: [String(billId), amount, ref, via, fees] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  if (!(amount > 0)) return null;
  const bill = await VendorBill.findById(billId).select('number currency').lean();
  const R = (n: number) => round2(n, bill?.currency);
  doc.label = `Payment of bill ${bill?.number ?? ''}`.trim();
  need(...(via.bank ? [] : (['bank'] as const)), 'payable');
  if (fees > 0 && !acct('paymentFees') && !acct('expenseDefault')) notPosted(missingAccounts(['paymentFees']));
  const bank = via.bank ?? acct('bank');
  const entry = await createJournal(orgId, {
    ...(via.date ? { date: via.date } : {}),
    memo: `Payment of bill ${bill?.number ?? ''}`,
    currency: bill?.currency,
    lines: [
      { accountId: acct('payable')!, debit: amount },
      ...(fees > 0 ? [{ accountId: (acct('paymentFees') ?? acct('expenseDefault'))!, debit: fees, description: 'Bank fees' }] : []),
      { accountId: bank as never, credit: R(amount + fees) },
    ],
    sourceType: 'bill_payment',
    sourceId: ref,
  });
  await postExchangeDifference(orgId, entry, { sourceType: 'bill', sourceId: billId }, acct('payable')!, 'debit', `payment of bill ${bill?.number ?? ''}`);
  return entry;
  });
}

/** Payroll paid: DR salaries (gross) / CR bank (net) / CR deductions payable. */
export async function postPayroll(orgId: string, run: { _id: unknown; period: string; totals: { gross: number; deductions: number; net: number } }, currency: string) {
  return tracked(orgId, { sourceType: 'payroll', sourceId: String(run._id), poster: 'payroll', args: [run, currency], label: `Payroll ${run.period} ${currency}` }, async () => {
  const { acct, need } = await postingContext(orgId);
  need('salaryExpense', 'bank', ...(run.totals.deductions > 0 ? (['payrollDeductions'] as const) : []));
  const lines: LineInput[] = [
    { accountId: acct('salaryExpense')!, debit: run.totals.gross },
    { accountId: acct('bank')!, credit: run.totals.net },
  ];
  if (run.totals.deductions > 0) lines.push({ accountId: acct('payrollDeductions')!, credit: run.totals.deductions });
  return createJournal(orgId, { memo: `Payroll ${run.period}`, currency, lines, sourceType: 'payroll', sourceId: String(run._id) });
  });
}

/**
 * Employer statutory contributions for a paid payroll run (AUT-59): DR employer contribution expense / CR what is owed,
 * per rule to the rule's own payable account when it has one, else the statutory payable account.
 */
export async function postPayrollEmployerContributions(
  orgId: string,
  run: { sourceId: string; period: string; lines: Array<{ ruleId: string; code: string; amount: number }> },
  currency: string
) {
  const R = (n: number) => round2(n, currency);
  return tracked(orgId, { sourceType: 'payroll', sourceId: run.sourceId, poster: 'payroll_employer', args: [run, currency], label: `Payroll ${run.period}: employer contributions` }, async () => {
  const { acct, need } = await postingContext(orgId);
  const total = R(run.lines.reduce((t, l) => t + l.amount, 0));
  if (total <= 0) return null;
  need('employerContributionExpense');
  const { HrmsStatutoryRule } = await import('../hrms/models/hrmsStatutoryRule.model');
  const rules = await HrmsStatutoryRule.find({ _id: { $in: run.lines.map((l) => l.ruleId) } }).select('payableAccountId').lean();
  const payableOf = new Map(rules.map((r) => [String(r._id), r.payableAccountId ? String(r.payableAccountId) : null]));
  const credits = new Map<string, { amount: number; codes: string[] }>();
  for (const l of run.lines) {
    const account = payableOf.get(l.ruleId) ?? (acct('statutoryPayable') ? String(acct('statutoryPayable')) : null);
    if (!account) notPosted(`${missingAccounts(['statutoryPayable'])}, or give the ${l.code} rule its own payable account`);
    const c = credits.get(account) ?? { amount: 0, codes: [] };
    c.amount = R(c.amount + l.amount);
    c.codes.push(l.code);
    credits.set(account, c);
  }
  const lines: LineInput[] = [
    { accountId: acct('employerContributionExpense')!, debit: total, description: `Employer contributions ${run.period}` },
    ...[...credits].map(([accountId, c]) => ({ accountId, credit: c.amount, description: c.codes.join(', ') })),
  ];
  return createJournal(orgId, { memo: `Payroll ${run.period}: employer contributions`, currency, lines, sourceType: 'payroll', sourceId: run.sourceId });
  });
}

/** An advance or loan paid to an employee (AUT-187): DR employee advances / CR bank, on the day it was paid. */
export async function postLoanPayout(orgId: string, loanId: string) {
  return tracked(orgId, { sourceType: 'loan_payout', sourceId: String(loanId), poster: 'loan_payout', args: [String(loanId)] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  const { HrmsLoan } = await import('../hrms/models/hrmsLoan.model');
  const loan = await HrmsLoan.findById(loanId).lean();
  if (!loan?.payout) return null;
  doc.label = `${loan.kind === 'loan' ? 'Loan' : 'Advance'} ${loan.number}`;
  need('employeeAdvances', 'bank');
  return createJournal(orgId, {
    date: loan.payout.paidOn,
    memo: `${doc.label} paid out`,
    currency: loan.currency,
    lines: [
      { accountId: acct('employeeAdvances')!, debit: loan.amount },
      { accountId: acct('bank')!, credit: loan.amount },
    ],
    sourceType: 'loan_payout',
    sourceId: String(loan._id),
  });
  });
}

/**
 * Advances and loans a paid payroll run took back (AUT-187). The run's own entry credits all deductions to payroll
 * deductions payable; this moves the recovered part to the employee advances it repays, and the interest to income:
 * DR payroll deductions / CR employee advances (amount) / CR interest income (interest).
 */
export async function postLoanRecovery(orgId: string, run: { sourceId: string; period: string; principal: number; interest: number }, currency: string) {
  const R = (n: number) => round2(n, currency);
  return tracked(orgId, { sourceType: 'loan_recovery', sourceId: run.sourceId, poster: 'loan_recovery', args: [run, currency], label: `Payroll ${run.period}: advance and loan recovery` }, async () => {
  const { acct, need } = await postingContext(orgId);
  const total = R(run.principal + run.interest);
  if (total <= 0) return null;
  need('payrollDeductions', 'employeeAdvances', ...(run.interest > 0 ? (['interestIncome'] as const) : []));
  const lines: LineInput[] = [
    { accountId: acct('payrollDeductions')!, debit: total, description: `Advances and loans recovered ${run.period}` },
    { accountId: acct('employeeAdvances')!, credit: R(run.principal) },
  ];
  if (run.interest > 0) lines.push({ accountId: acct('interestIncome')!, credit: R(run.interest), description: 'Interest on employee loans' });
  return createJournal(orgId, { memo: `Payroll ${run.period}: advances and loans recovered`, currency, lines, sourceType: 'loan_recovery', sourceId: run.sourceId });
  });
}

/**
 * A leaver's full and final settlement paid (AUT-182). Pay items (encashment, gratuity, commission, overtime, added
 * earnings) are salary expense; approved expense claims clear employee reimbursements. Advances and loans recovered
 * credit employee advances, statutory deductions credit payroll deductions, and notice and asset recoveries reduce
 * salary expense. The net is paid from the bank, or, when the person owes more than is due, kept as an employee advance.
 */
export async function postSettlement(orgId: string, settlementId: string) {
  return tracked(orgId, { sourceType: 'settlement', sourceId: String(settlementId), poster: 'settlement', args: [String(settlementId)] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  const { HrmsSettlement } = await import('../hrms/models/hrmsSettlement.model');
  const st = await HrmsSettlement.findById(settlementId).lean();
  if (!st || st.status !== 'paid') return null;
  const R = (n: number) => round2(n, st.currency);
  doc.label = `Final settlement ${st.number}`;
  const counted = st.lines.filter((l) => !l.waived && l.amount > 0);
  const sum = (f: (l: (typeof counted)[number]) => boolean) => R(counted.filter(f).reduce((t, l) => t + l.amount, 0));
  const pay = sum((l) => l.kind === 'earning' && l.source !== 'expense');
  const claims = sum((l) => l.kind === 'earning' && l.source === 'expense');
  const loans = sum((l) => l.kind === 'deduction' && l.source === 'loan');
  const statutory = sum((l) => l.kind === 'deduction' && l.source === 'statutory');
  const recoveries = sum((l) => l.kind === 'deduction' && l.source !== 'loan' && l.source !== 'statutory');
  const net = R(pay + claims - loans - statutory - recoveries);
  need(
    'salaryExpense',
    ...(net > 0 ? (['bank'] as const) : []),
    ...(claims > 0 ? (['employeeReimbursements'] as const) : []),
    ...(loans > 0 || net < 0 ? (['employeeAdvances'] as const) : []),
    ...(statutory > 0 ? (['payrollDeductions'] as const) : [])
  );
  const lines: LineInput[] = [];
  if (pay > 0) lines.push({ accountId: acct('salaryExpense')!, debit: pay, description: 'Settlement pay' });
  if (claims > 0) lines.push({ accountId: acct('employeeReimbursements')!, debit: claims, description: 'Expense claims paid' });
  if (net < 0) lines.push({ accountId: acct('employeeAdvances')!, debit: -net, description: 'Still owed by the employee' });
  if (loans > 0) lines.push({ accountId: acct('employeeAdvances')!, credit: loans, description: 'Advances and loans recovered' });
  if (statutory > 0) lines.push({ accountId: acct('payrollDeductions')!, credit: statutory, description: 'Statutory deductions' });
  if (recoveries > 0) lines.push({ accountId: acct('salaryExpense')!, credit: recoveries, description: 'Notice and other recoveries' });
  if (net > 0) lines.push({ accountId: acct('bank')!, credit: net });
  if (!lines.length) return null;
  return createJournal(orgId, { date: st.payment?.paidOn ?? new Date(), memo: `Final settlement ${st.number}`, currency: st.currency, lines, sourceType: 'settlement', sourceId: String(st._id) });
  });
}

export async function postCreditNote(orgId: string, cnId: string) {
  return tracked(orgId, { sourceType: 'credit_note', sourceId: String(cnId), poster: 'credit_note', args: [String(cnId)] }, async (doc) => {
  const { acct, need } = await postingContext(orgId);
  const cn = await CreditNote.findById(cnId).lean();
  if (!cn) return null;
  const R = (n: number) => round2(n, cn.currency);
  doc.label = `Credit note ${cn.number}`;
  need('receivable', 'revenue');
  const tax = R(cn.taxAmount ?? 0);
  const lines: LineInput[] = [{ accountId: acct('revenue')!, debit: R(cn.amount - (acct('taxPayable') ? tax : 0)) }];
  if (tax && acct('taxPayable')) lines.push({ accountId: acct('taxPayable')!, debit: tax });
  lines.push({ accountId: acct('receivable')!, credit: cn.amount });
  const entry = await createJournal(orgId, { date: cn.date, memo: `Credit note ${cn.number}`, currency: cn.currency, lines, sourceType: 'credit_note', sourceId: String(cn._id) });
  await postExchangeDifference(orgId, entry, { sourceType: 'invoice', sourceId: String(cn.invoiceId) }, acct('receivable')!, 'credit', `credit note ${cn.number}`);
  return entry;
  });
}

/**
 * Unrealised exchange differences on a day (AUT-157): what is still owed on foreign-currency invoices and bills, and
 * what is held in foreign-currency bank accounts, is valued again at that day's rate. The difference from what the
 * books hold goes to the exchange gains and losses account in one base-currency entry dated that day, and is reversed
 * the next day, so payments later settle against the documents' own rates. Run once per day; refused on a closed day.
 */
export async function revalueForeignBalances(ws: Ws, input: { asOf?: unknown }, userId?: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const asOf = parseDay(input.asOf ?? new Date(), 'end');
  if (!asOf) throw new ApiError(400, 'Give the day to revalue on as YYYY-MM-DD');
  if (asOf.getTime() > endOfDay(new Date()).getTime()) throw new ApiError(400, 'Revalue on today or an earlier day');
  const day = dayString(asOf);
  if (isClosed(asOf, await closedThrough(orgOid))) throw new ApiError(400, `The books are closed through that day, so ${day} can't be revalued`);
  const { acct } = await postingContext(orgId);
  const fxAccount = acct('fxGainLoss');
  if (!fxAccount) throw new ApiError(400, 'Choose an exchange gains and losses account in Books settings first');
  if (await JournalEntry.exists({ taskflowOrganizationId: orgOid, sourceType: 'fx_revaluation', sourceId: day, status: 'posted' })) {
    throw new ApiError(409, `Foreign balances were already revalued on ${day}`);
  }
  const fx = await fxContext(orgOid);
  const B = (n: number) => round2(n, fx.base);
  await ensureBaseAmounts(orgOid, fx);
  type Item = { kind: 'invoice' | 'bill' | 'bank'; reference: string; currency: string; open: number; bookedRate: number; rate: number; booked: number; now: number; difference: number; account: string };
  const items: Item[] = [];
  const missing = new Set<string>();
  const docRate = async (sourceType: string, id: string) =>
    (await JournalEntry.findOne({ taskflowOrganizationId: orgOid, sourceType, sourceId: id, status: 'posted', baseCurrency: fx.base }).select('exchangeRate').lean())?.exchangeRate ?? null;
  const settledBy = async (sourceType: string, id: string, controlSide: 'debit' | 'credit') => {
    const rows = await JournalEntry.find({
      taskflowOrganizationId: orgOid,
      sourceType,
      status: 'posted',
      date: { $lte: asOf },
      sourceId: { $regex: `^(${id}:|bank:[^:]+:${id}$)` },
    })
      .select('lines')
      .lean();
    // A payment credits only the receivable, and a bill payment debits only the payable, so that side is the amount settled.
    return B(rows.reduce((t, e) => t + e.lines.reduce((u, l) => u + (controlSide === 'credit' ? l.credit : l.debit), 0), 0));
  };
  const add = async (kind: Item['kind'], reference: string, currency: string, open: number, bookedRate: number, account: string) => {
    if (!(Math.abs(open) > 0.004)) return;
    const rate = await fx.rate(currency, asOf);
    if (rate === null) return void missing.add(currency);
    const booked = B(open * bookedRate);
    const now = B(open * rate);
    if (now !== booked) items.push({ kind, reference, currency, open: round2(open, currency), bookedRate, rate, booked, now, difference: B(now - booked), account });
  };

  if (acct('receivable')) {
    const invoices = await BillingInvoice.find({ taskflowOrganizationId: orgOid, status: { $in: ['sent', 'overdue', 'paid'] }, issueDate: { $lte: asOf }, currency: { $ne: fx.base } })
      .select('number currency total')
      .lean();
    for (const inv of invoices) {
      const r = await docRate('invoice', String(inv._id));
      if (r === null) continue;
      const credits = await CreditNote.find({ taskflowOrganizationId: orgOid, invoiceId: inv._id, date: { $lte: asOf } }).select('amount').lean();
      const paid = await settledBy('payment', String(inv._id), 'credit');
      await add('invoice', inv.number, inv.currency, (inv.total ?? 0) - paid - credits.reduce((t, c) => t + c.amount, 0), r, acct('receivable')!);
    }
  }
  if (acct('payable')) {
    const bills = await VendorBill.find({ taskflowOrganizationId: orgOid, status: { $in: ['approved', 'paid'] }, billDate: { $lte: asOf }, currency: { $ne: fx.base } })
      .select('number currency total')
      .lean();
    for (const bill of bills) {
      const r = await docRate('bill', String(bill._id));
      if (r === null) continue;
      await add('bill', bill.number, bill.currency, -((bill.total ?? 0) - (await settledBy('bill_payment', String(bill._id), 'debit'))), r, acct('payable')!);
    }
  }
  for (const bank of await BankAccount.find({ taskflowOrganizationId: orgOid, active: true, currency: { $ne: fx.base } }).lean()) {
    const sums = await JournalEntry.aggregate<{ amount: number; base: number }>([
      { $match: { taskflowOrganizationId: orgOid, status: 'posted', date: { $lte: asOf }, baseCurrency: fx.base, $or: [{ currency: bank.currency }, { sourceType: { $in: ['fx_revaluation', 'fx_revaluation_reversal'] } }] } },
      { $unwind: '$lines' },
      { $match: { 'lines.accountId': bank.ledgerAccountId } },
      {
        $group: {
          _id: null,
          amount: { $sum: { $cond: [{ $eq: ['$currency', bank.currency] }, { $subtract: ['$lines.debit', '$lines.credit'] }, 0] } },
          base: { $sum: { $subtract: ['$lines.baseDebit', '$lines.baseCredit'] } },
        },
      },
    ]);
    const amount = round2(sums[0]?.amount ?? 0, bank.currency);
    if (!amount) continue;
    const rate = await fx.rate(bank.currency, asOf);
    if (rate === null) {
      missing.add(bank.currency);
      continue;
    }
    const booked = B(sums[0]?.base ?? 0);
    const now = B(amount * rate);
    if (now !== booked) items.push({ kind: 'bank', reference: bank.name, currency: bank.currency, open: amount, bookedRate: amount ? Math.round((booked / amount) * 1e6) / 1e6 : 0, rate, booked, now, difference: B(now - booked), account: String(bank.ledgerAccountId) });
  }

  // One line per account: an asset (receivable, bank) worth more is a gain; a payable (held as a negative amount) worth more is a loss.
  const perAccount = new Map<string, number>();
  for (const i of items) perAccount.set(i.account, B((perAccount.get(i.account) ?? 0) + i.difference));
  const lines: LineInput[] = [];
  let net = 0;
  for (const [account, d] of perAccount) {
    if (!d) continue;
    lines.push(d > 0 ? { accountId: account, debit: d } : { accountId: account, credit: -d });
    net = B(net + d);
  }
  let entry: PostedEntry = null;
  let reversal: PostedEntry = null;
  if (lines.length) {
    if (net) lines.push(net > 0 ? { accountId: fxAccount, credit: net, description: 'Unrealised exchange gain' } : { accountId: fxAccount, debit: -net, description: 'Unrealised exchange loss' });
    const at = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate(), 23, 59, 59));
    entry = await createJournal(orgId, { date: at, memo: `Revaluation of foreign balances on ${day}`, currency: fx.base, lines, sourceType: 'fx_revaluation', sourceId: day }, userId);
    if (entry) {
      reversal = await createJournal(
        orgId,
        { date: firstOpenDay(asOf), memo: `Reversal of the revaluation on ${day}`, currency: fx.base, lines: reversingLines(entry as unknown as EntryDoc), sourceType: 'fx_revaluation_reversal', sourceId: day },
        userId
      );
    }
  }
  logAudit({ userId, action: 'accounts.fx.revalue', resourceType: 'journal_entry', resourceId: String(entry?._id ?? ''), meta: { day, net, items: items.length, missing: [...missing] } });
  return { asOf: day, baseCurrency: fx.base, net, items, missingRates: [...missing], entry, reversal };
}

/** Fire-and-forget wrapper: posting must never break the business action. */
export function autoPost(fn: () => Promise<unknown>, label: string): void {
  fn().catch((err) => console.error(`[ledger] auto-post ${label} failed:`, err));
}

// ── Reports ──────────────────────────────────────────────────────────────

/**
 * Account balances from posted entries. Report dates are whole days: `to` includes everything dated that day (AUT-159).
 * The profit and loss leaves out year-end closing entries, which would otherwise bring the year's income and expenses
 * back to zero.
 */
/** Each account's debits, credits and balance from posted entries in the base currency. `projectId`: only lines for that project (AUT-167). */
export async function balances(
  orgOid: mongoose.Types.ObjectId,
  to?: Date | null,
  from?: Date | null,
  opts: { excludeClosing?: boolean; projectId?: mongoose.Types.ObjectId | null } = {}
) {
  // Reports are in the base currency (AUT-157). Entries with no rate for their day are never added in as if they were
  // base currency: they are left out of the totals and listed apart, in their own currency, with a warning.
  const fx = await fxContext(orgOid);
  const B = (n: number) => round2(n, fx.base);
  await ensureBaseAmounts(orgOid, fx);
  const match: Record<string, unknown> = { taskflowOrganizationId: orgOid, status: 'posted' };
  if (to || from) match.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (opts.excludeClosing) match.sourceType = { $ne: 'year_end_close' };
  if (opts.projectId) match['lines.projectId'] = opts.projectId;
  const lineFilter = opts.projectId ? [{ $match: { 'lines.projectId': opts.projectId } }] : [];
  const [sums, apart] = await Promise.all([
    JournalEntry.aggregate<{ _id: mongoose.Types.ObjectId; debit: number; credit: number }>([
      { $match: { ...match, baseCurrency: fx.base } },
      { $unwind: '$lines' },
      ...lineFilter,
      { $group: { _id: '$lines.accountId', debit: { $sum: '$lines.baseDebit' }, credit: { $sum: '$lines.baseCredit' } } },
    ]),
    JournalEntry.aggregate<{ _id: { currency: string; accountId: mongoose.Types.ObjectId }; debit: number; credit: number; entries: mongoose.Types.ObjectId[] }>([
      { $match: { ...match, baseCurrency: { $ne: fx.base } } },
      { $unwind: '$lines' },
      ...lineFilter,
      { $group: { _id: { currency: '$currency', accountId: '$lines.accountId' }, debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' }, entries: { $addToSet: '$_id' } } },
    ]),
  ]);
  const accounts = await LedgerAccount.find({ taskflowOrganizationId: orgOid }).lean();
  const byId = new Map(accounts.map((a) => [String(a._id), a]));
  const rows = accounts.map((a) => {
    const r = sums.find((x) => String(x._id) === String(a._id));
    const debit = B(r?.debit ?? 0);
    const credit = B(r?.credit ?? 0);
    const natural = a.type === 'asset' || a.type === 'expense' ? debit - credit : credit - debit;
    return { accountId: String(a._id), code: a.code, name: a.name, type: a.type as AccountType, debit, credit, balance: B(natural) };
  });
  const groups = new Map<string, { currency: string; entryIds: Set<string>; rows: Array<{ accountId: string; code: string; name: string; type: AccountType; debit: number; credit: number }> }>();
  for (const g of apart) {
    const currency = String(g._id.currency || 'unknown').toUpperCase();
    const a = byId.get(String(g._id.accountId));
    const grp = groups.get(currency) ?? { currency, entryIds: new Set<string>(), rows: [] };
    g.entries.forEach((e) => grp.entryIds.add(String(e)));
    grp.rows.push({ accountId: String(g._id.accountId), code: a?.code ?? '', name: a?.name ?? 'Unknown account', type: (a?.type ?? 'asset') as AccountType, debit: B(g.debit), credit: B(g.credit) });
    groups.set(currency, grp);
  }
  const unconverted = [...groups.values()]
    .map((g) => ({ currency: g.currency, entries: g.entryIds.size, rows: g.rows.sort((x, y) => x.code.localeCompare(y.code)) }))
    .sort((x, y) => x.currency.localeCompare(y.currency));
  const warnings: string[] = [];
  if (unconverted.length) {
    const n = unconverted.reduce((t, u) => t + u.entries, 0);
    warnings.push(
      `${n} ${n === 1 ? 'entry' : 'entries'} in ${unconverted.map((u) => u.currency).join(', ')} ${n === 1 ? 'has' : 'have'} no exchange rate to ${fx.base} for ${n === 1 ? 'its date' : 'their dates'}, so ${n === 1 ? 'it is' : 'they are'} left out of these totals and shown separately in ${n === 1 ? 'its' : 'their'} own currency. Add the rates in Core, Exchange rates, with a date on or before the entries, and they are included.`
    );
  }
  const fxMapped = Boolean((await getAccountsSettings(String(orgOid))).accountMap.fxGainLoss);
  if (!fxMapped && (await JournalEntry.exists({ taskflowOrganizationId: orgOid, status: 'posted', currency: { $ne: fx.base } }))) {
    warnings.push(`Some entries are in other currencies than ${fx.base}. Choose an exchange gains and losses account in Books settings so differences in rates on payments and revaluations are posted.`);
  }
  return { rows, baseCurrency: fx.base, unconverted, warnings };
}

/** What every statement says about currency (AUT-157). */
function currencyInfo(b: Awaited<ReturnType<typeof balances>>) {
  return { baseCurrency: b.baseCurrency, unconverted: b.unconverted, warnings: b.warnings };
}

export async function trialBalance(ws: Ws, to?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const b = await balances(orgOid, parseDay(to, 'end'));
  const B = (n: number) => round2(n, b.baseCurrency);
  const rows = b.rows.filter((r) => r.debit || r.credit);
  return {
    rows,
    totalDebit: B(rows.reduce((s, r) => s + r.debit, 0)),
    totalCredit: B(rows.reduce((s, r) => s + r.credit, 0)),
    ...currencyInfo(b),
  };
}

export async function profitAndLoss(ws: Ws, from?: string, to?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const b = await balances(orgOid, parseDay(to, 'end'), parseDay(from, 'start'), { excludeClosing: true });
  const B = (n: number) => round2(n, b.baseCurrency);
  const rows = b.rows;
  const income = rows.filter((r) => r.type === 'income' && r.balance);
  const expense = rows.filter((r) => r.type === 'expense' && r.balance);
  const totalIncome = B(income.reduce((s, r) => s + r.balance, 0));
  const totalExpense = B(expense.reduce((s, r) => s + r.balance, 0));
  return { income, expense, totalIncome, totalExpense, netProfit: B(totalIncome - totalExpense), ...currencyInfo(b) };
}

export async function balanceSheet(ws: Ws, to?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const b = await balances(orgOid, parseDay(to, 'end'));
  const B = (n: number) => round2(n, b.baseCurrency);
  const rows = b.rows;
  const pick = (t: AccountType) => rows.filter((r) => r.type === t && r.balance);
  const sum = (xs: Array<{ balance: number }>) => B(xs.reduce((s, r) => s + r.balance, 0));
  const retained = B(sum(rows.filter((r) => r.type === 'income')) - sum(rows.filter((r) => r.type === 'expense')));
  const assets = pick('asset');
  const liabilities = pick('liability');
  const equity = pick('equity');
  return {
    assets,
    liabilities,
    equity,
    retainedEarnings: retained,
    totalAssets: sum(assets),
    totalLiabilities: sum(liabilities),
    totalEquity: B(sum(equity) + retained),
    balanced: B(sum(assets)) === B(sum(liabilities) + sum(equity) + retained),
    ...currencyInfo(b),
  };
}

/**
 * The net and tax of one invoice line, as the invoice itself worked them out (AUT-439). `amount` is the line's net
 * after discount; with an inclusive tax rule it is the price less the tax in it, and `tax` holds that tax. A line
 * with no rule has the rate added on top. Only very old lines without `amount` are priced again from their parts.
 */
export function invoiceLineTax(l: { quantity?: number | null; unitPrice?: number | null; discountPercent?: number | null; taxRate?: number | null; amount?: number | null; tax?: number | null }) {
  const rate = Number(l.taxRate) || 0;
  const net = typeof l.amount === 'number' && Number.isFinite(l.amount)
    ? l.amount
    : (l.quantity ?? 1) * (l.unitPrice ?? 0) * (1 - (l.discountPercent ?? 0) / 100);
  const tax = typeof l.tax === 'number' && Number.isFinite(l.tax) ? l.tax : (net * rate) / 100;
  return { rate, net, tax };
}

/** The net and tax of one bill line: a bill line's `amount` includes its tax, as postBill reads it (AUT-439). */
export function billLineTax(l: { quantity?: number | null; unitPrice?: number | null; taxRate?: number | null; amount?: number | null }) {
  const rate = Number(l.taxRate) || 0;
  if (typeof l.amount === 'number' && Number.isFinite(l.amount)) {
    const tax = (l.amount * rate) / (100 + rate);
    return { rate, net: l.amount - tax, tax };
  }
  const net = (l.quantity ?? 1) * (l.unitPrice ?? 0);
  return { rate, net, tax: (net * rate) / 100 };
}

/**
 * Output tax (sales) vs input tax (purchases) for a period, grouped by rate. Each line counts its own stored net and
 * tax, so tax-inclusive lines aren't taxed twice (AUT-439), and each document is converted to the base currency at
 * the rate on its own day, as the ledger posts it. A document with no rate to the base currency is left out and listed.
 */
export async function taxSummary(ws: Ws, from: string, to: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  // The tax summary is in the base currency, in its decimal places (AUT-359).
  const fx = await fxContext(orgOid);
  const baseCurrency = fx.base;
  const B = (n: number) => round2(n, baseCurrency);
  const range = { $gte: new Date(from), $lte: new Date(to) };
  const [invoices, bills, credits] = await Promise.all([
    BillingInvoice.find({ taskflowOrganizationId: orgOid, status: { $in: ['sent', 'paid', 'overdue'] }, issueDate: range }).select('number currency issueDate lines taxCode').lean(),
    VendorBill.find({ taskflowOrganizationId: orgOid, status: { $in: ['approved', 'paid'] }, billDate: range }).select('number currency billDate lines').lean(),
    CreditNote.find({ taskflowOrganizationId: orgOid, date: range }).select('number currency date amount taxAmount').lean(),
  ]);
  const byRate = new Map<number, { rate: number; taxableSales: number; outputTax: number; taxablePurchases: number; inputTax: number }>();
  const bucket = (rate: number) => {
    if (!byRate.has(rate)) byRate.set(rate, { rate, taxableSales: 0, outputTax: 0, taxablePurchases: 0, inputTax: 0 });
    return byRate.get(rate)!;
  };
  const unconverted: Array<{ kind: 'invoice' | 'bill' | 'credit_note'; number: string; currency: string }> = [];
  const toBase = async (kind: 'invoice' | 'bill' | 'credit_note', doc: { number?: string; currency?: string }, on: Date | undefined) => {
    const r = await fx.rate(doc.currency, on ?? new Date());
    if (r === null) unconverted.push({ kind, number: String(doc.number ?? ''), currency: String(doc.currency ?? '') });
    return r;
  };
  for (const inv of invoices) {
    const r = await toBase('invoice', inv, inv.issueDate);
    if (r === null) continue;
    for (const l of inv.lines ?? []) {
      const { rate, net, tax } = invoiceLineTax(l);
      const b = bucket(rate);
      b.taxableSales = B(b.taxableSales + net * r);
      b.outputTax = B(b.outputTax + tax * r);
    }
  }
  for (const bill of bills) {
    const r = await toBase('bill', bill, bill.billDate);
    if (r === null) continue;
    for (const l of bill.lines ?? []) {
      const { rate, net, tax } = billLineTax(l);
      const b = bucket(rate);
      b.taxablePurchases = B(b.taxablePurchases + net * r);
      b.inputTax = B(b.inputTax + tax * r);
    }
  }
  let creditTax = 0;
  for (const c of credits) {
    const r = await toBase('credit_note', c, c.date);
    if (r === null) continue;
    creditTax = B(creditTax + (c.taxAmount ?? 0) * r);
  }
  const rows = [...byRate.values()].sort((a, b) => a.rate - b.rate);
  const outputTax = B(rows.reduce((s, r) => s + r.outputTax, 0) - creditTax);
  const inputTax = B(rows.reduce((s, r) => s + r.inputTax, 0));
  return { from, to, baseCurrency, rows, creditNoteTax: creditTax, outputTax, inputTax, netPayable: B(outputTax - inputTax), unconverted };
}

// ── General ledger (AUT-165) ───────────────────────────────────────────────

/** Where each kind of automatic entry came from, as a page in the app. */
function sourceLink(sourceType: string, sourceId?: string | null): string | null {
  const id = sourceId && mongoose.isValidObjectId(sourceId) ? sourceId : null;
  switch (sourceType) {
    case 'invoice':
      return id ? `/billing/invoices/${id}` : '/billing/invoices';
    case 'payment':
    case 'payment_refund':
      return '/billing/invoices';
    case 'credit_note':
      return '/accounts/credit-notes';
    case 'bill':
    case 'bill_payment':
    case 'vendor_credit':
      return '/accounts/bills';
    case 'expense':
    case 'expense_payment':
      return '/accounts/expenses';
    case 'payroll':
      return '/hrms/payroll';
    case 'bank':
      return '/accounts/banking';
    default:
      return '/accounts/journals';
  }
}

const GL_LIMIT = 5000;

/**
 * The general ledger of one account between two days (AUT-165), from posted journal entries only, in the base
 * currency like the trial balance: the balance before the first day, each line on the account with its entry and
 * source document, a running balance, and the balance at the end. Balances are shown the account's natural way: debit
 * positive for assets and expenses, credit positive for the rest. Entries with no exchange rate for their day are left
 * out, as in the trial balance, and counted in a warning.
 */
export async function generalLedger(ws: Ws, q: { accountId?: unknown; from?: unknown; to?: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const accounts = await LedgerAccount.find({ taskflowOrganizationId: orgOid }).select('code name type').sort({ code: 1 }).lean();
  const list = accounts.map((a) => ({ _id: String(a._id), code: a.code, name: a.name, type: a.type }));
  const accountId = q.accountId ? String(q.accountId) : '';
  // This financial year unless a range is given.
  const fy = periodPresets(new Date(), (await getAccountsSettings(String(orgOid))).fiscalYearStartMonth)[0];
  const from = parseDay(q.from, 'start') ?? parseDay(fy.from, 'start')!;
  const to = parseDay(q.to, 'end') ?? endOfDay(new Date());
  const empty = { accounts: list, account: null, from: dayString(from), to: dayString(to), baseCurrency: null as string | null, opening: 0, rows: [] as GlRow[], totalDebit: 0, totalCredit: 0, closing: 0, warnings: [] as string[], truncated: false };
  if (!accountId) return empty;
  if (!mongoose.isValidObjectId(accountId)) throw new ApiError(404, 'Account not found');
  const account = accounts.find((a) => String(a._id) === accountId);
  if (!account) throw new ApiError(404, 'Account not found');
  if (from.getTime() > to.getTime()) throw new ApiError(400, 'The start day is after the end day');

  const fx = await fxContext(orgOid);
  const B = (n: number) => round2(n, fx.base);
  await ensureBaseAmounts(orgOid, fx);
  const acctOid = account._id as mongoose.Types.ObjectId;
  const debitNatural = account.type === 'asset' || account.type === 'expense';
  const natural = (debit: number, credit: number) => (debitNatural ? debit - credit : credit - debit);
  const base = { taskflowOrganizationId: orgOid, status: 'posted', baseCurrency: fx.base, 'lines.accountId': acctOid };

  const [before] = await JournalEntry.aggregate<{ debit: number; credit: number }>([
    { $match: { ...base, date: { $lt: from } } },
    { $unwind: '$lines' },
    { $match: { 'lines.accountId': acctOid } },
    { $group: { _id: null, debit: { $sum: '$lines.baseDebit' }, credit: { $sum: '$lines.baseCredit' } } },
  ]);
  const opening = B(natural(before?.debit ?? 0, before?.credit ?? 0));
  const entries = await JournalEntry.find({ ...base, date: { $gte: from, $lte: to } })
    .sort({ date: 1, number: 1, _id: 1 })
    .limit(GL_LIMIT + 1)
    .select('number date memo sourceType sourceId currency lines reversesEntryId reversedById')
    .lean();
  const truncated = entries.length > GL_LIMIT;
  let balance = opening;
  let totalDebit = 0;
  let totalCredit = 0;
  const rows: GlRow[] = [];
  for (const e of entries.slice(0, GL_LIMIT)) {
    for (const l of e.lines) {
      if (String(l.accountId) !== accountId) continue;
      const debit = B(Number(l.baseDebit) || 0);
      const credit = B(Number(l.baseCredit) || 0);
      totalDebit += debit;
      totalCredit += credit;
      balance = B(balance + natural(debit, credit));
      rows.push({
        entryId: String(e._id),
        number: e.number,
        date: dayString(e.date),
        memo: e.memo,
        description: l.description ?? null,
        sourceType: e.sourceType ?? 'manual',
        sourceId: e.sourceId ?? null,
        link: sourceLink(e.sourceType ?? 'manual', e.sourceId),
        currency: e.currency ?? fx.base,
        debit,
        credit,
        balance,
      });
    }
  }
  const warnings: string[] = [];
  const unconverted = await JournalEntry.countDocuments({ taskflowOrganizationId: orgOid, status: 'posted', baseCurrency: { $ne: fx.base }, 'lines.accountId': acctOid, date: { $lte: to } });
  if (unconverted) warnings.push(`${unconverted} ${unconverted === 1 ? 'entry has' : 'entries have'} no exchange rate to ${fx.base} for ${unconverted === 1 ? 'its date' : 'their dates'}, so ${unconverted === 1 ? 'it is' : 'they are'} left out, as in the trial balance.`);
  if (truncated) warnings.push(`Only the first ${GL_LIMIT} entries are shown. Pick a shorter range to see the rest.`);
  return {
    accounts: list,
    account: { _id: accountId, code: account.code, name: account.name, type: account.type, normal: debitNatural ? 'debit' : 'credit' },
    from: dayString(from),
    to: dayString(to),
    baseCurrency: fx.base,
    opening,
    rows,
    totalDebit: B(totalDebit),
    totalCredit: B(totalCredit),
    closing: truncated ? balance : B(opening + natural(B(totalDebit), B(totalCredit))),
    warnings,
    truncated,
  };
}

type GlRow = { entryId: string; number: string; date: string; memo: string; description: string | null; sourceType: string; sourceId: string | null; link: string | null; currency: string; debit: number; credit: number; balance: number };

const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The same general ledger as CSV. */
export async function generalLedgerCsv(ws: Ws, q: { accountId?: unknown; from?: unknown; to?: unknown }) {
  const gl = await generalLedger(ws, q);
  if (!gl.account) throw new ApiError(400, 'Choose an account');
  const head = ['Date', 'Entry', 'Memo', 'Line', 'Source', `Debit (${gl.baseCurrency})`, `Credit (${gl.baseCurrency})`, 'Balance'];
  const lines = [
    head,
    [gl.from, '', 'Opening balance', '', '', '', '', gl.opening],
    ...gl.rows.map((r) => [r.date, r.number, r.memo, r.description ?? '', r.sourceType, r.debit || '', r.credit || '', r.balance]),
    [gl.to, '', 'Closing balance', '', '', gl.totalDebit, gl.totalCredit, gl.closing],
  ];
  return {
    filename: `ledger-${gl.account.code}-${gl.from}-to-${gl.to}.csv`.replace(/[^\w.-]+/g, '_'),
    csv: lines.map((l) => l.map(csvCell).join(',')).join('\n') + '\n',
  };
}
