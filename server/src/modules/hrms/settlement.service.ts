/**
 * Full and final settlement for leavers (AUT-182). Once someone's last working day has come, HR prepares one statement:
 * what is still due (unused encashable leave, gratuity where it applies, approved expense claims, commission and
 * overtime not paid by a payroll run, added lines such as pay in lieu of notice) less what they owe (a notice shortfall
 * from their resignation, advances and loans, unreturned assets, statutory deductions). Each line comes from its source
 * record, and the items it pays are held by the settlement so no payroll run pays them again. Someone other than whoever
 * prepared it approves it (or the settlement approval chain does), then it is paid, posted to the ledger, and the person
 * can download the settlement letter in Me.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { assertApprovedOrSubmit, isApprovalChainEnabled } from '../approvals/approvals.service';
import { autoPost, postSettlement } from '../ledger/ledger.service';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { CommissionEntry } from '../crm/commissions/commissions';
import { Asset } from '../assets/models/asset.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsExitSettings } from './models/hrmsResignation.model';
import { HrmsLeaveType } from './models/hrmsPolicy.model';
import { HrmsOvertime } from './models/hrmsOvertime.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsStatutoryRule } from './models/hrmsStatutoryRule.model';
import { HrmsLoan } from './models/hrmsLoan.model';
import { HrmsSettlement } from './models/hrmsSettlement.model';
import { SETTLEMENT_RULE_DEFAULTS, encashmentAmount, gratuityAmount, serviceLength, settlementTotals, type PayBasis, type SettlementLine, type SettlementRules } from './settlement';
import { statutoryLines, type Rule } from './statutory';
import { hourlyPay, overtimePay, overtimeSettings } from './overtime.service';
import { adjustmentLine, periodLabel } from './closedPeriod';
import { outstandingLoans } from './loans.service';
import { roundMoney } from '../../shared/money';
import { localToday } from './attendanceDay';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
// In the employee's currency's own decimal places (AUT-359); 2 when none is given.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);
const POPULATE = 'name employeeCode department designation joinedDate exitDate currency userId';
const PAY_METHODS = ['bank_transfer', 'cash', 'cheque', 'other'] as const;

// ── Rules ───────────────────────────────────────────────────────────────────

export async function settlementRules(orgOid: Oid): Promise<SettlementRules> {
  const doc = await HrmsExitSettings.findOne({ taskflowOrganizationId: orgOid }).select('settlement').lean();
  const s = ((doc as { settlement?: Partial<SettlementRules> } | null)?.settlement ?? {}) as Partial<SettlementRules>;
  return { encashment: { ...SETTLEMENT_RULE_DEFAULTS.encashment, ...(s.encashment ?? {}) }, gratuity: { ...SETTLEMENT_RULE_DEFAULTS.gratuity, ...(s.gratuity ?? {}) } };
}

export async function updateSettlementRules(ws: string | null | undefined, input: { encashment?: Record<string, unknown>; gratuity?: Record<string, unknown> }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const now = await settlementRules(orgOid);
  const basis = (v: unknown, was: PayBasis): PayBasis => (v === undefined ? was : v === 'gross' ? 'gross' : v === 'basic' ? 'basic' : (() => { throw new ApiError(400, 'Pay basis must be basic or gross'); })());
  const num = (v: unknown, was: number, min: number, max: number, label: string) => {
    if (v === undefined) return was;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new ApiError(400, `${label} must be from ${min} to ${max}`);
    return round2(n);
  };
  const e = input.encashment ?? {};
  const g = input.gratuity ?? {};
  const next: SettlementRules = {
    encashment: { basis: basis(e.basis, now.encashment.basis), divisor: num(e.divisor, now.encashment.divisor, 1, 31, 'Days in a month for encashment') },
    gratuity: {
      enabled: g.enabled === undefined ? now.gratuity.enabled : Boolean(g.enabled),
      minYears: num(g.minYears, now.gratuity.minYears, 0, 50, 'Years before gratuity'),
      daysPerYear: num(g.daysPerYear, now.gratuity.daysPerYear, 0, 365, 'Days of pay per year'),
      basis: basis(g.basis, now.gratuity.basis),
      divisor: num(g.divisor, now.gratuity.divisor, 1, 31, 'Days in a month for gratuity'),
      roundUpMonths: num(g.roundUpMonths, now.gratuity.roundUpMonths, 0, 11, 'Months that count as a year'),
      cap: g.cap === undefined ? now.gratuity.cap : g.cap === null || g.cap === '' ? null : num(g.cap, 0, 0, 1e12, 'Gratuity cap'),
    },
  };
  await HrmsExitSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: { settlement: next } }, { upsert: true });
  return next;
}

// ── Working it out ──────────────────────────────────────────────────────────

/** Monthly basic and gross at full pay, from the payroll's components. */
async function monthlyPay(orgOid: Oid, e: { annualCtc?: number | null; currency?: string | null }) {
  const { computePayslip, getPayrollSettings } = await import('./payroll.service');
  const settings = await getPayrollSettings(String(orgOid));
  const full = computePayslip({ monthlyCtc: round2((e.annualCtc ?? 0) / 12, e.currency), components: settings.components as never, workingDays: settings.workingDaysPerMonth, lopDays: 0, adjustments: [] });
  const basic = full.earnings.find((l) => l.name.trim().toLowerCase() === 'basic')?.amount ?? full.gross;
  return { basic, gross: full.gross };
}

/** Let go of everything a settlement held, so payroll can pay it (recalculating, or cancelled). */
async function releaseHolds(id: Oid) {
  await Promise.all([
    CommissionEntry.updateMany({ payrollRunId: id, status: 'approved' }, { $set: { payrollRunId: null } }),
    HrmsOvertime.updateMany({ payrollRunId: id, status: 'approved' }, { $set: { payrollRunId: null } }),
    HrmsPayrollAdjustment.updateMany({ payrollRunId: id, status: 'pending' }, { $set: { payrollRunId: null } }),
  ]);
}

async function nextNumber(orgOid: Oid) {
  const { BillingNumberCounter } = await import('../billing/models/billingNumberCounter.model');
  const c = await BillingNumberCounter.findOneAndUpdate({ taskflowOrganizationId: orgOid, scope: 'hr_settlement:FNF-' }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return `FNF-${String(c!.seq).padStart(4, '0')}`;
}

type Employee = { _id: unknown; taskflowOrganizationId: unknown; userId?: unknown; name: string; currency?: string; annualCtc?: number; joinedDate: Date; exitDate?: Date | null; location?: string | null; hourlyCostRate?: number | null };

/** Every line, from its source; holds what it pays. */
async function workOut(orgOid: Oid, st: { _id: Oid; manualLines: Array<{ name?: string | null; amount?: number | null; kind?: string | null }>; waivers: Array<{ key?: string | null; reason?: string | null }> }, e: Employee) {
  const currency = e.currency || 'USD';
  const R = (n: number) => round2(n, currency);
  const lastDay = new Date(e.exitDate!);
  const lines: SettlementLine[] = [];
  const notes: Array<{ name: string; amount: number; detail: string }> = [];
  const rules = await settlementRules(orgOid);
  const pay = await monthlyPay(orgOid, e);

  // Unused leave of encashable types, on the last day.
  const types = await HrmsLeaveType.find({ taskflowOrganizationId: orgOid, active: true, encashable: true }).lean();
  if (types.length) {
    const { getBalances } = await import('./policy.service');
    const balances = await getBalances(String(orgOid), String(e._id), lastDay);
    const perDay = rules.encashment.basis === 'gross' ? pay.gross : pay.basic;
    for (const t of types) {
      const b = balances.find((x) => x.leaveTypeId === String(t._id));
      const available = Number(b?.available ?? 0);
      if (!(available > 0)) continue;
      const days = t.encashMaxDays != null ? Math.min(available, t.encashMaxDays) : available;
      const amount = encashmentAmount(days, perDay, rules.encashment.divisor, currency);
      if (amount > 0) lines.push({ key: `encashment:${t._id}`, name: `Leave encashment: ${days} ${days === 1 ? 'day' : 'days'} of ${t.name}`, amount, kind: 'earning', source: 'encashment', sourceId: String(t._id) });
    }
  }

  // Gratuity, where the rule applies.
  if (rules.gratuity.enabled) {
    const service = serviceLength(e.joinedDate, lastDay);
    const g = gratuityAmount(rules.gratuity, service, rules.gratuity.basis === 'gross' ? pay.gross : pay.basic, currency);
    if (g.amount > 0) lines.push({ key: 'gratuity', name: `Gratuity: ${g.years} ${g.years === 1 ? 'year' : 'years'} of service`, amount: g.amount, kind: 'earning', source: 'gratuity' });
    else if (!g.eligible) notes.push({ name: 'Gratuity', amount: 0, detail: `Not due: ${service.years} years ${service.months} months of service, ${rules.gratuity.minYears} needed` });
  }

  // Approved expense claims not yet paid.
  if (e.userId) {
    const claims = await AccountExpense.find({ taskflowOrganizationId: orgOid, submittedBy: e.userId, status: 'approved', reimbursable: true }).sort({ expenseDate: 1 }).lean();
    for (const x of claims) {
      if ((x.currency || 'USD') !== currency) notes.push({ name: `Expense ${x.reference}`, amount: x.amount, detail: `In ${x.currency}: pay it from Accounts` });
      else lines.push({ key: `expense:${x._id}`, name: `Expense claim ${x.reference}: ${x.description}`, amount: R(x.amount), kind: 'earning', source: 'expense', sourceId: String(x._id) });
    }
    // Approved commission no payroll run holds.
    await CommissionEntry.updateMany({ taskflowOrganizationId: orgOid, userId: e.userId, status: 'approved', payrollRunId: null, currency }, { $set: { payrollRunId: st._id } });
    const commissions = await CommissionEntry.find({ taskflowOrganizationId: orgOid, userId: e.userId, status: 'approved' }).populate<{ dealId: { title?: string } | null }>('dealId', 'title').lean();
    for (const c of commissions) {
      if (String(c.payrollRunId) === String(st._id)) lines.push({ key: `commission:${c._id}`, name: `Commission: ${c.dealId?.title ?? 'deal'}`, amount: R(c.amount), kind: 'earning', source: 'commission', sourceId: String(c._id) });
      else notes.push({ name: `Commission: ${c.dealId?.title ?? 'deal'}`, amount: R(c.amount), detail: c.payrollRunId ? 'Held by a draft payroll run' : `In ${c.currency}: pay it by hand` });
    }
  }

  // Approved overtime to be paid that no payroll run holds.
  await HrmsOvertime.updateMany({ taskflowOrganizationId: orgOid, employeeId: e._id, status: 'approved', compensation: 'pay', payrollRunId: null }, { $set: { payrollRunId: st._id } });
  const ot = await HrmsOvertime.find({ taskflowOrganizationId: orgOid, employeeId: e._id, status: 'approved', compensation: 'pay' }).sort({ workDate: 1 }).lean();
  if (ot.length) {
    const s = await overtimeSettings(orgOid);
    const hourly = hourlyPay(e, s);
    for (const o of ot) {
      const rate = o.rate ?? (o.dayKind === 'working' ? s.rate : s.offDayRate);
      const amount = overtimePay(o.minutes, hourly, rate);
      if (String(o.payrollRunId) === String(st._id)) lines.push({ key: `overtime:${o._id}`, name: `Overtime on ${ymd(o.workDate)} at ${rate}×`, amount, kind: 'earning', source: 'overtime', sourceId: String(o._id) });
      else notes.push({ name: `Overtime on ${ymd(o.workDate)}`, amount, detail: 'Held by a draft payroll run' });
    }
  }

  // Notice shortfall (AUT-181) and changes to closed months (AUT-179) still to settle.
  await HrmsPayrollAdjustment.updateMany({ taskflowOrganizationId: orgOid, employeeId: e._id, status: 'pending', payrollRunId: null, currency }, { $set: { payrollRunId: st._id } });
  const adjustments = await HrmsPayrollAdjustment.find({ taskflowOrganizationId: orgOid, employeeId: e._id, status: 'pending' }).sort({ period: 1 }).lean();
  for (const a of adjustments) {
    const line = a.source === 'notice' ? { name: a.reason, amount: a.amount, kind: 'deduction' as const } : adjustmentLine(a as never);
    if (String(a.payrollRunId) === String(st._id)) lines.push({ key: `adjustment:${a._id}`, ...line, amount: R(line.amount), source: a.source === 'notice' ? 'notice' : 'adjustment', sourceId: String(a._id) });
    else notes.push({ name: line.name, amount: line.amount, detail: a.payrollRunId ? 'Held by a draft payroll run' : `In ${a.currency}: settle it by hand` });
  }

  // Advances and loans (AUT-187): what a draft run is not already taking.
  for (const l of await outstandingLoans(orgOid, e._id)) {
    if (l.currency !== currency) {
      notes.push({ name: `${l.kind === 'loan' ? 'Loan' : 'Advance'} ${l.number}`, amount: l.balance, detail: `In ${l.currency}: recover it by hand` });
      continue;
    }
    if (l.held > 0) notes.push({ name: `${l.kind === 'loan' ? 'Loan' : 'Advance'} ${l.number}`, amount: l.held, detail: 'Instalment in a draft payroll run' });
    const left = R(l.balance - l.held);
    if (left > 0) lines.push({ key: `loan:${l._id}`, name: `${l.kind === 'loan' ? 'Loan' : 'Advance'} ${l.number} still owed`, amount: left, kind: 'deduction', source: 'loan', sourceId: String(l._id) });
  }

  // Company assets not handed back (AUT-100), at what they cost; HR can waive one that was returned or written off.
  if (e.userId) {
    for (const a of await Asset.find({ taskflowOrganizationId: orgOid, assignedUserId: e.userId }).select('name assetTag purchaseCost currency').lean()) {
      const cost = Number((a as { purchaseCost?: number }).purchaseCost) || 0;
      if (cost > 0 && (a.currency || 'USD') === currency) lines.push({ key: `asset:${a._id}`, name: `Not returned: ${a.name} (${a.assetTag})`, amount: R(cost), kind: 'deduction', source: 'asset', sourceId: String(a._id) });
      else notes.push({ name: `Not returned: ${a.name} (${a.assetTag})`, amount: cost, detail: cost ? `Cost in ${a.currency}` : 'No cost recorded' });
    }
  }

  for (const m of st.manualLines) {
    lines.push({ key: `manual:${lines.length}`, name: String(m.name ?? 'Adjustment'), amount: R(Number(m.amount) || 0), kind: m.kind === 'deduction' ? 'deduction' : 'earning', source: 'manual' });
  }

  // Waivers HR chose, by key.
  const waived = new Map(st.waivers.map((w) => [String(w.key), String(w.reason ?? '')]));
  for (const l of lines) if (waived.has(l.key)) Object.assign(l, { waived: true, waiveReason: waived.get(l.key) });

  // Statutory deductions on the pay items (claims are reimbursements, not pay), from HR's rules (AUT-59).
  const payLines = lines.filter((l) => l.kind === 'earning' && !l.waived && l.source !== 'expense').map((l) => ({ name: l.name, amount: l.amount }));
  if (payLines.length) {
    const statutoryRules = (await HrmsStatutoryRule.find({ taskflowOrganizationId: orgOid, active: true }).lean()) as unknown as Rule[];
    for (const s of statutoryLines(statutoryRules, e, payLines, 0)) {
      if (s.employee > 0) lines.push({ key: `statutory:${s.code}`, name: `${s.name} (${s.code})`, amount: s.employee, kind: 'deduction', source: 'statutory', sourceId: String(s.ruleId) });
    }
  }

  // The final month's salary is paid by payroll, up to the last day.
  const period = ymd(lastDay).slice(0, 7);
  const run = await HrmsPayrollRun.findOne({ taskflowOrganizationId: orgOid, period, 'payslips.employeeId': e._id }).select('status payslips.$').lean();
  notes.unshift(
    run
      ? { name: `Final salary, ${periodLabel(period)} payroll`, amount: run.payslips[0]?.net ?? 0, detail: run.status === 'draft' ? 'In the draft payroll run' : `Payroll ${run.status}` }
      : { name: `Final salary, ${periodLabel(period)} payroll`, amount: 0, detail: 'The payroll run for that month pays salary up to the last day' }
  );
  return { lines, notes, currency, totals: settlementTotals(lines, currency) };
}

// ── Actions ─────────────────────────────────────────────────────────────────

async function loadEmployee(orgOid: Oid, employeeId: unknown) {
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  return e as unknown as Employee & { status: string };
}

async function loadSettlement(orgOid: Oid, id: string, reach: Reach) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Settlement not found');
  const st = await HrmsSettlement.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!st || !reaches(reach, st.employeeId)) throw new ApiError(404, 'Settlement not found');
  return st;
}

/** Prepare a leaver's settlement, or work out the draft again from its sources. Whoever does it prepared it. */
export async function prepareSettlement(ws: string | null | undefined, employeeId: unknown, actorUserId: string, reach: Reach = null) {
  assertReaches(reach, employeeId);
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const e = await loadEmployee(orgOid, employeeId);
  if (!e.exitDate) throw new ApiError(400, `${e.name} has no last working day yet. Accept their resignation or set their exit date first.`);
  if (new Date(e.exitDate).getTime() > localToday().getTime()) throw new ApiError(400, `${e.name}'s last working day is ${ymd(e.exitDate)}. The settlement can be prepared from that day.`);
  let st = await HrmsSettlement.findOne({ employeeId: e._id, status: { $in: ['draft', 'approved', 'paid'] } });
  if (st && st.status !== 'draft') throw new ApiError(409, `${e.name}'s settlement ${st.number} is already ${st.status}`);
  if (!st) {
    try {
      st = await HrmsSettlement.create({ taskflowOrganizationId: orgOid, employeeId: e._id, number: await nextNumber(orgOid), lastWorkingDay: e.exitDate, currency: e.currency || 'USD', preparedBy: actorUserId, preparedAt: new Date() });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'A settlement for this person has just been started by someone else');
      throw err;
    }
  }
  await releaseHolds(st._id);
  const worked = await workOut(orgOid, st, e);
  await HrmsSettlement.updateOne(
    { _id: st._id, status: 'draft' },
    { $set: { ...worked, lastWorkingDay: e.exitDate, preparedBy: new mongoose.Types.ObjectId(actorUserId), preparedAt: new Date() } }
  );
  logAudit({ userId: actorUserId, action: 'hr.settlement.prepare', resourceType: 'employee', resourceId: String(e._id), meta: { settlementId: String(st._id), number: st.number, net: worked.totals.net } });
  return getSettlement(ws, String(st._id), reach);
}

/** HR adds lines by hand or waives worked-out ones (with why), then it is worked out again. */
export async function editSettlement(
  ws: string | null | undefined,
  id: string,
  input: { manualLines?: unknown; waivers?: unknown },
  actorUserId: string,
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const st = await loadSettlement(orgOid, id, reach);
  if (st.status !== 'draft') throw new ApiError(409, 'Only a draft settlement can be changed');
  const $set: Record<string, unknown> = {};
  if (input.manualLines !== undefined) {
    if (!Array.isArray(input.manualLines) || input.manualLines.length > 20) throw new ApiError(400, 'Up to 20 added lines');
    const lines = (input.manualLines as Array<Record<string, unknown>>).map((m) => ({ name: String(m.name ?? '').trim().slice(0, 100), amount: round2(Math.abs(Number(m.amount) || 0), st.currency), kind: m.kind === 'deduction' ? 'deduction' : 'earning' }));
    if (lines.some((l) => !l.name || !l.amount)) throw new ApiError(400, 'Each added line needs a name and an amount');
    $set.manualLines = lines;
  }
  if (input.waivers !== undefined) {
    if (!Array.isArray(input.waivers) || input.waivers.length > 100) throw new ApiError(400, 'Too many waivers');
    const waivers = (input.waivers as Array<Record<string, unknown>>).map((w) => ({ key: String(w.key ?? ''), reason: String(w.reason ?? '').trim().slice(0, 300) }));
    if (waivers.some((w) => !w.key || w.reason.length < 3)) throw new ApiError(400, 'Say why each line is waived');
    $set.waivers = waivers;
  }
  await HrmsSettlement.updateOne({ _id: st._id }, { $set });
  return prepareSettlement(ws, st.employeeId, actorUserId, reach);
}

/** Approve: someone with the approve payroll right who did not prepare it, or the settlement approval chain. */
export async function approveSettlement(ws: string | null | undefined, id: string, actorUserId: string, reach: Reach = null) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const st = await loadSettlement(orgOid, id, reach);
  if (st.status !== 'draft') throw new ApiError(409, `This settlement is already ${st.status}`);
  if (String(st.preparedBy) === actorUserId) throw new ApiError(403, 'You prepared this settlement, so someone else with the approve payroll permission must approve it');
  const e = await HrmsEmployee.findById(st.employeeId).select('userId name').lean();
  if (e?.userId && String(e.userId) === actorUserId) throw new ApiError(403, 'You cannot approve your own settlement');
  if (await isApprovalChainEnabled(orgId, 'settlement')) await assertApprovedOrSubmit(orgId, 'settlement', id, actorUserId, 'approve this settlement');
  await assertSourcesUnchanged(st);
  const won = await HrmsSettlement.updateOne({ _id: st._id, status: 'draft' }, { $set: { status: 'approved', approvedBy: actorUserId, approvedAt: new Date() } });
  if (!won.modifiedCount) throw new ApiError(409, 'This settlement has just been changed by someone else');
  logAudit({ userId: actorUserId, action: 'hr.settlement.approve', resourceType: 'employee', resourceId: String(st.employeeId), meta: { settlementId: id, number: st.number, net: st.totals?.net } });
  return getSettlement(ws, id, reach);
}

/** What the statement pays must still be what its sources say: claims unpaid, loan balances the same. */
async function assertSourcesUnchanged(st: InstanceType<typeof HrmsSettlement>) {
  const counted = st.lines.filter((l) => !l.waived);
  const ids = (source: string) => counted.filter((l) => l.source === source).map((l) => l.sourceId);
  const claims = ids('expense');
  if (claims.length && (await AccountExpense.countDocuments({ _id: { $in: claims }, status: 'approved' })) !== claims.length) {
    throw new ApiError(409, 'An expense claim on this settlement was paid or changed since it was prepared. Work it out again.');
  }
  for (const l of counted.filter((x) => x.source === 'loan')) {
    const loan = await HrmsLoan.findById(l.sourceId).select('balance status recoveries').lean();
    const held = round2((loan?.recoveries ?? []).filter((r) => r.status === 'held').reduce((t, r) => t + r.amount, 0), st.currency);
    if (!loan || loan.status !== 'active' || round2(loan.balance - held, st.currency) !== l.amount) throw new ApiError(409, 'An advance or loan on this settlement changed since it was prepared. Work it out again.');
  }
}

/** Record the payment (or, when the person owes, that it was settled) and post it. Marks every source paid. */
export async function paySettlement(ws: string | null | undefined, id: string, input: { method?: unknown; reference?: unknown; paidOn?: unknown }, actorUserId: string, reach: Reach = null) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const st = await loadSettlement(orgOid, id, reach);
  if (st.status !== 'approved') throw new ApiError(409, st.status === 'draft' ? 'Approve the settlement before paying it' : `This settlement is ${st.status}`);
  const method = PAY_METHODS.includes(input.method as never) ? (input.method as (typeof PAY_METHODS)[number]) : null;
  if (!method) throw new ApiError(400, 'Say how it was paid: bank transfer, cash, cheque or other');
  const paidOn = input.paidOn ? new Date(String(input.paidOn)) : new Date();
  if (Number.isNaN(paidOn.getTime())) throw new ApiError(400, 'Paid on must be a date');
  await assertSourcesUnchanged(st);
  const won = await HrmsSettlement.updateOne(
    { _id: st._id, status: 'approved' },
    { $set: { status: 'paid', payment: { method, reference: String(input.reference ?? '').trim().slice(0, 120) || undefined, paidOn, recordedBy: actorUserId, recordedAt: new Date() } } }
  );
  if (!won.modifiedCount) throw new ApiError(409, 'This settlement has just been changed by someone else');

  const counted = st.lines.filter((l) => !l.waived);
  const of = (source: string) => counted.filter((l) => l.source === source);
  const now = new Date();
  await Promise.all([
    AccountExpense.updateMany({ _id: { $in: of('expense').map((l) => l.sourceId) }, status: 'approved' }, { $set: { status: 'paid', paidDate: paidOn } }),
    CommissionEntry.updateMany({ _id: { $in: of('commission').map((l) => l.sourceId) }, payrollRunId: st._id }, { $set: { status: 'paid', paidAt: now } }),
    ...of('overtime').map((l) => HrmsOvertime.updateOne({ _id: l.sourceId, payrollRunId: st._id, status: 'approved' }, { $set: { status: 'paid', amount: l.amount, currency: st.currency, paidAt: now } })),
    HrmsPayrollAdjustment.updateMany({ _id: { $in: [...of('notice'), ...of('adjustment')].map((l) => l.sourceId) }, payrollRunId: st._id }, { $set: { status: 'applied' } }),
  ]);
  // Waived items held by it go back, so they are not paid by mistake later either way: claims stay with Accounts,
  // commission and overtime to payroll, adjustments as they were.
  await releaseHolds(st._id);
  for (const l of of('loan')) {
    const loan = await HrmsLoan.findById(l.sourceId).lean();
    if (!loan) continue;
    const balance = Math.max(0, round2(loan.balance - l.amount, st.currency));
    await HrmsLoan.updateOne(
      { _id: loan._id },
      {
        $set: { balance, ...(balance === 0 ? { status: 'closed', closedAt: now } : {}) },
        $push: { recoveries: { payrollRunId: null, settlementId: st._id, period: ymd(paidOn).slice(0, 7), amount: l.amount, interest: loan.totalRepayable ? round2((l.amount * loan.interest) / loan.totalRepayable, st.currency) : 0, status: 'recovered', at: now } },
      }
    );
  }
  logAudit({ userId: actorUserId, action: 'hr.settlement.paid', resourceType: 'employee', resourceId: String(st.employeeId), meta: { settlementId: id, number: st.number, net: st.totals?.net, method } });
  autoPost(() => postSettlement(orgId, id), `settlement ${st.number}`);
  const e = await HrmsEmployee.findById(st.employeeId).select('userId').lean();
  if (e?.userId) void notifyUser({ userId: String(e.userId), eventKey: 'system_alert', title: 'Your full and final settlement is ready', body: `${st.number}: you can download the settlement letter in Me.`, link: '/me?tab=payslips' }).catch(() => undefined);
  return getSettlement(ws, id, reach);
}

/** Cancel a draft or approved settlement: what it held goes back to payroll and Accounts. */
export async function cancelSettlement(ws: string | null | undefined, id: string, input: { reason?: unknown }, actorUserId: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const st = await loadSettlement(orgOid, id, reach);
  if (st.status === 'paid' || st.status === 'cancelled') throw new ApiError(409, `This settlement is ${st.status}`);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) throw new ApiError(400, 'Give a reason for cancelling');
  await HrmsSettlement.updateOne({ _id: st._id }, { $set: { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason.slice(0, 500) } });
  await releaseHolds(st._id);
  logAudit({ userId: actorUserId, action: 'hr.settlement.cancel', resourceType: 'employee', resourceId: String(st.employeeId), meta: { settlementId: id, number: st.number, reason } });
  return getSettlement(ws, id, reach);
}

export async function getSettlement(ws: string | null | undefined, id: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const st = await HrmsSettlement.findOne({ _id: id, taskflowOrganizationId: orgOid }).populate('employeeId', POPULATE).populate('preparedBy', 'name').populate('approvedBy', 'name').lean();
  if (!st || !reaches(reach, (st.employeeId as unknown as { _id: unknown })?._id ?? st.employeeId)) throw new ApiError(404, 'Settlement not found');
  return st;
}

/** Settlements, and leavers whose last day has come and who have none yet. */
export async function listSettlements(ws: string | null | undefined, query: { status?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter.status = String(query.status);
  const settlements = await HrmsSettlement.find(filter).select('-lines -notes').populate('employeeId', POPULATE).populate('preparedBy', 'name').populate('approvedBy', 'name').sort({ createdAt: -1 }).limit(300).lean();
  const settled = await HrmsSettlement.distinct('employeeId', { taskflowOrganizationId: orgOid, status: { $in: ['draft', 'approved', 'paid'] } });
  const leavers = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, ...employeeFilter(reach), exitDate: { $ne: null, $lte: localToday() }, _id: { $nin: settled } })
    .select('name employeeCode department exitDate exitReason currency')
    .sort({ exitDate: -1 })
    .limit(200)
    .lean();
  return { settlements, leavers };
}

// ── The letter ──────────────────────────────────────────────────────────────

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The settlement letter for the person: printable HTML (print to PDF from the browser). */
export function settlementLetterHtml(st: { number: string; status: string; currency: string; lastWorkingDay: Date; lines: SettlementLine[]; totals: { earnings: number; deductions: number; net: number }; payment?: { paidOn?: Date | null } | null }, e: { name: string; employeeCode?: string; designation?: string; joinedDate?: Date }, companyName: string) {
  const fmt = (n: number) => new Intl.NumberFormat(undefined, { style: 'currency', currency: st.currency || 'USD' }).format(n ?? 0);
  const rows = (kind: 'earning' | 'deduction') =>
    st.lines.filter((l) => l.kind === kind && !l.waived).map((l) => `<tr><td>${esc(l.name)}</td><td class="r">${fmt(l.amount)}</td></tr>`).join('') || '<tr><td class="muted">None</td><td></td></tr>';
  const net = st.totals.net;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Full and final settlement ${esc(st.number)}</title>
<style>body{font-family:Arial,sans-serif;color:#111;max-width:760px;margin:32px auto;padding:0 16px}h1{font-size:20px;margin:0}.muted{color:#666;font-size:12px}
table{width:100%;border-collapse:collapse;margin-top:8px}td,th{padding:6px 8px;border-bottom:1px solid #eee;font-size:13px;text-align:left}.r{text-align:right}
.net{margin-top:20px;padding:12px;background:#f5f5f7;border-radius:8px;font-size:16px;display:flex;justify-content:space-between}@media print{button{display:none}}</style></head><body>
<button onclick="window.print()" style="float:right">Print / Save PDF</button>
<h1>${esc(companyName)}</h1><p class="muted">Full and final settlement ${esc(st.number)}${st.status === 'paid' ? '' : ' (not yet paid)'}</p>
<p>Dear ${esc(e.name)},</p>
<p>This letter sets out the full and final settlement of your account on leaving${e.designation ? ` the role of ${esc(e.designation)}` : ''}. Your last working day was ${esc(ymd(st.lastWorkingDay))}${e.joinedDate ? `, after joining on ${esc(ymd(e.joinedDate))}` : ''}.${e.employeeCode ? ` Employee code: ${esc(e.employeeCode)}.` : ''}</p>
<b>Due to you</b><table>${rows('earning')}<tr><th>Total</th><th class="r">${fmt(st.totals.earnings)}</th></tr></table>
<p></p><b>Recovered</b><table>${rows('deduction')}<tr><th>Total</th><th class="r">${fmt(st.totals.deductions)}</th></tr></table>
<div class="net"><b>${net >= 0 ? 'Net amount payable to you' : 'Net amount you owe'}</b><b>${fmt(Math.abs(net))}</b></div>
${st.payment?.paidOn ? `<p>Settled on ${esc(ymd(st.payment.paidOn))}.</p>` : ''}
<p>Your final month's salary is paid through payroll, on its payslip. With this settlement, nothing else is due between you and the company for your employment, except as stated above.</p>
<p class="muted">This is a system-generated letter.</p></body></html>`;
}

/** The person's own settlement once approved, for Me. */
export async function mySettlement(ws: string | null | undefined, employee: { _id: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return HrmsSettlement.findOne({ taskflowOrganizationId: orgOid, employeeId: employee._id, status: { $in: ['approved', 'paid'] } }).select('number status currency lastWorkingDay lines totals payment').lean();
}
