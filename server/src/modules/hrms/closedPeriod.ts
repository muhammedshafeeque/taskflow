/**
 * AUT-179: leave and attendance in a month whose payroll is finalized or paid.
 *
 * Changing them needs the payroll manage right, a confirmation and a reason. Each change is then settled in the next
 * payroll run: the month's loss of pay is worked out again and compared with what was paid (the payslip plus any
 * earlier adjustments), and the difference becomes a pending adjustment, at that month's day rate.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { logAudit } from '../auditLogs/logAudit';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { calendarDay, lossOfPayForMonth } from './lossOfPay';

const round2 = (n: number) => Math.round(n * 100) / 100;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12" → "Dec 2026". */
export const periodLabel = (period: string) => `${MONTHS[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;

/** Every YYYY-MM from the first date to the last. */
export function periodsBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  const first = calendarDay(from);
  const last = calendarDay(to < from ? from : to);
  let y = Number(first.slice(0, 4));
  let m = Number(first.slice(5, 7));
  const endKey = last.slice(0, 7);
  for (let i = 0; i < 240; i++) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    out.push(key);
    if (key >= endKey) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** Months among these whose payroll run is finalized or paid. */
export async function closedPeriods(orgOid: mongoose.Types.ObjectId, periods: string[]): Promise<string[]> {
  if (!periods.length) return [];
  const runs = await HrmsPayrollRun.find({ taskflowOrganizationId: orgOid, period: { $in: periods }, status: { $in: ['finalized', 'paid'] } }).select('period').lean();
  return runs.map((r) => String(r.period)).sort();
}

/** What a person changing a closed month passes: a yes, a reason, and who they are. */
export type ClosedPeriodChange = { confirm?: unknown; reason?: unknown; userId?: string; permissions?: string[] };
export type ClosedPeriodOk = { periods: string[]; reason: string; userId?: string };

/**
 * Checks a change to dates from..to. Returns null when no month in it is closed; otherwise the closed months and the
 * reason, or an error saying what is missing.
 */
export async function checkClosedPeriodChange(orgOid: mongoose.Types.ObjectId, from: Date, to: Date, change: ClosedPeriodChange | undefined): Promise<ClosedPeriodOk | null> {
  const periods = await closedPeriods(orgOid, periodsBetween(from, to));
  if (!periods.length) return null;
  const names = periods.map(periodLabel).join(', ');
  if (!change?.permissions || !userHasPermission(change.permissions, TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.MANAGE)) {
    throw new ApiError(409, `Payroll for ${names} is closed. Ask someone who manages payroll to make this change.`, { code: 'PAYROLL_PERIOD_CLOSED', periods });
  }
  if (change.confirm !== true) {
    throw new ApiError(409, `Payroll for ${names} is closed. Confirm the change and give a reason; the difference goes into the next payroll run.`, {
      code: 'PAYROLL_PERIOD_CLOSED',
      periods,
      needsConfirmation: true,
    });
  }
  const reason = String(change.reason ?? '').trim().slice(0, 300);
  if (reason.length < 3) throw new ApiError(400, 'Give a reason for changing a closed payroll month', { code: 'PAYROLL_PERIOD_REASON' });
  return { periods, reason, userId: change.userId };
}

/** Day rate of a closed month's payslip: its pay before loss of pay, over its working days. */
async function dayRate(run: { payslips?: Array<Record<string, unknown>> }, employeeId: string, orgOid: mongoose.Types.ObjectId) {
  const slip = (run.payslips ?? []).find((p) => String(p.employeeId) === employeeId) as
    | { monthlyCtc?: number; workingDays?: number; currency?: string; lopDays?: number }
    | undefined;
  if (!slip) return null;
  const { computePayslip, getPayrollSettings } = await import('./payroll.service');
  const settings = await getPayrollSettings(String(orgOid));
  const full = computePayslip({ monthlyCtc: slip.monthlyCtc ?? 0, components: settings.components as never, workingDays: slip.workingDays || settings.workingDaysPerMonth, lopDays: 0, adjustments: [] });
  return { rate: (slip.workingDays || settings.workingDaysPerMonth) > 0 ? full.gross / (slip.workingDays || settings.workingDaysPerMonth) : 0, currency: slip.currency || 'USD', paidLop: slip.lopDays ?? 0 };
}

/**
 * After a change in closed months: for each person and month, records the loss-of-pay difference as a pending
 * adjustment and audits it. Returns what was recorded.
 */
export async function settleClosedPeriods(
  orgOid: mongoose.Types.ObjectId,
  employeeIds: unknown[],
  ok: ClosedPeriodOk,
  source: { kind: 'leave' | 'attendance'; id?: unknown }
) {
  const made: Array<{ employeeId: string; period: string; lopDays: number; amount: number; kind: string }> = [];
  for (const period of ok.periods) {
    const run = await HrmsPayrollRun.findOne({ taskflowOrganizationId: orgOid, period, status: { $in: ['finalized', 'paid'] } }).lean();
    if (!run) continue;
    const [y, m] = period.split('-').map(Number);
    const lop = await lossOfPayForMonth(orgOid, new Date(Date.UTC(y, m - 1, 1)), new Date(Date.UTC(y, m, 1)));
    for (const raw of employeeIds) {
      const employeeId = String(raw);
      const pay = await dayRate(run as never, employeeId, orgOid);
      // Not paid in that run (joined later, say): nothing to settle.
      if (!pay) continue;
      const earlier = await HrmsPayrollAdjustment.find({ taskflowOrganizationId: orgOid, employeeId, period, source: { $ne: 'notice' } }).select('lopDays').lean();
      const settled = round2(pay.paidLop + earlier.reduce((s, a) => s + (a.lopDays ?? 0), 0));
      const diff = round2((lop.get(employeeId) ?? 0) - settled);
      if (!diff) continue;
      const adj = await HrmsPayrollAdjustment.create({
        taskflowOrganizationId: orgOid,
        employeeId,
        period,
        lopDays: diff,
        kind: diff > 0 ? 'recovery' : 'arrears',
        amount: round2(pay.rate * Math.abs(diff)),
        currency: pay.currency,
        reason: ok.reason,
        source: source.kind,
        sourceId: source.id && mongoose.isValidObjectId(String(source.id)) ? source.id : null,
        createdBy: ok.userId && mongoose.isValidObjectId(ok.userId) ? ok.userId : null,
      });
      logAudit({
        userId: ok.userId ?? '',
        action: 'hrms.payroll.closed_period_change',
        resourceType: 'hrms_payroll_adjustment',
        resourceId: String(adj._id),
        meta: { employeeId, period, lopDays: diff, kind: adj.kind, amount: adj.amount, reason: ok.reason, source: source.kind },
      });
      made.push({ employeeId, period, lopDays: diff, amount: adj.amount, kind: adj.kind });
    }
  }
  return made;
}

/** "Adjustment for Dec 2026: 1 LOP day" (recovery) or "Arrears for Dec 2026: 1 LOP day refunded". */
export function adjustmentLine(a: { period: string; lopDays: number; amount: number }) {
  const days = Math.abs(a.lopDays);
  const word = `${days} LOP ${days === 1 ? 'day' : 'days'}`;
  return a.lopDays > 0
    ? { name: `Adjustment for ${periodLabel(a.period)}: ${word}`, amount: a.amount, kind: 'deduction' as const }
    : { name: `Arrears for ${periodLabel(a.period)}: ${word} refunded`, amount: a.amount, kind: 'earning' as const };
}

/**
 * Holds the pending adjustments of earlier months for a draft run and returns them by employee. Adjustments the run
 * held that no longer apply are let go first.
 */
export async function holdAdjustmentsForRun(orgOid: mongoose.Types.ObjectId, runId: mongoose.Types.ObjectId, period: string, employees: Array<{ _id: unknown; currency?: string | null }>) {
  const ids = employees.map((e) => e._id);
  await HrmsPayrollAdjustment.updateMany({ taskflowOrganizationId: orgOid, payrollRunId: runId, status: 'pending' }, { $set: { payrollRunId: null } });
  await HrmsPayrollAdjustment.updateMany(
    // Changes to earlier closed months, and notice shortfalls due in this month or before (AUT-181).
    { taskflowOrganizationId: orgOid, status: 'pending', payrollRunId: null, employeeId: { $in: ids }, $or: [{ period: { $lt: period } }, { source: 'notice', period: { $lte: period } }] },
    { $set: { payrollRunId: runId } }
  );
  const held = await HrmsPayrollAdjustment.find({ taskflowOrganizationId: orgOid, payrollRunId: runId, status: 'pending' }).sort({ period: 1, createdAt: 1 }).lean();
  const currencyOf = new Map(employees.map((e) => [String(e._id), e.currency || 'USD']));
  const by = new Map<string, Array<{ adjustmentId: unknown; name: string; amount: number; kind: 'earning' | 'deduction' }>>();
  for (const a of held) {
    // An adjustment in another currency than this payslip waits to be settled by hand.
    if ((a.currency || 'USD') !== currencyOf.get(String(a.employeeId))) {
      await HrmsPayrollAdjustment.updateOne({ _id: a._id }, { $set: { payrollRunId: null } });
      continue;
    }
    const list = by.get(String(a.employeeId)) ?? [];
    list.push({ adjustmentId: a._id, ...(a.source === 'notice' ? { name: a.reason, amount: a.amount, kind: 'deduction' as const } : adjustmentLine(a as never)) });
    by.set(String(a.employeeId), list);
  }
  return by;
}

/** A finalized run has paid what it held. */
export async function markAdjustmentsApplied(runId: unknown) {
  await HrmsPayrollAdjustment.updateMany({ payrollRunId: runId, status: 'pending' }, { $set: { status: 'applied' } });
}

/** Pending and applied adjustments, newest first, for HR. */
export async function listAdjustments(orgOid: mongoose.Types.ObjectId, query: { status?: string; employeeId?: string } = {}) {
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status === 'pending' || query.status === 'applied') filter.status = query.status;
  if (query.employeeId && mongoose.isValidObjectId(query.employeeId)) filter.employeeId = query.employeeId;
  return HrmsPayrollAdjustment.find(filter).populate('employeeId', 'name employeeCode').sort({ createdAt: -1 }).limit(500).lean();
}
