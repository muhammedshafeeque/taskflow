/**
 * AUT-167: more financial reports from the books: a cash flow statement (indirect method), profit and loss by project,
 * any statement compared with the period before or the year before, budgets per account per month with budget vs
 * actual, and CSV or PDF export of every report.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { Project } from '../projects/project.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { logAudit } from '../auditLogs/logAudit';
import { SimplePdf, textWidth, toWinAnsi, type Rgb } from '../billing/pdf/simplePdf';
import { AccountsSettings, BankAccount, JournalEntry, LedgerAccount, type AccountType } from './ledger.models';
import { LedgerBudget } from './ledgerBudget.model';
import { balances, balanceSheet, profitAndLoss, trialBalance } from './ledger.service';
import { roundMoney } from '../../shared/money';
import { baseCurrencyOf } from '../core/baseCurrency';
import { dayString, endOfDay, parseDay, startOfDay } from './ledgerPeriods';

type Ws = string | null | undefined;
const DAY = 86_400_000;
// Amounts in the base currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function range(from?: string, to?: string) {
  const end = parseDay(to, 'end') ?? endOfDay(new Date());
  const start = parseDay(from, 'start') ?? new Date(Date.UTC(end.getUTCFullYear(), 0, 1));
  if (start.getTime() > end.getTime()) throw new ApiError(400, 'The start date is after the end date');
  return { start, end };
}

// ── Cash flow statement ───────────────────────────────────────────────────

export type CashFlowGroup = 'cash' | 'operating' | 'investing' | 'financing';

/** Where an account goes when it has no group of its own: bank accounts are cash, equity is financing, the rest operating. */
export function defaultCashFlowGroup(type: AccountType, isBank: boolean): CashFlowGroup | null {
  if (type === 'income' || type === 'expense') return null;
  if (isBank) return 'cash';
  return type === 'equity' ? 'financing' : 'operating';
}

/**
 * Indirect method: the period's profit, then each balance sheet account's change turned into the cash it brought in or
 * used. More of an asset (receivables, equipment) used cash; more of a liability or equity (payables, a loan, capital)
 * brought cash in. The result is checked against the actual change in the cash accounts.
 */
export async function cashFlowStatement(ws: Ws, from?: string, to?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const { start, end } = range(from, to);
  const dayBefore = new Date(start.getTime() - 1);
  // The year-end close only moves profit into retained earnings: leave it out on both sides so profit isn't counted twice.
  const [opening, closing, pl, banks, settings] = await Promise.all([
    balances(orgOid, dayBefore, null, { excludeClosing: true }),
    balances(orgOid, end, null, { excludeClosing: true }),
    balances(orgOid, end, start, { excludeClosing: true }),
    BankAccount.find({ taskflowOrganizationId: orgOid }).select('ledgerAccountId').lean(),
    AccountsSettings.findOne({ taskflowOrganizationId: orgOid }).select('accountMap').lean(),
  ]);
  const accounts = await LedgerAccount.find({ taskflowOrganizationId: orgOid }).select('cashFlowGroup type').lean();
  const bankIds = new Set(banks.map((b) => String(b.ledgerAccountId)));
  // A lean read gives the map as a plain object.
  const map = settings?.accountMap as unknown as Record<string, unknown> | Map<string, unknown> | undefined;
  const mappedBank = map instanceof Map ? map.get('bank') : map?.bank;
  if (mappedBank) bankIds.add(String(mappedBank));
  const groupOf = new Map<string, CashFlowGroup | null>(
    accounts.map((a): [string, CashFlowGroup | null] => [
      String(a._id),
      ((a as { cashFlowGroup?: CashFlowGroup | null }).cashFlowGroup ?? null) || defaultCashFlowGroup(a.type as AccountType, bankIds.has(String(a._id))),
    ])
  );
  const openingBy = new Map(opening.rows.map((r) => [r.accountId, r.balance]));
  const R = (n: number) => round2(n, closing.baseCurrency);

  const income = R(pl.rows.filter((r) => r.type === 'income').reduce((s, r) => s + r.balance, 0));
  const expense = R(pl.rows.filter((r) => r.type === 'expense').reduce((s, r) => s + r.balance, 0));
  const netProfit = R(income - expense);

  const sections: Record<'operating' | 'investing' | 'financing', Array<{ accountId: string; code: string; name: string; amount: number }>> = { operating: [], investing: [], financing: [] };
  let cashOpening = 0;
  let cashClosing = 0;
  for (const r of closing.rows) {
    const group = groupOf.get(r.accountId);
    if (!group) continue;
    const before = openingBy.get(r.accountId) ?? 0;
    if (group === 'cash') {
      cashOpening += before;
      cashClosing += r.balance;
      continue;
    }
    const change = R(r.balance - before);
    if (!change) continue;
    const amount = r.type === 'asset' ? -change : change;
    sections[group].push({ accountId: r.accountId, code: r.code, name: r.name, amount: R(amount) });
  }
  for (const k of Object.keys(sections) as Array<keyof typeof sections>) sections[k].sort((a, b) => a.code.localeCompare(b.code));
  const total = (xs: Array<{ amount: number }>) => R(xs.reduce((s, x) => s + x.amount, 0));
  const operating = R(netProfit + total(sections.operating));
  const investing = total(sections.investing);
  const financing = total(sections.financing);
  const netChange = R(operating + investing + financing);
  const actualChange = R(cashClosing - cashOpening);
  return {
    from: dayString(start),
    to: dayString(end),
    netProfit,
    operating: { adjustments: sections.operating, total: operating },
    investing: { rows: sections.investing, total: investing },
    financing: { rows: sections.financing, total: financing },
    netChange,
    cashOpening: R(cashOpening),
    cashClosing: R(cashClosing),
    actualChange,
    // Off when an account is in the wrong group, or entries without an exchange rate are left out.
    reconciles: netChange === actualChange,
    baseCurrency: closing.baseCurrency,
    unconverted: closing.unconverted,
    warnings: closing.warnings,
  };
}

// ── Profit and loss by project ────────────────────────────────────────────

export async function profitAndLossForProject(ws: Ws, projectId: string, from?: string, to?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.Types.ObjectId.isValid(projectId)) throw new ApiError(400, 'Invalid project');
  const pid = new mongoose.Types.ObjectId(projectId);
  const { start, end } = range(from, to);
  const b = await balances(orgOid, end, start, { excludeClosing: true, projectId: pid });
  const R = (n: number) => round2(n, b.baseCurrency);
  const income = b.rows.filter((r) => r.type === 'income' && r.balance);
  const expense = b.rows.filter((r) => r.type === 'expense' && r.balance);
  const totalIncome = R(income.reduce((s, r) => s + r.balance, 0));
  const totalExpense = R(expense.reduce((s, r) => s + r.balance, 0));
  const project = await Project.findById(pid).select('name key').lean();
  return {
    project: project ? { id: projectId, name: (project as { name?: string }).name ?? '', key: (project as { key?: string }).key ?? '' } : { id: projectId, name: '', key: '' },
    from: dayString(start),
    to: dayString(end),
    income,
    expense,
    totalIncome,
    totalExpense,
    netProfit: R(totalIncome - totalExpense),
    baseCurrency: b.baseCurrency,
    unconverted: b.unconverted,
    warnings: b.warnings,
  };
}

/** Income, expenses and profit for each project with lines in the period, and what is on no project. */
export async function profitAndLossByProject(ws: Ws, from?: string, to?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const { start, end } = range(from, to);
  const ids = (await JournalEntry.distinct('lines.projectId', {
    taskflowOrganizationId: orgOid,
    status: 'posted',
    sourceType: { $ne: 'year_end_close' },
    date: { $gte: start, $lte: end },
  })) as mongoose.Types.ObjectId[];
  const projectIds = ids.filter(Boolean).slice(0, 200);
  const [all, projects] = await Promise.all([
    balances(orgOid, end, start, { excludeClosing: true }),
    Project.find({ _id: { $in: projectIds } }).select('name key').lean(),
  ]);
  const names = new Map(projects.map((p) => [String(p._id), p as { name?: string; key?: string }]));
  const R = (n: number) => round2(n, all.baseCurrency);
  const sums = (rows: Array<{ type: AccountType; balance: number }>) => {
    const income = R(rows.filter((r) => r.type === 'income').reduce((s, r) => s + r.balance, 0));
    const expense = R(rows.filter((r) => r.type === 'expense').reduce((s, r) => s + r.balance, 0));
    return { income, expense, netProfit: R(income - expense) };
  };
  const rows = [];
  for (const id of projectIds) {
    const b = await balances(orgOid, end, start, { excludeClosing: true, projectId: id });
    const s = sums(b.rows);
    if (!s.income && !s.expense) continue;
    const p = names.get(String(id));
    rows.push({ projectId: String(id), name: p?.name ?? 'Removed project', key: p?.key ?? '', ...s });
  }
  rows.sort((a, b) => b.netProfit - a.netProfit);
  const total = sums(all.rows);
  const onProjects = { income: R(rows.reduce((s, r) => s + r.income, 0)), expense: R(rows.reduce((s, r) => s + r.expense, 0)) };
  const noProject = { income: R(total.income - onProjects.income), expense: R(total.expense - onProjects.expense) };
  return {
    from: dayString(start),
    to: dayString(end),
    rows,
    noProject: { ...noProject, netProfit: R(noProject.income - noProject.expense) },
    total,
    baseCurrency: all.baseCurrency,
    unconverted: all.unconverted,
    warnings: all.warnings,
  };
}

// ── Comparisons ───────────────────────────────────────────────────────────

export type CompareWith = 'previous_period' | 'previous_year';
export type ComparableReport = 'profit-loss' | 'balance-sheet' | 'trial-balance' | 'cash-flow';

/** The period to compare with: the same length just before, or the same dates a year earlier. */
export function comparisonRange(start: Date, end: Date, mode: CompareWith): { start: Date; end: Date } {
  if (mode === 'previous_year') {
    const shift = (d: Date) => {
      const x = new Date(d);
      x.setUTCFullYear(x.getUTCFullYear() - 1);
      // 29 February a year back is 28 February.
      if (x.getUTCMonth() !== d.getUTCMonth()) x.setUTCDate(0);
      return x;
    };
    return { start: startOfDay(shift(start)), end: endOfDay(shift(end)) };
  }
  const days = Math.round((startOfDay(end).getTime() - startOfDay(start).getTime()) / DAY) + 1;
  const prevEnd = endOfDay(new Date(startOfDay(start).getTime() - DAY));
  return { start: new Date(startOfDay(prevEnd).getTime() - (days - 1) * DAY), end: prevEnd };
}

type Line = { accountId: string; code: string; name: string; type: AccountType; amount: number };

async function linesOf(ws: Ws, report: ComparableReport, start: Date, end: Date): Promise<{ lines: Line[]; totals: Record<string, number>; data: unknown }> {
  const f = dayString(start);
  const t = dayString(end);
  if (report === 'profit-loss') {
    const r = await profitAndLoss(ws, f, t);
    return { lines: [...r.income, ...r.expense].map((x) => ({ ...x, amount: x.balance })), totals: { totalIncome: r.totalIncome, totalExpense: r.totalExpense, netProfit: r.netProfit }, data: r };
  }
  if (report === 'balance-sheet') {
    const r = await balanceSheet(ws, t);
    return {
      lines: [...r.assets, ...r.liabilities, ...r.equity].map((x) => ({ ...x, amount: x.balance })),
      totals: { totalAssets: r.totalAssets, totalLiabilities: r.totalLiabilities, totalEquity: r.totalEquity, retainedEarnings: r.retainedEarnings },
      data: r,
    };
  }
  if (report === 'trial-balance') {
    const r = await trialBalance(ws, t);
    return { lines: r.rows.map((x) => ({ ...x, amount: round2(x.debit - x.credit, r.baseCurrency) })), totals: { totalDebit: r.totalDebit, totalCredit: r.totalCredit }, data: r };
  }
  const r = await cashFlowStatement(ws, f, t);
  const lines: Line[] = [
    ...r.operating.adjustments.map((x) => ({ ...x, type: 'asset' as AccountType })),
    ...r.investing.rows.map((x) => ({ ...x, type: 'asset' as AccountType })),
    ...r.financing.rows.map((x) => ({ ...x, type: 'equity' as AccountType })),
  ];
  return { lines, totals: { netProfit: r.netProfit, operating: r.operating.total, investing: r.investing.total, financing: r.financing.total, netChange: r.netChange }, data: r };
}

const change = (now: number, before: number, currency?: string | null) => ({
  change: round2(now - before, currency),
  // No percentage from nothing.
  changePercent: before ? round2(((now - before) / Math.abs(before)) * 100) : null,
});

/** Any statement next to the period before or the year before, account by account, with the change. */
export async function compareReport(ws: Ws, report: string, input: { from?: string; to?: string; compare?: string }) {
  if (!['profit-loss', 'balance-sheet', 'trial-balance', 'cash-flow'].includes(report)) throw new ApiError(400, 'Compare profit-loss, balance-sheet, trial-balance or cash-flow');
  const mode: CompareWith = input.compare === 'previous_year' ? 'previous_year' : 'previous_period';
  const end = parseDay(input.to, 'end') ?? endOfDay(new Date());
  // A balance sheet or trial balance is on one day; "the period before" is then the month before.
  const pointInTime = report === 'balance-sheet' || report === 'trial-balance';
  const start = pointInTime ? new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1)) : range(input.from, input.to).start;
  const prev = comparisonRange(start, end, mode);
  if (pointInTime && mode === 'previous_period') prev.end = endOfDay(new Date(start.getTime() - DAY));
  const [now, before] = await Promise.all([linesOf(ws, report as ComparableReport, start, end), linesOf(ws, report as ComparableReport, prev.start, prev.end)]);
  const base = await baseCurrencyOf(toOrgOid(requireWorkspaceId(ws)));
  const byId = new Map<string, { accountId: string; code: string; name: string; type: AccountType; current: number; previous: number }>();
  for (const l of now.lines) byId.set(l.accountId, { accountId: l.accountId, code: l.code, name: l.name, type: l.type, current: l.amount, previous: 0 });
  for (const l of before.lines) {
    const row = byId.get(l.accountId) ?? { accountId: l.accountId, code: l.code, name: l.name, type: l.type, current: 0, previous: 0 };
    row.previous = l.amount;
    byId.set(l.accountId, row);
  }
  const rows = [...byId.values()].sort((a, b) => a.code.localeCompare(b.code)).map((r) => ({ ...r, ...change(r.current, r.previous, base) }));
  const totals = Object.keys(now.totals).map((key) => ({ key, current: now.totals[key], previous: before.totals[key] ?? 0, ...change(now.totals[key], before.totals[key] ?? 0, base) }));
  return {
    report,
    compare: mode,
    current: { from: pointInTime ? null : dayString(start), to: dayString(end) },
    previous: { from: pointInTime ? null : dayString(prev.start), to: dayString(prev.end) },
    rows,
    totals,
  };
}

// ── Budgets ───────────────────────────────────────────────────────────────

function monthsBetween(from: string, to: string): string[] {
  if (!MONTH.test(from) || !MONTH.test(to)) throw new ApiError(400, 'Months are YYYY-MM');
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (out.length > 36) throw new ApiError(400, 'Pick at most 36 months');
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  if (!out.length) throw new ApiError(400, 'The first month is after the last');
  return out;
}

export async function listBudgets(ws: Ws, query: { from?: string; to?: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const months = monthsBetween(String(query.from ?? ''), String(query.to ?? ''));
  const rows = await LedgerBudget.find({ taskflowOrganizationId: orgOid, month: { $in: months } }).select('accountId month amount').lean();
  return { months, rows: rows.map((r) => ({ accountId: String(r.accountId), month: r.month, amount: r.amount })) };
}

/** Sets budgets: each item is one account and month; an empty amount removes that month's budget. */
export async function saveBudgets(ws: Ws, items: unknown, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const base = await baseCurrencyOf(orgOid);
  const R = (n: number) => round2(n, base);
  if (!Array.isArray(items) || !items.length) throw new ApiError(400, 'Send the budgets to save');
  if (items.length > 2000) throw new ApiError(400, 'Save at most 2000 budget cells at once');
  const ids = [...new Set(items.map((i) => String((i as { accountId?: unknown }).accountId ?? '')))];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw new ApiError(400, 'Unknown account');
  const accounts = await LedgerAccount.find({ taskflowOrganizationId: orgOid, _id: { $in: ids } }).select('type').lean();
  if (accounts.length !== ids.length) throw new ApiError(400, 'Unknown account');
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  for (const raw of items as Array<{ accountId: string; month?: unknown; amount?: unknown }>) {
    const month = String(raw.month ?? '');
    if (!MONTH.test(month)) throw new ApiError(400, 'Months are YYYY-MM');
    const filter = { taskflowOrganizationId: orgOid, accountId: new mongoose.Types.ObjectId(raw.accountId), month };
    if (raw.amount === null || raw.amount === undefined || raw.amount === '') {
      ops.push({ deleteOne: { filter } });
      continue;
    }
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new ApiError(400, 'A budget is an amount of 0 or more');
    ops.push({
      updateOne: {
        filter,
        update: { $set: { amount: R(amount), ...(userId && mongoose.Types.ObjectId.isValid(userId) ? { updatedBy: new mongoose.Types.ObjectId(userId) } : {}) } },
        upsert: true,
      },
    });
  }
  await LedgerBudget.bulkWrite(ops as never, { ordered: false });
  return { saved: ops.length };
}

/**
 * Each account with a budget or a movement in the months: budget, actual and the difference. Under budget on an
 * expense, or over on income, is good.
 */
export async function budgetVsActual(ws: Ws, query: { from?: string; to?: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const months = monthsBetween(String(query.from ?? ''), String(query.to ?? ''));
  const start = new Date(`${months[0]}-01T00:00:00.000Z`);
  const [ly, lm] = months[months.length - 1].split('-').map(Number);
  const end = new Date(Date.UTC(ly, lm, 1) - 1);
  const [budgets, actual] = await Promise.all([
    LedgerBudget.find({ taskflowOrganizationId: orgOid, month: { $in: months } }).select('accountId amount').lean(),
    balances(orgOid, end, start, { excludeClosing: true }),
  ]);
  const R = (n: number) => round2(n, actual.baseCurrency);
  const budgetBy = new Map<string, number>();
  for (const b of budgets) budgetBy.set(String(b.accountId), R((budgetBy.get(String(b.accountId)) ?? 0) + b.amount));
  const rows = actual.rows
    .filter((r) => (r.type === 'income' || r.type === 'expense') && (budgetBy.has(r.accountId) || r.balance))
    .map((r) => {
      const budget = budgetBy.get(r.accountId) ?? 0;
      const variance = R(r.balance - budget);
      return {
        accountId: r.accountId,
        code: r.code,
        name: r.name,
        type: r.type,
        budget,
        actual: r.balance,
        variance,
        variancePercent: budget ? round2((variance / budget) * 100) : null,
        favourable: r.type === 'income' ? variance >= 0 : variance <= 0,
      };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
  const sum = (type: AccountType, key: 'budget' | 'actual') => R(rows.filter((r) => r.type === type).reduce((s, r) => s + r[key], 0));
  const totals = {
    income: { budget: sum('income', 'budget'), actual: sum('income', 'actual') },
    expense: { budget: sum('expense', 'budget'), actual: sum('expense', 'actual') },
  };
  return {
    from: months[0],
    to: months[months.length - 1],
    months,
    rows,
    totals: {
      ...totals,
      netProfit: { budget: R(totals.income.budget - totals.expense.budget), actual: R(totals.income.actual - totals.expense.actual) },
    },
    baseCurrency: actual.baseCurrency,
    warnings: actual.warnings,
  };
}

// ── Export ────────────────────────────────────────────────────────────────

export type ReportTable = { title: string; period: string; currency: string; columns: string[]; rows: (string | number)[][]; numeric: boolean[] };


/** Any report as one table, the same for CSV and PDF. */
export async function reportTable(ws: Ws, report: string, q: Record<string, string | undefined>): Promise<ReportTable> {
  const period = (f?: string | null, t?: string | null) => (f ? `${f} to ${t}` : `As of ${t}`);
  if (report === 'profit-loss' && q.projectId) {
    const r = await profitAndLossForProject(ws, q.projectId, q.from, q.to);
    return {
      title: `Profit and loss: ${r.project.name || 'project'}`,
      period: period(r.from, r.to),
      currency: r.baseCurrency,
      columns: ['Code', 'Account', 'Amount'],
      numeric: [false, false, true],
      rows: [...r.income.map((x) => [x.code, x.name, x.balance]), ['', 'Total income', r.totalIncome], ...r.expense.map((x) => [x.code, x.name, x.balance]), ['', 'Total expenses', r.totalExpense], ['', 'Net profit', r.netProfit]],
    };
  }
  if (report === 'profit-loss') {
    const { start, end } = range(q.from, q.to);
    const r = await profitAndLoss(ws, dayString(start), dayString(end));
    return {
      title: 'Profit and loss',
      period: period(dayString(start), dayString(end)),
      currency: r.baseCurrency,
      columns: ['Code', 'Account', 'Amount'],
      numeric: [false, false, true],
      rows: [...r.income.map((x) => [x.code, x.name, x.balance]), ['', 'Total income', r.totalIncome], ...r.expense.map((x) => [x.code, x.name, x.balance]), ['', 'Total expenses', r.totalExpense], ['', 'Net profit', r.netProfit]],
    };
  }
  if (report === 'balance-sheet') {
    const to = dayString(parseDay(q.to, 'end') ?? new Date());
    const r = await balanceSheet(ws, to);
    return {
      title: 'Balance sheet',
      period: period(null, to),
      currency: r.baseCurrency,
      columns: ['Code', 'Account', 'Amount'],
      numeric: [false, false, true],
      rows: [
        ...r.assets.map((x) => [x.code, x.name, x.balance]),
        ['', 'Total assets', r.totalAssets],
        ...r.liabilities.map((x) => [x.code, x.name, x.balance]),
        ['', 'Total liabilities', r.totalLiabilities],
        ...r.equity.map((x) => [x.code, x.name, x.balance]),
        ['', 'Retained earnings (current)', r.retainedEarnings],
        ['', 'Total equity', r.totalEquity],
      ],
    };
  }
  if (report === 'trial-balance') {
    const to = dayString(parseDay(q.to, 'end') ?? new Date());
    const r = await trialBalance(ws, to);
    return {
      title: 'Trial balance',
      period: period(null, to),
      currency: r.baseCurrency,
      columns: ['Code', 'Account', 'Debit', 'Credit'],
      numeric: [false, false, true, true],
      rows: [...r.rows.map((x) => [x.code, x.name, x.debit, x.credit]), ['', 'Total', r.totalDebit, r.totalCredit]],
    };
  }
  if (report === 'cash-flow') {
    const r = await cashFlowStatement(ws, q.from, q.to);
    return {
      title: 'Cash flow statement',
      period: period(r.from, r.to),
      currency: r.baseCurrency,
      columns: ['Section', 'Item', 'Amount'],
      numeric: [false, false, true],
      rows: [
        ['Operating', 'Net profit', r.netProfit],
        ...r.operating.adjustments.map((x) => ['Operating', x.name, x.amount]),
        ['Operating', 'Cash from operating activities', r.operating.total],
        ...r.investing.rows.map((x) => ['Investing', x.name, x.amount]),
        ['Investing', 'Cash from investing activities', r.investing.total],
        ...r.financing.rows.map((x) => ['Financing', x.name, x.amount]),
        ['Financing', 'Cash from financing activities', r.financing.total],
        ['', 'Net change in cash', r.netChange],
        ['', 'Cash at the start', r.cashOpening],
        ['', 'Cash at the end', r.cashClosing],
      ],
    };
  }
  if (report === 'profit-loss-by-project') {
    const r = await profitAndLossByProject(ws, q.from, q.to);
    return {
      title: 'Profit and loss by project',
      period: period(r.from, r.to),
      currency: r.baseCurrency,
      columns: ['Project', 'Income', 'Expenses', 'Net profit'],
      numeric: [false, true, true, true],
      rows: [
        ...r.rows.map((x) => [x.key ? `${x.key} ${x.name}` : x.name, x.income, x.expense, x.netProfit]),
        ['No project', r.noProject.income, r.noProject.expense, r.noProject.netProfit],
        ['Total', r.total.income, r.total.expense, r.total.netProfit],
      ],
    };
  }
  if (report === 'budget-vs-actual') {
    const r = await budgetVsActual(ws, q);
    return {
      title: 'Budget vs actual',
      period: `${r.from} to ${r.to}`,
      currency: r.baseCurrency,
      columns: ['Code', 'Account', 'Budget', 'Actual', 'Variance'],
      numeric: [false, false, true, true, true],
      rows: [
        ...r.rows.map((x) => [x.code, x.name, x.budget, x.actual, x.variance]),
        ['', 'Income', r.totals.income.budget, r.totals.income.actual, round2(r.totals.income.actual - r.totals.income.budget, r.baseCurrency)],
        ['', 'Expenses', r.totals.expense.budget, r.totals.expense.actual, round2(r.totals.expense.actual - r.totals.expense.budget, r.baseCurrency)],
        ['', 'Net profit', r.totals.netProfit.budget, r.totals.netProfit.actual, round2(r.totals.netProfit.actual - r.totals.netProfit.budget, r.baseCurrency)],
      ],
    };
  }
  if (report.startsWith('compare-')) {
    const r = await compareReport(ws, report.slice('compare-'.length), q);
    const label = { 'profit-loss': 'Profit and loss', 'balance-sheet': 'Balance sheet', 'trial-balance': 'Trial balance', 'cash-flow': 'Cash flow' }[r.report] ?? r.report;
    return {
      title: `${label} compared with ${r.compare === 'previous_year' ? 'the year before' : 'the period before'}`,
      period: `${period(r.current.from, r.current.to)} and ${period(r.previous.from, r.previous.to)}`,
      currency: '',
      columns: ['Code', 'Account', 'This period', 'Before', 'Change', 'Change %'],
      numeric: [false, false, true, true, true, true],
      rows: r.rows.map((x) => [x.code, x.name, x.current, x.previous, x.change, x.changePercent ?? '']),
    };
  }
  throw new ApiError(404, 'Unknown report');
}

/** CSV with a header. Text a spreadsheet would run as a formula gets a leading apostrophe; numbers stay numbers. */
export function tableToCsv(t: ReportTable): string {
  const cell = (v: string | number) => {
    let s = String(v ?? '');
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = [[t.title], [t.period + (t.currency ? `, in ${t.currency}` : '')], [], t.columns];
  return [...head, ...t.rows].map((r) => r.map((v) => cell(v as string | number)).join(',')).join('\r\n') + '\r\n';
}

/** The same table as an A4 PDF, numbered pages, totals in bold. */
export function tableToPdf(t: ReportTable, company: string): Buffer {
  const doc = new SimplePdf();
  const margin = 40;
  const width = doc.width - margin * 2;
  const grey: Rgb = [110, 110, 110];
  // Text columns share what the number columns leave; numbers get a fixed width.
  const numW = Math.min(90, (width * 0.55) / Math.max(1, t.numeric.filter(Boolean).length));
  const textCols = t.numeric.filter((n) => !n).length || 1;
  const widths = t.numeric.map((n) => (n ? numW : (width - numW * t.numeric.filter(Boolean).length) / textCols));
  const xs: number[] = [];
  widths.reduce((x, w) => (xs.push(x), x + w), margin);
  const fit = (s: string, w: number, size: number, bold: boolean) => {
    let out = toWinAnsi(s);
    while (out.length > 1 && textWidth(out, size, bold ? 'bold' : 'regular') > w - 4) out = out.slice(0, -1);
    return out.length < toWinAnsi(s).length ? `${out.slice(0, -2)}...` : out;
  };
  const fmt = (v: string | number) => (typeof v === 'number' ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : String(v));
  const header = (first: boolean) => {
    let y = margin + 10;
    if (first) {
      if (company) doc.text(margin, y, company, { size: 10, color: grey });
      y += 18;
      doc.text(margin, y, t.title, { size: 15, font: 'bold' });
      y += 16;
      doc.text(margin, y, t.period + (t.currency ? `, in ${t.currency}` : ''), { size: 9, color: grey });
      y += 20;
    }
    t.columns.forEach((c, i) => doc.text(t.numeric[i] ? xs[i] + widths[i] : xs[i], y, c, { size: 8, font: 'bold', color: grey, align: t.numeric[i] ? 'right' : 'left' }));
    doc.line(margin, y + 4, margin + width, y + 4);
    return y + 16;
  };
  let y = header(true);
  for (const row of t.rows) {
    if (y > doc.height - margin - 20) {
      doc.addPage();
      y = header(false);
    }
    const total = row.some((v) => typeof v === 'string' && /^(Total|Net |Cash from|Cash at)/.test(v));
    row.forEach((v, i) => {
      const s = fit(fmt(v), widths[i], 9, total);
      doc.text(t.numeric[i] ? xs[i] + widths[i] : xs[i], y, s, { size: 9, font: total ? 'bold' : 'regular', align: t.numeric[i] ? 'right' : 'left' });
    });
    y += 14;
  }
  const pages = doc.pageCount;
  doc.forEachPage((i) => doc.text(doc.width - margin, doc.height - 20, `Page ${i + 1} of ${pages}`, { size: 8, color: grey, align: 'right' }));
  return doc.toBuffer({ title: t.title });
}

/** A report as a file: CSV or PDF, with the company's name on the PDF. Each export is audited. */
export async function exportReport(ws: Ws, report: string, q: Record<string, string | undefined>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const format = q.format === 'pdf' ? 'pdf' : 'csv';
  const table = await reportTable(ws, report, q);
  const slug = `${report}-${new Date().toISOString().slice(0, 10)}`;
  logAudit({ userId: userId ?? '', action: 'accounts.report.export', resourceType: 'report', meta: { report, format, rows: table.rows.length, organizationId: String(orgOid) } });
  if (format === 'csv') return { filename: `${slug}.csv`, contentType: 'text/csv; charset=utf-8', body: Buffer.from(`\uFEFF${tableToCsv(table)}`, 'utf8') };
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('companyName legalName').lean();
  const name = (company as { legalName?: string; companyName?: string } | null)?.legalName || (company as { companyName?: string } | null)?.companyName || '';
  return { filename: `${slug}.pdf`, contentType: 'application/pdf', body: tableToPdf(table, name) };
}
