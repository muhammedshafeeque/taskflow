/**
 * Salary advances and employee loans (AUT-187). Someone asks in Me (or HR asks for them), within the workspace's policy
 * (how much by level, how many instalments, only after probation). Someone who is neither the person nor whoever asked
 * approves it, with the approval chain when it is on. HR records the payout, which posts to the ledger as an employee
 * receivable. Each draft payroll then takes back the instalment as a deduction linked to the loan; the balance goes
 * down when the run is finalized, and what is left on exit goes to the full and final settlement (AUT-182).
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { cancelForRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { logAudit } from '../auditLogs/logAudit';
import { autoPost, postLoanPayout, postLoanRecovery } from '../ledger/ledger.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun, HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { HrmsLoan, type IHrmsLoan, type LoanStatus } from './models/hrmsLoan.model';
import { LOAN_POLICY_DEFAULTS, instalmentPlan, interestPart, limitFor, loanInterest, monthAfter, nextRecovery, type LoanPolicy } from './loans';
import { localToday } from './attendanceDay';
import { roundMoney } from '../../shared/money';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
// Amounts in the loan's currency's own decimal places (AUT-359); 2 when none is given (rates and months).
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const POPULATE = 'name employeeCode department level currency';
const PAYOUT_METHODS = ['bank_transfer', 'cash', 'cheque', 'other'] as const;
const KIND_TEXT = { advance: 'Salary advance', loan: 'Loan' } as const;

/** The workspace's policy, with defaults for anything not set. */
export async function loanPolicy(orgOid: Oid): Promise<LoanPolicy> {
  const doc = await HrmsPayrollSettings.findOne({ taskflowOrganizationId: orgOid }).select('loans').lean();
  const l = (doc?.loans ?? {}) as Partial<LoanPolicy>;
  return {
    enabled: l.enabled ?? LOAN_POLICY_DEFAULTS.enabled,
    maxInstalments: l.maxInstalments ?? LOAN_POLICY_DEFAULTS.maxInstalments,
    afterProbationOnly: l.afterProbationOnly ?? LOAN_POLICY_DEFAULTS.afterProbationOnly,
    interestRate: l.interestRate ?? LOAN_POLICY_DEFAULTS.interestRate,
    limits: l.limits?.length ? l.limits.map((x) => ({ level: x.level ?? '', maxMonthsOfPay: Number(x.maxMonthsOfPay) || 0 })) : LOAN_POLICY_DEFAULTS.limits,
  };
}

/** Check and tidy the policy part of payroll settings. */
export function cleanLoanPolicy(input: Record<string, unknown>): Record<string, unknown> {
  const $set: Record<string, unknown> = {};
  if (input.enabled !== undefined) $set['loans.enabled'] = Boolean(input.enabled);
  if (input.afterProbationOnly !== undefined) $set['loans.afterProbationOnly'] = Boolean(input.afterProbationOnly);
  if (input.maxInstalments !== undefined) {
    const n = Number(input.maxInstalments);
    if (!Number.isInteger(n) || n < 1 || n > 60) throw new ApiError(400, 'Most instalments must be a whole number from 1 to 60');
    $set['loans.maxInstalments'] = n;
  }
  if (input.interestRate !== undefined) {
    const r = Number(input.interestRate);
    if (!Number.isFinite(r) || r < 0 || r > 100) throw new ApiError(400, 'Interest rate must be between 0 and 100 percent a year');
    $set['loans.interestRate'] = round2(r);
  }
  if (input.limits !== undefined) {
    if (!Array.isArray(input.limits) || input.limits.length > 30) throw new ApiError(400, 'Up to 30 limits');
    const limits = (input.limits as Array<Record<string, unknown>>).map((x) => ({ level: String(x.level ?? '').trim().slice(0, 60), maxMonthsOfPay: Number(x.maxMonthsOfPay) }));
    if (limits.some((x) => !Number.isFinite(x.maxMonthsOfPay) || x.maxMonthsOfPay < 0 || x.maxMonthsOfPay > 60)) throw new ApiError(400, 'Each limit is 0 to 60 months of net pay');
    const levels = limits.map((x) => x.level.toLowerCase());
    if (new Set(levels).size !== levels.length) throw new ApiError(400, 'Give each level one limit');
    $set['loans.limits'] = limits.map((x) => ({ ...x, maxMonthsOfPay: round2(x.maxMonthsOfPay) }));
  }
  return $set;
}

/** Net pay for a month: the latest finalized payslip in their currency, else their monthly CTC. */
export async function monthlyNetPay(e: { _id: unknown; taskflowOrganizationId: unknown; annualCtc?: number | null; currency?: string | null }): Promise<number> {
  const run = await HrmsPayrollRun.findOne({ taskflowOrganizationId: e.taskflowOrganizationId, status: { $in: ['finalized', 'paid'] }, 'payslips.employeeId': e._id })
    .select('period payslips.$')
    .sort({ period: -1 })
    .lean();
  const slip = run?.payslips?.[0];
  if (slip && (slip.currency || 'USD') === (e.currency || 'USD') && (slip.net ?? 0) > 0) return round2(slip.net!, e.currency);
  return round2((e.annualCtc ?? 0) / 12, e.currency);
}

/** What someone still owes on advances and loans already paid out, plus what is approved and not yet paid. */
async function owing(employeeId: unknown, excludeId?: unknown, currency?: string | null): Promise<number> {
  const open = await HrmsLoan.find({ employeeId, status: { $in: ['pending', 'approved', 'active'] }, ...(excludeId ? { _id: { $ne: excludeId } } : {}) }).select('amount balance status').lean();
  return round2(open.reduce((t, l) => t + (l.status === 'active' ? l.balance : l.amount), 0), currency);
}

async function nextLoanNumber(orgOid: Oid): Promise<string> {
  const { BillingNumberCounter } = await import('../billing/models/billingNumberCounter.model');
  const c = await BillingNumberCounter.findOneAndUpdate({ taskflowOrganizationId: orgOid, scope: 'hr_loan:LN-' }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return `LN-${String(c!.seq).padStart(4, '0')}`;
}

/** Who decides without a chain: people who approve payroll, never the person or whoever asked. */
async function approverIds(orgId: string, employee: { userId?: unknown }, requestedBy: string) {
  const own = employee.userId ? String(employee.userId) : '';
  return (await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.HR.PAYROLL.APPROVE, orgId)).filter((u) => u !== own && u !== requestedBy);
}

/** The policy check for one request: on, past probation, instalments within the most allowed, and within the limit. */
async function checkPolicy(orgOid: Oid, e: InstanceType<typeof HrmsEmployee> | Record<string, unknown>, amount: number, instalments: number, policy: LoanPolicy) {
  const emp = e as { _id: unknown; taskflowOrganizationId: unknown; status?: string; probationEndDate?: Date | null; level?: string | null; annualCtc?: number; currency?: string };
  if (!policy.enabled) throw new ApiError(400, 'Advances and loans are turned off in payroll settings');
  if (policy.afterProbationOnly && (emp.status === 'probation' || (emp.probationEndDate && new Date(emp.probationEndDate) >= localToday()))) {
    throw new ApiError(400, 'Advances and loans can be asked for once probation is over');
  }
  if (instalments > policy.maxInstalments) throw new ApiError(400, `At most ${policy.maxInstalments} instalments`);
  const months = limitFor(policy, emp.level);
  const net = await monthlyNetPay(emp);
  const cur = emp.currency || 'USD';
  const limit = round2(months * net, cur);
  const already = await owing(emp._id, undefined, cur);
  if (round2(already + amount, cur) > limit) {
    const left = Math.max(0, round2(limit - already, cur));
    throw new ApiError(400, `This is over the limit of ${months} month${months === 1 ? '' : 's'} of net pay (${limit} ${emp.currency || 'USD'})${already ? `, and ${already} is already owed or asked for` : ''}. You can ask for up to ${left}.`);
  }
}

export async function listLoans(workspaceId: string | null | undefined, query: { status?: string; employeeId?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter.status = String(query.status);
  if (query.employeeId) {
    if (!reaches(reach, query.employeeId)) return [];
    filter.employeeId = query.employeeId;
  }
  return HrmsLoan.find(filter).populate('employeeId', POPULATE).populate('requestedBy', 'name').populate('decidedBy', 'name').sort({ createdAt: -1 }).limit(500).lean();
}

/** The person's own advances and loans, with what they may still ask for. */
export async function myLoans(workspaceId: string | null | undefined, employee: { _id: unknown; taskflowOrganizationId: unknown; level?: string | null; annualCtc?: number; currency?: string; status?: string; probationEndDate?: Date | null }) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const [loans, policy] = await Promise.all([HrmsLoan.find({ taskflowOrganizationId: orgOid, employeeId: employee._id }).sort({ createdAt: -1 }).limit(100).lean(), loanPolicy(orgOid)]);
  const months = limitFor(policy, employee.level);
  const cur = employee.currency || 'USD';
  const limit = round2(months * (await monthlyNetPay(employee)), cur);
  const owed = await owing(employee._id, undefined, cur);
  const onProbation = policy.afterProbationOnly && (employee.status === 'probation' || Boolean(employee.probationEndDate && new Date(employee.probationEndDate) >= localToday()));
  return {
    loans,
    policy: { enabled: policy.enabled, maxInstalments: policy.maxInstalments, interestRate: policy.interestRate, monthsOfPay: months, limit, available: Math.max(0, round2(limit - owed, cur)), currency: employee.currency || 'USD', onProbation },
  };
}

/** Ask for an advance or a loan. `actorUserId` asks: the person, or HR for them. */
export async function requestLoan(
  workspaceId: string | null | undefined,
  input: { employeeId?: unknown; kind?: unknown; amount?: unknown; instalments?: unknown; reason?: unknown },
  actorUserId: string,
  reach: Reach = null
) {
  assertReaches(reach, input.employeeId);
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(input.employeeId)) throw new ApiError(404, 'Employee not found');
  const e = await HrmsEmployee.findOne({ _id: input.employeeId, taskflowOrganizationId: orgOid }).lean();
  if (!e || e.status === 'terminated') throw new ApiError(404, 'Employee not found');
  const kind = input.kind === 'loan' ? 'loan' : 'advance';
  const amount = round2(Number(input.amount), e.currency || 'USD');
  if (!(amount > 0)) throw new ApiError(400, 'Amount must be more than zero');
  const instalments = Number(input.instalments ?? 1);
  if (!Number.isInteger(instalments) || instalments < 1) throw new ApiError(400, 'Instalments must be a whole number from 1');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Say what it is for');
  const policy = await loanPolicy(orgOid);
  await checkPolicy(orgOid, e, amount, instalments, policy);

  const interestRate = kind === 'loan' ? policy.interestRate : 0;
  const interest = loanInterest(amount, interestRate, instalments, e.currency || 'USD');
  const total = round2(amount + interest, e.currency || 'USD');
  const loan = await HrmsLoan.create({
    taskflowOrganizationId: orgOid,
    employeeId: e._id,
    number: await nextLoanNumber(orgOid),
    kind,
    amount,
    currency: e.currency || 'USD',
    reason: reason.slice(0, 1000),
    instalments,
    interestRate,
    interest,
    totalRepayable: total,
    instalmentAmount: instalmentPlan(total, instalments, e.currency || 'USD')[0],
    balance: total,
    status: 'pending',
    requestedBy: actorUserId,
  });
  logAudit({ userId: actorUserId, action: 'hr.loan.request', resourceType: 'employee', resourceId: String(e._id), meta: { loanId: String(loan._id), number: loan.number, kind, amount, instalments } });

  if (await isApprovalChainEnabled(orgId, 'loan')) {
    try {
      await submitForApproval(orgId, 'loan', String(loan._id), actorUserId);
    } catch (err) {
      await HrmsLoan.deleteOne({ _id: loan._id });
      throw err;
    }
  } else {
    const ids = await approverIds(orgId, e, actorUserId);
    if (!ids.length) {
      await HrmsLoan.deleteOne({ _id: loan._id });
      throw new ApiError(400, 'Nobody else can approve advances and loans yet. Ask an administrator to give someone the approve payroll permission.');
    }
    await Promise.all(
      ids.map((userId) =>
        notifyUser({ userId, eventKey: 'approval_requested', title: `${KIND_TEXT[kind]}: ${e.name}`, body: `${loan.number}, ${amount} ${loan.currency} over ${instalments} instalment(s)`, link: '/hrms/loans' }).catch(() => undefined)
      )
    );
  }
  return HrmsLoan.findById(loan._id).populate('employeeId', POPULATE).lean();
}

type Decision = 'approved' | 'rejected' | 'cancelled';
type Terms = { instalments?: unknown; interestRate?: unknown; note?: unknown };

/** Approve, reject or cancel. With the loan chain on, approve and reject act on the chain. */
export async function decideLoan(workspaceId: string | null | undefined, id: string, status: Decision, actor: { userId: string; permissions?: string[] }, terms: Terms = {}, reach: Reach = null) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!['approved', 'rejected', 'cancelled'].includes(status)) throw new ApiError(400, 'Status must be approved, rejected or cancelled');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Advance or loan not found');
  const loan = await HrmsLoan.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('employeeId status').lean();
  if (!loan || !reaches(reach, loan.employeeId)) throw new ApiError(404, 'Advance or loan not found');
  if (loan.status === 'pending' && (await isApprovalChainEnabled(orgId, 'loan'))) {
    if (status === 'cancelled') {
      await cancelForRecord(orgId, 'loan', id, actor.userId, 'Advance or loan cancelled');
    } else {
      await decideForRecord(orgId, 'loan', id, actor, status === 'approved' ? 'approve' : 'reject', terms.note ? String(terms.note) : undefined);
      return HrmsLoan.findById(id).populate('employeeId', POPULATE).lean();
    }
  }
  return applyLoanDecision(id, orgId, status, actor.userId, terms);
}

/** Write a decision. Used directly by the approval engine. Neither the person nor whoever asked can decide it. */
export async function applyLoanDecision(id: string, workspaceId: string | null | undefined, status: Decision, userId: string, terms: Terms = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const loan = await HrmsLoan.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!loan) throw new ApiError(404, 'Advance or loan not found');
  const e = await HrmsEmployee.findById(loan.employeeId).select('name userId').lean();
  if (status !== 'cancelled') {
    if (e?.userId && String(e.userId) === userId) throw new ApiError(403, 'You cannot approve or reject your own advance or loan');
    if (String(loan.requestedBy) === userId) throw new ApiError(403, 'You asked for this advance or loan, so someone else must approve or reject it');
  }
  // Pending can go anywhere; approved and unpaid can still be cancelled.
  const allowed: Record<LoanStatus, Decision[]> = { pending: ['approved', 'rejected', 'cancelled'], approved: ['cancelled'], rejected: [], cancelled: [], active: [], closed: [] };
  if (!allowed[loan.status].includes(status)) {
    throw new ApiError(409, loan.status === 'active' || loan.status === 'closed' ? 'This has been paid out; change its recovery instead' : `This is already ${loan.status} and can't be ${status}`);
  }
  const $set: Record<string, unknown> = { status, decidedBy: userId, decidedAt: new Date(), ...(terms.note ? { decisionNote: String(terms.note).slice(0, 500) } : {}) };
  if (status === 'approved' && (terms.instalments !== undefined || terms.interestRate !== undefined)) {
    // The approver may agree to other terms: fewer or more instalments, or another interest rate.
    const policy = await loanPolicy(orgOid);
    const instalments = terms.instalments !== undefined && terms.instalments !== '' ? Number(terms.instalments) : loan.instalments;
    if (!Number.isInteger(instalments) || instalments < 1 || instalments > policy.maxInstalments) throw new ApiError(400, `Instalments must be 1 to ${policy.maxInstalments}`);
    const rate = terms.interestRate !== undefined && terms.interestRate !== '' ? Number(terms.interestRate) : loan.interestRate;
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new ApiError(400, 'Interest rate must be between 0 and 100 percent a year');
    const interest = loanInterest(loan.amount, rate, instalments, loan.currency);
    const total = round2(loan.amount + interest, loan.currency);
    Object.assign($set, { instalments, interestRate: round2(rate), interest, totalRepayable: total, balance: total, instalmentAmount: instalmentPlan(total, instalments, loan.currency)[0] });
  }
  const won = await HrmsLoan.updateOne({ _id: loan._id, status: loan.status }, { $set });
  if (!won.modifiedCount) throw new ApiError(409, 'This has just been changed by someone else');
  logAudit({ userId, action: `hr.loan.${status}`, resourceType: 'employee', resourceId: String(loan.employeeId), meta: { loanId: id, number: loan.number } });
  if (e?.userId && String(e.userId) !== userId) {
    void notifyUser({ userId: String(e.userId), eventKey: 'approval_decided', title: `${KIND_TEXT[loan.kind]} ${status}`, body: `${loan.number}: ${loan.amount} ${loan.currency}`, link: '/me?tab=payslips' }).catch(() => undefined);
  }
  return HrmsLoan.findById(loan._id).populate('employeeId', POPULATE).lean();
}

/** HR records that an approved advance or loan was paid out. It posts to the ledger, and recovery starts next month. */
export async function recordPayout(
  workspaceId: string | null | undefined,
  id: string,
  input: { method?: unknown; reference?: unknown; paidOn?: unknown; startPeriod?: unknown },
  actorUserId: string,
  reach: Reach = null
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Advance or loan not found');
  const loan = await HrmsLoan.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!loan || !reaches(reach, loan.employeeId)) throw new ApiError(404, 'Advance or loan not found');
  if (loan.status !== 'approved') throw new ApiError(409, loan.status === 'pending' ? 'Approve it before paying it out' : `This is ${loan.status}, so it can't be paid out`);
  const method = PAYOUT_METHODS.includes(input.method as never) ? (input.method as (typeof PAYOUT_METHODS)[number]) : null;
  if (!method) throw new ApiError(400, 'Say how it was paid: bank transfer, cash, cheque or other');
  const paidOn = input.paidOn ? new Date(String(input.paidOn)) : new Date();
  if (Number.isNaN(paidOn.getTime())) throw new ApiError(400, 'Paid on must be a date');
  const startPeriod = input.startPeriod ? String(input.startPeriod) : monthAfter(paidOn);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(startPeriod)) throw new ApiError(400, 'First recovery month must be YYYY-MM');
  const won = await HrmsLoan.updateOne(
    { _id: loan._id, status: 'approved' },
    { $set: { status: 'active', startPeriod, payout: { method, reference: String(input.reference ?? '').trim().slice(0, 120) || undefined, paidOn, recordedBy: actorUserId, recordedAt: new Date() } } }
  );
  if (!won.modifiedCount) throw new ApiError(409, 'This has just been changed by someone else');
  logAudit({ userId: actorUserId, action: 'hr.loan.payout', resourceType: 'employee', resourceId: String(loan.employeeId), meta: { loanId: id, number: loan.number, method, amount: loan.amount } });
  autoPost(() => postLoanPayout(orgId, id), `loan payout ${loan.number}`);
  return HrmsLoan.findById(loan._id).populate('employeeId', POPULATE).lean();
}

/** Pause or restart recovery, or change the instalment or the month it starts, always with a reason. */
export async function changeRecovery(
  workspaceId: string | null | undefined,
  id: string,
  input: { paused?: unknown; instalmentAmount?: unknown; startPeriod?: unknown; reason?: unknown },
  actorUserId: string,
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Advance or loan not found');
  const loan = await HrmsLoan.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!loan || !reaches(reach, loan.employeeId)) throw new ApiError(404, 'Advance or loan not found');
  if (loan.status !== 'active') throw new ApiError(409, 'Only an advance or loan that has been paid out and not fully recovered can change its recovery');
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) throw new ApiError(400, 'Give a reason for the change');
  const $set: Record<string, unknown> = {};
  const what: string[] = [];
  if (input.paused !== undefined && Boolean(input.paused) !== loan.recoveryPaused) {
    $set.recoveryPaused = Boolean(input.paused);
    what.push(input.paused ? 'Recovery paused' : 'Recovery restarted');
  }
  if (input.instalmentAmount !== undefined && input.instalmentAmount !== '') {
    const a = round2(Number(input.instalmentAmount), loan.currency);
    if (!(a > 0)) throw new ApiError(400, 'The instalment must be more than zero');
    if (a !== loan.instalmentAmount) {
      $set.instalmentAmount = a;
      what.push(`Instalment ${loan.instalmentAmount} → ${a}`);
    }
  }
  if (input.startPeriod !== undefined && input.startPeriod !== '') {
    const p = String(input.startPeriod);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) throw new ApiError(400, 'First recovery month must be YYYY-MM');
    if (p !== loan.startPeriod) {
      $set.startPeriod = p;
      what.push(`Recovery from ${p}`);
    }
  }
  if (!what.length) throw new ApiError(400, 'Nothing to change');
  const change = { at: new Date(), by: new mongoose.Types.ObjectId(actorUserId), what: what.join('; '), reason: reason.slice(0, 500) };
  await HrmsLoan.updateOne({ _id: loan._id }, { $set, $push: { changes: change } });
  logAudit({ userId: actorUserId, action: 'hr.loan.recovery_change', resourceType: 'employee', resourceId: String(loan.employeeId), meta: { loanId: id, number: loan.number, change: change.what, reason: change.reason } });
  return HrmsLoan.findById(loan._id).populate('employeeId', POPULATE).lean();
}

// ── Payroll ─────────────────────────────────────────────────────────────────

export type LoanRecoveryLine = { loanId: Oid; number: string; amount: number; interest: number };

/**
 * Hold this month's instalment of everyone's active advances and loans for this draft run, and let go of what it held
 * before. What another draft holds is left out of what can be taken, so one instalment is never taken twice.
 */
export async function holdLoanRecoveries(orgOid: Oid, runId: Oid, period: string, employees: Array<{ _id: unknown; currency?: string | null; exitDate?: Date | null }>): Promise<Map<string, LoanRecoveryLine[]>> {
  await HrmsLoan.updateMany({ taskflowOrganizationId: orgOid, 'recoveries.payrollRunId': runId }, { $pull: { recoveries: { payrollRunId: runId, status: 'held' } } });
  const ids = employees.map((e) => e._id as Oid);
  const loans = await HrmsLoan.find({ taskflowOrganizationId: orgOid, employeeId: { $in: ids }, status: 'active', recoveryPaused: false, startPeriod: { $lte: period } }).sort({ createdAt: 1 }).lean();
  const currencyOf = new Map(employees.map((e) => [String(e._id), e.currency || 'USD']));
  const out = new Map<string, LoanRecoveryLine[]>();
  for (const l of loans) {
    // Paid in the payslip's currency only; a loan in another currency is recovered by hand or on exit.
    if ((currencyOf.get(String(l.employeeId)) ?? 'USD') !== l.currency) continue;
    const heldElsewhere = round2(l.recoveries.filter((r) => r.status === 'held').reduce((t, r) => t + r.amount, 0), l.currency);
    const amount = nextRecovery(l.instalmentAmount, round2(l.balance - heldElsewhere, l.currency), l.currency);
    if (!amount) continue;
    const interest = interestPart(amount, l.interest, l.totalRepayable, l.currency);
    const held = await HrmsLoan.updateOne(
      { _id: l._id, status: 'active', 'recoveries.payrollRunId': { $ne: runId } },
      { $push: { recoveries: { payrollRunId: runId, period, amount, interest, status: 'held', at: new Date() } } }
    );
    if (!held.modifiedCount) continue;
    const line = { loanId: l._id, number: l.number, amount, interest };
    out.set(String(l.employeeId), [...(out.get(String(l.employeeId)) ?? []), line]);
  }
  return out;
}

/** Payslip deduction lines, one per advance or loan. */
export function loanDeductions(lines: LoanRecoveryLine[], kinds: Map<string, 'advance' | 'loan'> = new Map()) {
  return lines.map((l) => ({ name: `${kinds.get(String(l.loanId)) === 'loan' ? 'Loan' : 'Advance'} recovery ${l.number}`, amount: l.amount, kind: 'deduction' as const }));
}

/** Before finalizing: what the payslips take back must be exactly what the run holds. */
export async function assertLoansUnchanged(run: { _id: unknown; payslips: Array<{ loanRecoveries?: Array<{ loanId?: unknown; amount?: number | null }> | null }> }) {
  const listed = run.payslips.flatMap((p) => (p.loanRecoveries ?? []).map((l) => `${l.loanId}:${l.amount}`)).sort();
  const loans = await HrmsLoan.find({ 'recoveries.payrollRunId': run._id }).select('recoveries').lean();
  const held = loans.flatMap((l) => l.recoveries.filter((r) => String(r.payrollRunId) === String(run._id) && r.status === 'held').map((r) => `${l._id}:${r.amount}`)).sort();
  const changed = await HrmsLoan.exists({ _id: { $in: loans.map((l) => l._id) }, $or: [{ status: { $ne: 'active' } }, { recoveryPaused: true }] });
  if (listed.join() !== held.join() || changed) throw new ApiError(409, 'Advances or loans changed since this draft was calculated. Recalculate the draft, then finalize.');
}

/** When a run is finalized: what it held is recovered, and each balance goes down; a loan paid off is closed. */
export async function markLoansRecovered(runId: unknown, by?: string) {
  const loans = await HrmsLoan.find({ 'recoveries.payrollRunId': runId }).lean();
  for (const l of loans) {
    const mine = l.recoveries.filter((r) => String(r.payrollRunId) === String(runId) && r.status === 'held');
    const taken = round2(mine.reduce((t, r) => t + r.amount, 0), l.currency);
    if (!taken) continue;
    const balance = Math.max(0, round2(l.balance - taken, l.currency));
    await HrmsLoan.updateOne(
      { _id: l._id },
      {
        $set: { 'recoveries.$[r].status': 'recovered', 'recoveries.$[r].at': new Date(), balance, ...(balance === 0 ? { status: 'closed', closedAt: new Date() } : {}) },
      },
      { arrayFilters: [{ 'r.payrollRunId': runId, 'r.status': 'held' }] }
    );
    logAudit({ userId: by, action: 'hr.loan.recovered', resourceType: 'employee', resourceId: String(l.employeeId), meta: { loanId: String(l._id), number: l.number, amount: taken, balance, payrollRunId: String(runId) } });
  }
}

/** When a run is paid: one journal per currency moving what it recovered to employee advances (and interest). */
export function postLoanRecoveries(orgId: string, run: { _id: unknown; period: string; payslips: Array<{ currency?: string | null; loanRecoveries?: Array<{ amount?: number | null; interest?: number | null }> | null }> }) {
  const by = new Map<string, { principal: number; interest: number }>();
  for (const p of run.payslips) {
    for (const l of p.loanRecoveries ?? []) {
      const c = p.currency || 'USD';
      const t = by.get(c) ?? { principal: 0, interest: 0 };
      t.principal = round2(t.principal + (l.amount ?? 0) - (l.interest ?? 0), c);
      t.interest = round2(t.interest + (l.interest ?? 0), c);
      by.set(c, t);
    }
  }
  for (const [currency, t] of by) {
    autoPost(() => postLoanRecovery(orgId, { sourceId: `${run._id}:loans:${currency}`, period: run.period, ...t }, currency), `loan recovery ${run.period} ${currency}`);
  }
}

/** Advances and loans someone still owes, for their full and final settlement (AUT-182). */
export async function outstandingLoans(orgOid: Oid, employeeId: unknown): Promise<Array<Pick<IHrmsLoan, '_id' | 'number' | 'kind' | 'balance' | 'currency' | 'interest' | 'totalRepayable'> & { held: number }>> {
  const loans = await HrmsLoan.find({ taskflowOrganizationId: orgOid, employeeId, status: 'active', balance: { $gt: 0 } }).sort({ createdAt: 1 }).lean();
  return loans.map((l) => ({ _id: l._id, number: l.number, kind: l.kind, balance: l.balance, currency: l.currency, interest: l.interest, totalRepayable: l.totalRepayable, held: round2(l.recoveries.filter((r) => r.status === 'held').reduce((t, r) => t + r.amount, 0), l.currency) }));
}
