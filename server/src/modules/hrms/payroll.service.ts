import { roundMoney } from '../../shared/money';
import { autoPost, postPayroll } from '../ledger/ledger.service';
import { assertApprovedOrSubmit, isApprovalChainEnabled } from '../approvals/approvals.service';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { deliverPaidRun } from './payslipDelivery.service';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsAttendance } from './models/hrmsAttendance.model';
import { CommissionEntry } from '../crm/commissions/commissions';
import { calendarDay, loadWorkCalendar, lossOfPayForMonth, workingDaysBetween } from './lossOfPay';
import { loadShiftCalendar } from './shiftCalendar';
import { assertOvertimeUnchanged, holdOvertimeForRun, markOvertimePaid, overtimeEarnings } from './overtime.service';
import { HrmsStatutoryRule } from './models/hrmsStatutoryRule.model';
import { appliesTo, rulesFingerprint, statutoryLines, type Rule } from './statutory';
import { taxContextForRun } from './taxPlanning.service';
import { postPayrollEmployerContributions } from '../ledger/ledger.service';
import { guardSoon } from '../guard/guard.realtime';
import { paymentRecord } from './bankPayments.service';
import { holdAdjustmentsForRun, markAdjustmentsApplied } from './closedPeriod';
import { assertLoansUnchanged, cleanLoanPolicy, holdLoanRecoveries, loanDeductions, loanPolicy, markLoansRecovered, postLoanRecoveries } from './loans.service';
import { HrmsLoan } from './models/hrmsLoan.model';
import { DEFAULT_COMPONENTS, HrmsPayrollRun, HrmsPayrollSettings, OVERTIME_DEFAULTS, type PayComponent } from './models/hrmsPayroll.model';

const round2 = (n: number) => Math.round(n * 100) / 100;

export function isValidPeriod(period: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
}

function periodRange(period: string): { start: Date; end: Date } {
  const [y, m] = period.split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

/** Pure payslip maths so it can be unit-tested. */
export function computePayslip(input: {
  monthlyCtc: number;
  components: PayComponent[];
  workingDays: number;
  lopDays: number;
  adjustments?: Array<{ name: string; amount: number; kind: 'earning' | 'deduction' }>;
  /** Amounts are rounded to its decimal places: 3 for KWD, 0 for JPY (AUT-257). Unset: 2. */
  currency?: string | null;
}) {
  const { monthlyCtc, components, workingDays } = input;
  const round2 = (n: number) => roundMoney(n, input.currency);
  const lopDays = Math.min(Math.max(0, input.lopDays), workingDays);
  const payable = workingDays > 0 ? (workingDays - lopDays) / workingDays : 1;

  const basicComp = components.find((c) => c.kind === 'earning' && c.name.trim().toLowerCase() === 'basic');
  const basicFull = basicComp
    ? basicComp.calc === 'fixed'
      ? basicComp.value
      : basicComp.calc === 'percent_of_ctc'
        ? (monthlyCtc * basicComp.value) / 100
        : 0
    : monthlyCtc;

  const amountFor = (c: PayComponent) =>
    c.calc === 'fixed' ? c.value : c.calc === 'percent_of_ctc' ? (monthlyCtc * c.value) / 100 : (basicFull * c.value) / 100;

  const earnings = components
    .filter((c) => c.kind === 'earning')
    .map((c) => ({ name: c.name, amount: round2(amountFor(c) * payable) }));
  const deductions = components
    .filter((c) => c.kind === 'deduction')
    // Percentage deductions follow earned (pro-rated) pay; fixed ones don't.
    .map((c) => ({ name: c.name, amount: round2(c.calc === 'fixed' ? c.value : amountFor(c) * payable) }));

  // Whatever CTC isn't covered by components is paid as a balancing allowance.
  const componentEarnings = earnings.reduce((s, e) => s + e.amount, 0);
  const balance = round2(monthlyCtc * payable - componentEarnings);
  if (balance > 0) earnings.push({ name: 'Other allowance', amount: balance });

  for (const a of input.adjustments ?? []) {
    (a.kind === 'deduction' ? deductions : earnings).push({ name: a.name, amount: round2(a.amount) });
  }

  const gross = round2(earnings.reduce((s, e) => s + e.amount, 0));
  const totalDeductions = round2(deductions.reduce((s, d) => s + d.amount, 0));
  return { lopDays, earnings, deductions, gross, totalDeductions, net: round2(gross - totalDeductions) };
}

export async function getPayrollSettings(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const doc = await HrmsPayrollSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  const overtime = { ...OVERTIME_DEFAULTS, ...((doc?.overtime as Record<string, unknown> | undefined) ?? {}) };
  const loans = await loanPolicy(orgOid);
  return doc ? { ...doc, overtime, loans } : { taskflowOrganizationId: orgOid, components: DEFAULT_COMPONENTS, workingDaysPerMonth: 22, overtime, loans };
}

export async function updatePayrollSettings(
  workspaceId: string | null | undefined,
  input: { components?: PayComponent[]; workingDaysPerMonth?: number; overtime?: Record<string, unknown>; loans?: Record<string, unknown> }
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = {};
  if (input.components !== undefined) {
    if (!Array.isArray(input.components) || input.components.length > 30) throw new ApiError(400, 'Up to 30 components');
    const comps = input.components.map((c) => ({
      name: String(c.name ?? '').trim().slice(0, 60),
      kind: c.kind === 'deduction' ? 'deduction' : 'earning',
      calc: ['fixed', 'percent_of_ctc', 'percent_of_basic'].includes(c.calc) ? c.calc : 'fixed',
      value: Number(c.value),
    }));
    if (comps.some((c) => !c.name || !Number.isFinite(c.value) || c.value < 0)) throw new ApiError(400, 'Each component needs a name and a non-negative value');
    const pctOfCtc = comps.filter((c) => c.kind === 'earning' && c.calc === 'percent_of_ctc').reduce((s, c) => s + c.value, 0);
    if (pctOfCtc > 100) throw new ApiError(400, 'Earnings as % of CTC add up to more than 100%');
    $set.components = comps;
  }
  if (input.workingDaysPerMonth !== undefined) {
    const d = Number(input.workingDaysPerMonth);
    if (!Number.isInteger(d) || d < 1 || d > 31) throw new ApiError(400, 'workingDaysPerMonth must be 1–31');
    $set.workingDaysPerMonth = d;
  }
  if (input.overtime !== undefined) {
    const o = input.overtime ?? {};
    const num = (k: string, min: number, max: number, label: string) => {
      if (o[k] === undefined) return;
      const v = Number(o[k]);
      if (!Number.isFinite(v) || v < min || v > max) throw new ApiError(400, `${label} must be between ${min} and ${max}`);
      $set[`overtime.${k}`] = k === 'maxMinutesPerDay' ? Math.round(v) : round2(v);
    };
    num('rate', 0, 10, 'Overtime rate');
    num('offDayRate', 0, 10, 'Day-off overtime rate');
    num('hoursPerDay', 1, 24, 'Hours per day');
    num('maxMinutesPerDay', 15, 1440, 'Most overtime per day (minutes)');
    if (o.basis !== undefined) {
      if (o.basis !== 'salary' && o.basis !== 'hourly_cost') throw new ApiError(400, 'Overtime basis must be salary or hourly_cost');
      $set['overtime.basis'] = o.basis;
    }
    if (o.allowCompOff !== undefined) $set['overtime.allowCompOff'] = Boolean(o.allowCompOff);
  }
  // Advances and loans (AUT-187).
  if (input.loans !== undefined) Object.assign($set, cleanLoanPolicy(input.loans ?? {}));
  return HrmsPayrollSettings.findOneAndUpdate({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true, new: true }).lean();
}

/** Loss-of-pay days per employee: absences and approved unpaid leave, each date counted once (half days ½). */
async function lopDaysByEmployee(orgOid: mongoose.Types.ObjectId, period: string): Promise<Map<string, number>> {
  const { start, end } = periodRange(period);
  return lossOfPayForMonth(orgOid, start, end);
}

type SlipTotals = { currency?: string | null; gross?: number | null; totalDeductions?: number | null; net?: number | null; employerContributions?: number | null };

/** Totals for each currency, most-paid-in first. Amounts in different currencies are never added together. */
export function totalsByCurrency(payslips: SlipTotals[]) {
  const by = new Map<string, { currency: string; gross: number; deductions: number; net: number; employer: number; employees: number }>();
  for (const p of payslips) {
    const currency = p.currency || 'USD';
    const t = by.get(currency) ?? { currency, gross: 0, deductions: 0, net: 0, employer: 0, employees: 0 };
    const round2 = (n: number) => roundMoney(n, currency);
    t.employer = round2(t.employer + (p.employerContributions ?? 0));
    t.gross = round2(t.gross + (p.gross ?? 0));
    t.deductions = round2(t.deductions + (p.totalDeductions ?? 0));
    t.net = round2(t.net + (p.net ?? 0));
    t.employees += 1;
    by.set(currency, t);
  }
  return [...by.values()].sort((a, b) => b.employees - a.employees || a.currency.localeCompare(b.currency));
}

/**
 * `totals` holds the main currency only (most people paid in it), head count included, so its figures belong
 * together; `totalsByCurrency` has every currency, and everyone on the run is the sum of its head counts.
 */
function summarize(payslips: SlipTotals[]) {
  const byCurrency = totalsByCurrency(payslips);
  const main = byCurrency[0];
  return {
    totals: { currency: main?.currency, gross: main?.gross ?? 0, deductions: main?.deductions ?? 0, net: main?.net ?? 0, employer: main?.employer ?? 0, employees: main?.employees ?? 0 },
    totalsByCurrency: byCurrency,
  };
}

/**
 * Of a month's working days, how many fall outside someone's employment (before joining, after the last day),
 * scaled to the payroll's working-days basis so the payslip maths stays the same.
 */
export function daysNotEmployed(
  e: { joinedDate: Date; exitDate?: Date | null },
  month: { from: string; last: string },
  calendar: { weekendDays: number[]; holidays: Set<string>; isOff?: (day: string) => boolean },
  workingDaysBasis: number
): number {
  const daysOff = calendar.isOff ?? calendar.weekendDays;
  const first = calendarDay(e.joinedDate) > month.from ? calendarDay(e.joinedDate) : month.from;
  const last = e.exitDate && calendarDay(e.exitDate) < month.last ? calendarDay(e.exitDate) : month.last;
  const inMonth = workingDaysBetween(month.from, month.last, daysOff, calendar.holidays);
  if (inMonth === 0) return 0;
  const employed = first > last ? 0 : workingDaysBetween(first, last, daysOff, calendar.holidays);
  return round2(workingDaysBasis * (1 - employed / inMonth));
}

export async function listPayrollRuns(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  return HrmsPayrollRun.find({ taskflowOrganizationId: orgOid }).select('-payslips').sort({ period: -1 }).limit(36).lean();
}

export async function getPayrollRunById(workspaceId: string | null | undefined, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const run = await HrmsPayrollRun.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!run) throw new ApiError(404, 'Payroll run not found');
  return run;
}

/** Create (or recalculate) the draft run for a month. Finalized runs are immutable. */
export async function generatePayrollRun(workspaceId: string | null | undefined, period: string, preparedBy?: string) {
  if (!isValidPeriod(period)) throw new ApiError(400, 'Period must be YYYY-MM');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const existing = await HrmsPayrollRun.findOne({ taskflowOrganizationId: orgOid, period });
  if (existing && existing.status !== 'draft') throw new ApiError(409, `Payroll for ${period} is already ${existing.status}`);

  const settings = await getPayrollSettings(String(orgOid));
  const { start, end } = periodRange(period);
  const HALF_DAY = 12 * 3_600_000;
  const [found, lop, calendar] = await Promise.all([
    // Leavers are paid up to their last day, so they are in the run of the month they leave.
    HrmsEmployee.find({
      taskflowOrganizationId: orgOid,
      joinedDate: { $lt: new Date(end.getTime() + HALF_DAY) },
      $or: [{ exitDate: null }, { exitDate: { $gte: new Date(start.getTime() - HALF_DAY) } }],
    })
      .sort({ department: 1, name: 1 })
      .lean(),
    lopDaysByEmployee(orgOid, period),
    loadWorkCalendar(orgOid, start, end),
  ]);
  const month = { from: start.toISOString().slice(0, 10), last: new Date(end.getTime() - 86_400_000).toISOString().slice(0, 10) };
  const employees = found.filter(
    (e) =>
      calendarDay(e.joinedDate) <= month.last &&
      (!e.exitDate || calendarDay(e.exitDate) >= month.from) &&
      // Terminated without a last day: nothing to pay.
      (e.status !== 'terminated' || Boolean(e.exitDate))
  );

  // Joiners and leavers are prorated over the days their shift has them working (AUT-56).
  const shifts = await loadShiftCalendar(orgOid, employees.map((e) => e._id), start, new Date(end.getTime() - 86_400_000));

  // Approved sales commission, paid once: entries already held by this draft, or held by no run.
  const run =
    existing ?? (await HrmsPayrollRun.findOneAndUpdate({ taskflowOrganizationId: orgOid, period }, { $setOnInsert: { status: 'draft' } }, { upsert: true, new: true }));
  if (!run) throw new ApiError(500, 'Could not start the payroll run');
  const commissionsByUser = await claimCommissions(orgOid, run._id as mongoose.Types.ObjectId, employees);
  // Statutory deductions and employer contributions, from HR's rules as they are now (AUT-59).
  const allRules = (await HrmsStatutoryRule.find({ taskflowOrganizationId: orgOid }).sort({ code: 1 }).lean()) as Array<Rule & { updatedAt?: Date }>;
  const statutoryRulesHash = rulesFingerprint(allRules);
  const rules = allRules.filter((r) => r.active);
  // Income tax from each person's declaration (AUT-186), where a tax year covers this month.
  const taxBy = await taxContextForRun(orgOid, period, employees, run._id);
  // Approved overtime not yet paid (AUT-57), worked before this month ends.
  const overtimeBy = await holdOvertimeForRun(orgOid, run._id as mongoose.Types.ObjectId, employees, end);
  // Changes made to closed months since they were paid (AUT-179): recoveries and arrears.
  const closedBy = await holdAdjustmentsForRun(orgOid, run._id as mongoose.Types.ObjectId, period, employees);
  // This month's instalments of advances and loans (AUT-187).
  const loansBy = await holdLoanRecoveries(orgOid, run._id as mongoose.Types.ObjectId, period, employees);
  const loanKinds = new Map(
    (await HrmsLoan.find({ _id: { $in: [...loansBy.values()].flat().map((l) => l.loanId) } }).select('kind').lean()).map((l) => [String(l._id), l.kind] as const)
  );

  // Keep manual adjustments when recalculating a draft.
  const previous = new Map((existing?.payslips ?? []).map((p) => [String(p.employeeId), p.adjustments ?? []]));
  const payslips = employees.map((e) => {
    // In the employee's currency's decimal places (AUT-257).
    const round2 = (n: number) => roundMoney(n, e.currency);
    const monthlyCtc = round2((e.annualCtc ?? 0) / 12);
    const adjustments = (previous.get(String(e._id)) ?? []) as Array<{ name: string; amount: number; kind: 'earning' | 'deduction' }>;
    const commissions = commissionsByUser.get(String(e.userId ?? '')) ?? [];
    const overtime = overtimeBy.get(String(e._id)) ?? [];
    const loanRecoveries = loansBy.get(String(e._id)) ?? [];
    const notEmployed = daysNotEmployed(
      e,
      month,
      { weekendDays: calendar.weekendDays, holidays: calendar.holidaysAt(e.location), isOff: (day) => shifts.isOffDay(e._id, day) },
      settings.workingDaysPerMonth
    );
    const extras = [
      ...adjustments,
      ...commissions.filter((c) => c.currency === e.currency).map((c) => ({ name: c.label, amount: c.amount, kind: 'earning' as const })),
      ...overtimeEarnings(overtime),
      ...(closedBy.get(String(e._id)) ?? []).map(({ name, amount, kind }) => ({ name, amount, kind })),
      ...loanDeductions(loanRecoveries, loanKinds),
    ];
    const base = computePayslip({
      monthlyCtc,
      components: settings.components as PayComponent[],
      workingDays: settings.workingDaysPerMonth,
      lopDays: (lop.get(String(e._id)) ?? 0) + notEmployed,
      adjustments: extras,
      currency: e.currency,
    });
    // Earnings from salary components come first; one-off earnings follow them.
    const salaryLines = base.earnings.length - extras.filter((x) => x.kind !== 'deduction').length;
    const statutory = statutoryLines(rules, e, base.earnings, salaryLines);
    // The income-tax rule's amount comes from the projection: what is left of the year's tax over the months left.
    let taxProjection: ReturnType<NonNullable<ReturnType<typeof taxBy.get>>['projection']> | undefined;
    const tax = taxBy.get(String(e._id));
    const taxRule = tax ? rules.find((r) => r.code === tax.ruleCode && appliesTo(r, e)) : undefined;
    if (tax && taxRule) {
      taxProjection = tax.projection(base.gross, monthlyCtc);
      const line = { ruleId: taxRule._id, code: taxRule.code, name: taxRule.name, base: base.gross, employee: taxProjection.thisMonth, employer: 0 };
      const at = statutory.findIndex((l) => l.code === taxRule.code);
      if (at >= 0) statutory[at] = line;
      else if (line.employee > 0) statutory.push(line);
    }
    const withheld = round2(statutory.reduce((s, l) => s + l.employee, 0));
    const calc = {
      ...base,
      deductions: [...base.deductions, ...statutory.filter((l) => l.employee > 0).map((l) => ({ name: `${l.name} (${l.code})`, amount: l.employee }))],
      totalDeductions: round2(base.totalDeductions + withheld),
      net: round2(base.net - withheld),
    };
    return {
      employeeId: e._id,
      name: e.name,
      employeeCode: e.employeeCode,
      department: e.department,
      designation: e.designation,
      currency: e.currency,
      monthlyCtc,
      workingDays: settings.workingDaysPerMonth,
      adjustments,
      commissions: commissions.map((c) => ({ entryId: c.entryId, name: c.label, amount: c.amount, currency: c.currency, paid: c.currency === e.currency })),
      overtime,
      loanRecoveries,
      statutory,
      ...(taxProjection ? { taxProjection } : {}),
      employerContributions: round2(statutory.reduce((s, l) => s + l.employer, 0)),
      ...calc,
      // Loss of pay above, split so the payslip can show both.
      daysNotEmployed: Math.min(notEmployed, settings.workingDaysPerMonth),
      lopDays: Math.round(Math.max(0, calc.lopDays - notEmployed) * 100) / 100,
    };
  });

  guardSoon(run.taskflowOrganizationId, 'payroll_pay_change', 'payroll_bank_change', 'payroll_after_exit', 'payroll_net_jump');
  return HrmsPayrollRun.findOneAndUpdate(
    { _id: run._id },
    { $set: { payslips, ...summarize(payslips), statutoryRulesHash, status: 'draft', ...(preparedBy ? { preparedBy: new mongoose.Types.ObjectId(preparedBy), preparedAt: new Date() } : {}) } },
    { upsert: true, new: true }
  ).lean();
}

type ClaimedCommission = { entryId: mongoose.Types.ObjectId; amount: number; currency: string; label: string };

/**
 * Hold the approved, unpaid commission of the people in this run for this run, and let go of anything it held
 * that no longer applies. Another draft's entries are left alone, so two months can't both pay one entry.
 */
async function claimCommissions(
  orgOid: mongoose.Types.ObjectId,
  runId: mongoose.Types.ObjectId,
  employees: Array<{ userId?: unknown; currency?: string | null }>
): Promise<Map<string, ClaimedCommission[]>> {
  const userIds = employees.map((e) => e.userId).filter(Boolean) as mongoose.Types.ObjectId[];
  await CommissionEntry.updateMany(
    { taskflowOrganizationId: orgOid, payrollRunId: runId, $or: [{ status: { $ne: 'approved' } }, { userId: { $nin: userIds } }] },
    { $set: { payrollRunId: null } }
  );
  await CommissionEntry.updateMany(
    { taskflowOrganizationId: orgOid, status: 'approved', userId: { $in: userIds }, payrollRunId: null },
    { $set: { payrollRunId: runId } }
  );
  const held = await CommissionEntry.find({ taskflowOrganizationId: orgOid, payrollRunId: runId, status: 'approved' })
    .populate<{ dealId: { title?: string } | null }>('dealId', 'title')
    .sort({ createdAt: 1 })
    .lean();
  const by = new Map<string, ClaimedCommission[]>();
  for (const c of held) {
    const list = by.get(String(c.userId)) ?? [];
    list.push({ entryId: c._id as mongoose.Types.ObjectId, amount: round2(c.amount), currency: c.currency || 'USD', label: `Commission: ${c.dealId?.title ?? 'deal'}` });
    by.set(String(c.userId), list);
  }
  return by;
}

export async function setPayslipAdjustments(
  workspaceId: string | null | undefined,
  runId: string,
  employeeId: string,
  adjustments: Array<{ name: string; amount: number; kind: 'earning' | 'deduction' }>,
  preparedBy?: string
) {
  const run = await getPayrollRunById(workspaceId, runId);
  if (run.status !== 'draft') throw new ApiError(409, 'Only draft runs can be adjusted');
  if (!Array.isArray(adjustments) || adjustments.length > 20) throw new ApiError(400, 'Up to 20 adjustments');
  const clean = adjustments.map((a) => ({
    name: String(a.name ?? '').trim().slice(0, 60) || 'Adjustment',
    amount: round2(Math.abs(Number(a.amount) || 0)),
    kind: a.kind === 'deduction' ? ('deduction' as const) : ('earning' as const),
  }));
  const slip = run.payslips.find((p) => String(p.employeeId) === employeeId);
  if (!slip) throw new ApiError(404, 'Employee not in this run');
  // Store, then recalculate the whole draft so totals stay consistent.
  await HrmsPayrollRun.updateOne(
    { _id: run._id, 'payslips.employeeId': new mongoose.Types.ObjectId(employeeId) },
    { $set: { 'payslips.$.adjustments': clean } }
  );
  return generatePayrollRun(workspaceId, run.period, preparedBy);
}

export async function setPayrollRunStatus(
  workspaceId: string | null | undefined,
  runId: string,
  status: 'finalized' | 'paid',
  userId: string,
  /** The caller's rights; checked when given (the routes always give them). */
  actor?: { permissions: string[]; role?: string },
  /** Marking paid: which bank file was used, or that it was paid another way (AUT-60). */
  payment: { bankFileId?: unknown; bankFileIds?: unknown; method?: unknown; note?: unknown } = {}
) {
  const run = await getPayrollRunById(workspaceId, runId);
  if (status === 'finalized' && run.status !== 'draft') throw new ApiError(409, 'Only a draft can be finalized');
  if (status === 'finalized') {
    const orgId = String(run.taskflowOrganizationId);
    if (await isApprovalChainEnabled(orgId, 'payroll')) {
      // With a payroll approval chain on, the chain approves (the first try sends it for approval).
      await assertApprovedOrSubmit(orgId, 'payroll', String(run._id), userId, 'finalize this payroll run');
    } else {
      // Otherwise finalizing is the approval, and it is kept apart from preparing (AUT-43): someone with the
      // approve permission who did not prepare this draft.
      if (actor && actor.role !== 'admin' && !userHasPermission(actor.permissions, TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE)) {
        throw new ApiError(403, 'Finalizing payroll needs the approve payroll permission');
      }
      if (run.preparedBy && String(run.preparedBy) === userId) {
        throw new ApiError(403, 'You prepared this payroll run, so someone else with the approve payroll permission must approve and finalize it');
      }
    }
  }
  if (status === 'finalized') {
    // What the payslips pay must still be what the commission screen says: approved, same amount, held by this run.
    const lines = run.payslips.flatMap((p) => (p.commissions ?? []).filter((c) => c.paid));
    const current = await CommissionEntry.find({ _id: { $in: lines.map((c) => c.entryId) }, payrollRunId: run._id, status: 'approved' }).select('amount').lean();
    const amountOf = new Map(current.map((c) => [String(c._id), round2(c.amount)]));
    const changed = lines.some((c) => amountOf.get(String(c.entryId)) !== c.amount);
    const listed = run.payslips.flatMap((p) => (p.commissions ?? []).map((c) => c.entryId));
    const added = await CommissionEntry.exists({ payrollRunId: run._id, status: 'approved', _id: { $nin: listed } });
    if (changed || added) throw new ApiError(409, 'Commission changed since this draft was calculated. Recalculate the draft, then finalize.');
    await assertOvertimeUnchanged(run as never);
    await assertLoansUnchanged(run as never);
    // Rules changed since the draft was worked out: recalculate first, so the run pays what the rules now say.
    const rulesNow = rulesFingerprint((await HrmsStatutoryRule.find({ taskflowOrganizationId: run.taskflowOrganizationId }).lean()) as Array<Rule & { updatedAt?: Date }>);
    // Drafts from before statutory rules existed have no fingerprint: the same as "no rules".
    if (((run as { statutoryRulesHash?: string }).statutoryRulesHash || rulesFingerprint([])) !== rulesNow) {
      throw new ApiError(409, 'Statutory rules changed since this draft was calculated. Recalculate the draft, then finalize.');
    }
  }
  if (status === 'paid' && run.status !== 'finalized') throw new ApiError(409, 'Finalize the run before marking it paid');
  const $set: Record<string, unknown> =
    status === 'finalized'
      ? { status, finalizedAt: new Date(), finalizedBy: new mongoose.Types.ObjectId(userId) }
      : { status, paidAt: new Date(), payment: await paymentRecord(run.taskflowOrganizationId as mongoose.Types.ObjectId, run._id, payment, userId) };
  const updated = await HrmsPayrollRun.findByIdAndUpdate(run._id, { $set }, { new: true }).lean();
  if (status === 'finalized' && updated) await markAdjustmentsApplied(updated._id);
  // Finalizing takes back the instalments it held: the balances go down (AUT-187).
  if (status === 'finalized' && updated) await markLoansRecovered(updated._id, userId);
  if (status === 'paid' && updated) {
    const paidIds = updated.payslips.flatMap((p) => (p.commissions ?? []).filter((c) => c.paid).map((c) => c.entryId));
    await CommissionEntry.updateMany({ _id: { $in: paidIds }, payrollRunId: updated._id }, { $set: { status: 'paid', paidAt: new Date() } });
    // Entries in another currency than the payslip stay approved, for another run or by hand.
    await CommissionEntry.updateMany({ payrollRunId: updated._id, status: 'approved' }, { $set: { payrollRunId: null } });
    await markOvertimePaid(updated as never);
    postLoanRecoveries(String(run.taskflowOrganizationId), updated as never);
    // One journal per currency; a single-currency run keeps its run id as the source, as before.
    const byCurrency = totalsByCurrency(updated.payslips);
    for (const t of byCurrency) {
      const sourceId = byCurrency.length === 1 ? String(updated._id) : `${updated._id}:${t.currency}`;
      autoPost(() => postPayroll(String(run.taskflowOrganizationId), { _id: sourceId, period: updated.period, totals: t }, t.currency), `payroll ${run.period} ${t.currency}`);
      // Employer contributions (AUT-59): their own journal, so salary still posts when those accounts aren't set.
      const byAccount = employerByPayable(updated.payslips, t.currency);
      if (byAccount.length) {
        autoPost(
          () => postPayrollEmployerContributions(String(run.taskflowOrganizationId), { sourceId: `${updated._id}:employer:${t.currency}`, period: updated.period, lines: byAccount }, t.currency),
          `payroll employer ${run.period} ${t.currency}`
        );
      }
    }
    // Payslips are ready (AUT-189): a notice for everyone on the run, and the emails when they are turned on.
    await deliverPaidRun(String(run.taskflowOrganizationId), String(updated._id)).catch((err) => console.error('[payslips] delivery failed', { runId: String(updated._id), err: (err as Error).message }));
  }
  return updated;
}

/** Employer contributions in one currency, by rule code. */
function employerByPayable(payslips: Array<{ currency?: string | null; statutory?: Array<{ ruleId?: unknown; code?: string | null; employer?: number | null }> | null }>, currency: string) {
  const by = new Map<string, { ruleId: string; code: string; amount: number }>();
  for (const p of payslips) {
    if ((p.currency || 'USD') !== currency) continue;
    for (const l of p.statutory ?? []) {
      if (!l.employer) continue;
      const k = String(l.ruleId);
      const t = by.get(k) ?? { ruleId: k, code: l.code ?? '', amount: 0 };
      t.amount = round2(t.amount + l.employer);
      by.set(k, t);
    }
  }
  return [...by.values()];
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Printable payslip (HTML — print to PDF from the browser). */
export async function renderPayslipHtml(workspaceId: string | null | undefined, runId: string, employeeId: string, companyName: string) {
  const run = await getPayrollRunById(workspaceId, runId);
  const p = run.payslips.find((s) => String(s.employeeId) === employeeId);
  if (!p) throw new ApiError(404, 'Payslip not found');
  const fmt = (n?: number | null) =>
    new Intl.NumberFormat(undefined, { style: 'currency', currency: p.currency || 'USD' }).format(n ?? 0);
  const rows = (lines: Array<{ name?: string | null; amount?: number | null }>) =>
    lines.map((l) => `<tr><td>${esc(l.name)}</td><td class="r">${fmt(l.amount)}</td></tr>`).join('');
  const [y, m] = run.period.split('-').map(Number);
  const month = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `<!doctype html><html><head><meta charset="utf-8"><title>Payslip ${esc(p.employeeCode)} ${esc(run.period)}</title>
<style>body{font-family:Arial,sans-serif;color:#111;max-width:760px;margin:32px auto;padding:0 16px}h1{font-size:20px;margin:0}
.muted{color:#666;font-size:12px}table{width:100%;border-collapse:collapse;margin-top:8px}td,th{padding:6px 8px;border-bottom:1px solid #eee;font-size:13px;text-align:left}
.r{text-align:right}.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:20px}.net{margin-top:20px;padding:12px;background:#f5f5f7;border-radius:8px;font-size:16px;display:flex;justify-content:space-between}
@media print{button{display:none}}</style></head><body>
<button onclick="window.print()" style="float:right">Print / Save PDF</button>
<h1>${esc(companyName)}</h1><p class="muted">Payslip for ${esc(month)}${run.status === 'draft' ? ' — DRAFT' : ''}</p>
<table><tr><td><b>${esc(p.name)}</b><br><span class="muted">${esc(p.employeeCode)} · ${esc(p.designation ?? '')} · ${esc(p.department ?? '')}</span></td>
<td class="r">Working days: ${p.workingDays}<br>Loss of pay days: ${p.lopDays ?? 0}${p.daysNotEmployed ? `<br>Days not employed: ${p.daysNotEmployed}` : ''}</td></tr></table>
<div class="grid"><div><b>Earnings</b><table>${rows(p.earnings)}<tr><th>Gross</th><th class="r">${fmt(p.gross)}</th></tr></table></div>
<div><b>Deductions</b><table>${rows(p.deductions) || '<tr><td class="muted">None</td><td></td></tr>'}<tr><th>Total</th><th class="r">${fmt(p.totalDeductions)}</th></tr></table></div></div>
<div class="net"><b>Net pay</b><b>${fmt(p.net)}</b></div>
${
  (p.statutory ?? []).some((l) => l.employer)
    ? `<div style="margin-top:20px"><b>Employer contributions</b> <span class="muted">(paid by the company, not taken from your pay)</span><table>${rows(
        (p.statutory ?? []).filter((l) => l.employer).map((l) => ({ name: `${l.name} (${l.code})`, amount: l.employer }))
      )}<tr><th>Total</th><th class="r">${fmt(p.employerContributions)}</th></tr></table></div>`
    : ''
}
${taxBlock((p as { taxProjection?: TaxProjectionView }).taxProjection, fmt)}
<p class="muted">This is a system-generated payslip.</p></body></html>`;
}

type TaxProjectionView = { taxYear?: string; regime?: string; projectedGross?: number; standardDeduction?: number; deductions?: number; taxable?: number; annualTax?: number; deductedSoFar?: number; monthsLeft?: number; thisMonth?: number };

/** How this month's income tax was worked out (AUT-186). */
function taxBlock(t: TaxProjectionView | undefined, fmt: (n?: number | null) => string): string {
  if (!t) return '';
  const row = (k: string, v: string) => `<tr><td>${k}</td><td class="r">${v}</td></tr>`;
  return `<div style="margin-top:20px"><b>Income tax for ${esc(t.taxYear)}</b> <span class="muted">(${esc(t.regime)} regime)</span><table>${[
    row('Projected gross for the year', fmt(t.projectedGross)),
    row('Standard deduction', fmt(t.standardDeduction)),
    row('Declared and verified deductions', fmt(t.deductions)),
    row('Projected taxable income', fmt(t.taxable)),
    row('Tax for the year', fmt(t.annualTax)),
    row('Deducted before this month', fmt(t.deductedSoFar)),
    row(`This month (spread over ${t.monthsLeft} month${t.monthsLeft === 1 ? '' : 's'} left)`, fmt(t.thisMonth)),
  ].join('')}</table></div>`;
}
