/**
 * What the HR assistant in Me (AUT-116) can read and prepare. Every tool works on the signed-in person's own
 * employee record and nothing else: no tool takes a person, an employee or a user as input, so there is no way to
 * ask it about someone else, even for a manager (managers use My team).
 *
 * What goes to the AI provider:
 * - Leave types and balances, shifts, holidays, policies, probation dates and trainings, as they are.
 * - Pay: the person's own figures as stand-ins ([amount-1]); the provider never sees an amount, the person reads
 *   the real one in the answer. Differences between months are worked out here, never by the AI.
 * - Never: leave reasons, notes, CTC, cost rates, bank details, warnings or grievances.
 */
import mongoose from 'mongoose';
import { z } from 'zod';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { isApprovalChainEnabled } from '../../approvals/approvals.service';
import { User } from '../../auth/user.model';
import { DocumentRecord } from '../../documents/models/documentRecord.model';
import { DocumentVersion } from '../../documents/models/documentVersion.model';
import { PolicyAcceptance, myPolicies } from '../../documents/policyAcceptance';
import { leaveApproverIds } from '../../hrms/compOff.service';
import { lossOfPayDatesForMonth, type LossOfPayWhy } from '../../hrms/lossOfPay';
import type { IHrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../../hrms/models/hrmsLeaveRequest.model';
import { HrmsPayrollRun } from '../../hrms/models/hrmsPayroll.model';
import { HrmsHoliday } from '../../hrms/models/hrmsPolicy.model';
import { getBalances, listLeaveTypes, workingDaysFor } from '../../hrms/policy.service';
import { loadShiftCalendar } from '../../hrms/shiftCalendar';
import { myTrainings } from '../../hrms/training.service';
import { getAccountsSettings } from '../../ledger/ledger.service';
import type { Redactor } from '../../ai/layer/ai.sensitive';
import type { ToolSpec } from '../../ai/ask/ask.provider';
import type { AssistantDraft, AssistantSource, DraftInput } from './assistant.models';

const S = TASK_FLOW_PERMISSIONS.TASKFLOW.SELF;
const DAY = 86_400_000;
const MAX_POLICY = 20_000;
const MAX_RANGE_DAYS = 62;

export type Me = {
  orgId: string;
  userId: string;
  permissions: string[];
  employee: Pick<IHrmsEmployee, 'name' | 'department' | 'designation' | 'level' | 'employmentType' | 'status' | 'joinedDate' | 'probationEndDate' | 'probationExtensions' | 'location' | 'currency'> & {
    _id: mongoose.Types.ObjectId;
    taskflowOrganizationId: mongoose.Types.ObjectId;
    userId?: unknown;
    managerId?: unknown;
    mentorId?: unknown;
  };
  /** Today on the company's calendar, YYYY-MM-DD. */
  today: string;
};

type Tool = {
  spec: ToolSpec;
  /** Self-service rights that show it; empty: any of them. */
  needs: string[];
  input: z.ZodTypeAny;
  step: string;
  run: (me: Me, input: never, box: Box) => Promise<unknown>;
};

type Box = { source: (s: Omit<AssistantSource, 'id'>) => string; draft: (d: DraftInput) => AssistantDraft; redactor: Redactor };

const ymd = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (s: string) => new Date(`${s}T00:00:00Z`);
const keyOf = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const weekday = (s: string) => dayOf(s).toLocaleDateString('en', { weekday: 'long', timeZone: 'UTC' });
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = (description: string) => ({ type: 'string', description });
const date = (description: string) => ({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description });

async function nameOf(employeeId: unknown): Promise<string | null> {
  return employeeId && mongoose.isValidObjectId(employeeId) ? ((await HrmsEmployee.findById(employeeId).select('name').lean())?.name ?? null) : null;
}

/** Who decides this person's leave: the approval chain, or the same people the leave form notifies. */
async function leaveApprovers(me: Me): Promise<string> {
  if (await isApprovalChainEnabled(me.orgId, 'leave')) return 'Your leave goes through the leave approval chain HR set up. Its first approver sees it as soon as you send it.';
  const { ids, manager } = await leaveApproverIds(me.employee, me.userId);
  const names = (await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => u.name).filter(Boolean);
  if (!names.length) return 'No one is set up to approve your leave yet. Tell HR.';
  return manager ? `${names[0]} (your manager) approves your leave.` : `${names.join(', ')} approve${names.length === 1 ? 's' : ''} your leave (HR's leave approvers).`;
}

// ── Reading ──────────────────────────────────────────────────────────────

async function myProfile(me: Me, _input: unknown, box: Box) {
  const e = me.employee;
  const [manager, mentor] = await Promise.all([nameOf(e.managerId), nameOf(e.mentorId)]);
  return {
    source: box.source({ label: 'Your profile', link: '/me?tab=profile' }),
    name: e.name,
    designation: e.designation ?? null,
    department: e.department ?? null,
    level: e.level ?? null,
    employmentType: e.employmentType,
    status: e.status,
    joinedDate: keyOf(e.joinedDate),
    location: e.location ?? null,
    manager: manager ?? 'not set',
    mentor: mentor ?? 'not set',
  };
}

async function myLeave(me: Me, _input: unknown, box: Box) {
  const since = new Date(dayOf(me.today).getTime() - 365 * DAY);
  const [balances, types, requests, approves] = await Promise.all([
    getBalances(me.orgId, String(me.employee._id), dayOf(me.today)),
    listLeaveTypes(me.orgId, true),
    // Only dates, type and status: a reason can say why someone was ill, so it never leaves Atrium.
    HrmsLeaveRequest.find({ employeeId: me.employee._id, endDate: { $gte: since } }).select('leaveTypeId type startDate endDate days halfDay status').populate('leaveTypeId', 'name').sort({ startDate: -1 }).limit(50).lean(),
    leaveApprovers(me),
  ]);
  const pending = new Map<string, number>();
  for (const r of requests) if (r.status === 'pending' && r.leaveTypeId) pending.set(String((r.leaveTypeId as { _id?: unknown })._id), (pending.get(String((r.leaveTypeId as { _id?: unknown })._id)) ?? 0) + r.days);
  return {
    source: box.source({ label: 'Your leave', link: '/me?tab=leave' }),
    leaveYear: balances[0]?.year ?? null,
    balances: balances.map((b) => ({
      leaveTypeId: b.leaveTypeId,
      name: b.name,
      paid: b.paid,
      compOff: b.compOff,
      daysLeft: b.available === null ? 'no limit' : b.available,
      pendingDays: pending.get(b.leaveTypeId) ?? 0,
      used: b.used,
      allocatedSoFar: b.allocated,
      ...(b.compOff && 'nextExpiry' in b && b.nextExpiry ? { nextExpiry: b.nextExpiry } : {}),
    })),
    leaveTypes: types.map((t) => ({ leaveTypeId: String(t._id), name: t.name, paid: t.paid })),
    requests: requests.map((r) => ({
      leaveType: (r.leaveTypeId as { name?: string } | null)?.name ?? r.type,
      from: keyOf(r.startDate),
      to: keyOf(r.endDate),
      days: r.days,
      halfDay: Boolean(r.halfDay),
      status: r.status,
    })),
    whoApproves: approves,
  };
}

async function checkDays(me: Me, input: { from: string; to?: string }, box: Box) {
  const from = input.from;
  const to = input.to ?? input.from;
  if (to < from) throw new Error('to is before from');
  if ((dayOf(to).getTime() - dayOf(from).getTime()) / DAY > MAX_RANGE_DAYS) throw new Error(`Ask about ${MAX_RANGE_DAYS} days at most`);
  const orgOid = me.employee.taskflowOrganizationId;
  const [cal, holidays, leave, approves] = await Promise.all([
    loadShiftCalendar(orgOid, [me.employee._id], dayOf(from), dayOf(to)),
    HrmsHoliday.find({
      taskflowOrganizationId: orgOid,
      date: { $gte: new Date(dayOf(from).getTime() - DAY / 2), $lt: new Date(dayOf(to).getTime() + 1.5 * DAY) },
      $or: [{ location: null }, { location: '' }, ...(me.employee.location ? [{ location: me.employee.location }] : [])],
    }).select('date name optional').lean(),
    HrmsLeaveRequest.find({ employeeId: me.employee._id, status: { $in: ['pending', 'approved'] }, startDate: { $lte: dayOf(to) }, endDate: { $gte: dayOf(from) } })
      .select('startDate endDate status halfDay leaveTypeId')
      .populate('leaveTypeId', 'name')
      .lean(),
    leaveApprovers(me),
  ]);
  const days = [];
  for (let t = dayOf(from).getTime(); t <= dayOf(to).getTime(); t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    const plan = cal.dayPlan(me.employee._id, day);
    const holiday = holidays.find((h) => keyOf(new Date(new Date(h.date).getTime() + DAY / 2)) === day);
    const onLeave = leave.find((l) => keyOf(l.startDate)! <= day && keyOf(l.endDate)! >= day);
    days.push({
      date: day,
      weekday: weekday(day),
      workingDay: !plan.off && !(holiday && !holiday.optional),
      shift: plan.shift ? `${plan.shift.name} ${plan.shift.startTime}-${plan.shift.endTime}` : null,
      offBecause: plan.off ? (plan.shift ? 'not a working day on your shift' : 'company weekend') : null,
      holiday: holiday ? `${holiday.name}${holiday.optional ? ' (optional holiday)' : ''}` : null,
      yourLeave: onLeave ? `${(onLeave.leaveTypeId as { name?: string } | null)?.name ?? 'leave'}, ${onLeave.status}${onLeave.halfDay ? ', half day' : ''}` : null,
    });
  }
  return { source: box.source({ label: 'Your shift and holidays', link: '/me?tab=shift' }), days, whoApproves: approves };
}

const money = (n: number | null | undefined, currency: string) => `${currency} ${Number(n ?? 0).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const WHY: Record<LossOfPayWhy, string> = { absent: 'marked absent', half_day: 'marked half day', unpaid_leave: 'unpaid leave' };

type Slip = { lopDays?: number; workingDays?: number; daysNotEmployed?: number; currency?: string; gross?: number; net?: number; totalDeductions?: number; earnings?: Array<{ name?: string; amount?: number }>; deductions?: Array<{ name?: string; amount?: number }>; overtime?: unknown[]; adjustments?: Array<{ name?: string; kind?: string }> };

async function myPayslip(me: Me, input: { period?: string }, box: Box) {
  const runs = await HrmsPayrollRun.find({ taskflowOrganizationId: me.employee.taskflowOrganizationId, status: { $in: ['finalized', 'paid'] }, 'payslips.employeeId': me.employee._id })
    .select('period payslips.$')
    .sort({ period: -1 })
    .limit(36)
    .lean();
  if (!runs.length) return { payslips: 'You have no payslip yet' };
  const at = input.period ? runs.findIndex((r) => r.period === input.period) : 0;
  if (at < 0) return { payslips: `No payslip for ${input.period}. You have payslips for ${runs.map((r) => r.period).join(', ')}` };
  const slip = runs[at].payslips[0] as Slip;
  const before = runs[at + 1]?.payslips[0] as Slip | undefined;
  const cur = slip.currency ?? me.employee.currency ?? 'USD';
  const pay = (n: number | null | undefined) => box.redactor.hide('pay', 'amount', money(n, cur));
  const [y, m] = runs[at].period.split('-').map(Number);
  const lop = (await lossOfPayDatesForMonth(me.employee.taskflowOrganizationId, new Date(Date.UTC(y, m - 1, 1)), new Date(Date.UTC(y, m, 1)), me.employee._id)).get(String(me.employee._id));
  const lines = (list: Slip['earnings']) => (list ?? []).map((l) => ({ name: l.name, amount: pay(l.amount) }));
  const changes = before
    ? [
        ...(['gross', 'totalDeductions', 'net'] as const).map((k) => ({ line: k as string, now: slip[k] ?? 0, previous: before[k] ?? 0 })),
        ...[...(slip.earnings ?? []), ...(slip.deductions ?? [])].map((l) => {
          const old = [...(before.earnings ?? []), ...(before.deductions ?? [])].find((o) => o.name === l.name);
          return { line: String(l.name), now: l.amount ?? 0, previous: old?.amount ?? 0 };
        }),
      ]
        .filter((c) => Math.abs(c.now - c.previous) >= 0.005)
        .map((c) => ({ line: c.line, previous: pay(c.previous), now: pay(c.now), difference: pay(Math.abs(c.now - c.previous)), direction: c.now < c.previous ? 'lower' : 'higher' }))
    : null;
  return {
    source: box.source({ label: `Your payslip for ${runs[at].period}`, link: '/me?tab=payslips' }),
    note: 'Amounts are stand-ins: write them exactly as they are. The person sees the real amounts.',
    period: runs[at].period,
    workingDays: slip.workingDays ?? null,
    lossOfPayDays: slip.lopDays ?? 0,
    lossOfPayDates: lop ? [...lop].sort(([a], [b]) => a.localeCompare(b)).map(([day, d]) => ({ date: day, weekday: weekday(day), share: d.share, why: WHY[d.why] })) : [],
    daysNotEmployed: slip.daysNotEmployed ?? 0,
    earnings: lines(slip.earnings),
    deductions: lines(slip.deductions),
    oneOffLines: (slip.adjustments ?? []).map((a) => `${a.name} (${a.kind})`),
    overtimeEntries: slip.overtime?.length ?? 0,
    gross: pay(slip.gross),
    totalDeductions: pay(slip.totalDeductions),
    net: pay(slip.net),
    comparedWith: before ? { period: runs[at + 1].period, lossOfPayDays: before.lopDays ?? 0, daysNotEmployed: before.daysNotEmployed ?? 0, changes } : 'no earlier payslip',
    otherPeriods: runs.map((r) => r.period),
  };
}

async function listPolicies(me: Me, _input: unknown, box: Box) {
  const list = await myPolicies(me.orgId, me.employee);
  return {
    source: box.source({ label: 'Your policies', link: '/me?tab=policies' }),
    policies: list.map((p) => ({ policyId: p.documentId, title: p.title, summary: p.summary ?? '', currentVersion: p.version, you: p.status === 'accepted' ? `accepted version ${p.version}` : p.status === 'new_version' ? 'accepted an older version; a new one waits for you' : 'not accepted yet' })),
  };
}

const plain = (html: string) =>
  html
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** The text of a policy at the version the person accepted, else the current one. */
async function readPolicy(me: Me, input: { policyId: string }, box: Box) {
  const entry = (await myPolicies(me.orgId, me.employee)).find((p) => p.documentId === input.policyId);
  if (!entry) throw new Error('That policy is not one of yours. Use my_policies to see them');
  const accepted = (await PolicyAcceptance.find({ employeeId: me.employee._id, documentId: entry.documentId }).select('version').sort({ version: -1 }).limit(1).lean())[0]?.version ?? null;
  const doc = await DocumentRecord.findById(entry.documentId).select('title content version').lean();
  const old = accepted && accepted !== doc?.version ? await DocumentVersion.findOne({ documentId: entry.documentId, version: accepted }).select('title content').lean() : null;
  const version = old ? accepted! : (doc?.version ?? entry.version);
  const body = plain(String(old?.content ?? doc?.content ?? ''));
  return {
    source: box.source({ label: `${entry.title}, version ${version}`, link: `/me/policies/${entry.documentId}`, version }),
    title: entry.title,
    version,
    currentVersion: entry.version,
    youAccepted: accepted ? `version ${accepted}` : 'not yet',
    ...(old ? { note: `This is the version you accepted. Version ${entry.version} is newer and waits for you to read it.` } : {}),
    text: body.length > MAX_POLICY ? `${body.slice(0, MAX_POLICY)}\n… (the rest is on the policy page)` : body || '(The policy has no text here; it may be an attached file. Point the person to the policy page.)',
  };
}

async function myProbation(me: Me, _input: unknown, box: Box) {
  const e = me.employee;
  const end = keyOf(e.probationEndDate);
  return {
    source: box.source({ label: 'Your profile', link: '/me?tab=profile' }),
    onProbation: e.status === 'probation',
    joinedDate: keyOf(e.joinedDate),
    probationEnds: end,
    daysLeft: end && e.status === 'probation' ? Math.round((dayOf(end).getTime() - dayOf(me.today).getTime()) / DAY) : null,
    // Dates only: the reasons are HR's notes.
    extended: (e.probationExtensions ?? []).map((x) => ({ from: keyOf(x.from), to: keyOf(x.to) })),
    status: e.status === 'probation' ? (end ? 'on probation' : 'on probation, no end date set yet') : end ? 'probation finished' : 'no probation recorded',
  };
}

async function myTrainingList(me: Me, _input: unknown, box: Box) {
  const { trainings, history } = await myTrainings(me.orgId, me.employee, dayOf(me.today));
  return {
    source: box.source({ label: 'Your trainings', link: '/me?tab=training' }),
    trainings: trainings.map((t) => ({ title: t.training.title, mandatory: Boolean(t.training.mandatory), status: t.status, dueOn: keyOf(t.dueOn as Date | null), daysLeft: t.daysLeft ?? null })),
    done: history.slice(0, 20).map((h) => ({ title: h.training.title, completedOn: keyOf((h as { completedOn?: Date }).completedOn) })),
  };
}

async function expenseCategories(me: Me, _input: unknown, box: Box) {
  const settings = await getAccountsSettings(me.orgId);
  return { source: box.source({ label: 'Expense claims', link: '/me?tab=expenses' }), categories: ((settings as { expenseCategories?: string[] }).expenseCategories ?? []).filter(Boolean) };
}

// ── Preparing ────────────────────────────────────────────────────────────

async function prepareLeave(me: Me, input: { leaveTypeId: string; startDate: string; endDate?: string; halfDay?: boolean; reason?: string }, box: Box) {
  const end = input.endDate ?? input.startDate;
  if (end < input.startDate) throw new Error('endDate is before startDate');
  const type = (await listLeaveTypes(me.orgId, true)).find((t) => String(t._id) === input.leaveTypeId);
  if (!type) throw new Error('Unknown leave type. Use a leaveTypeId from my_leave');
  const halfDay = Boolean(input.halfDay) && input.startDate === end;
  const days = await workingDaysFor(me.employee.taskflowOrganizationId, dayOf(input.startDate), dayOf(end), me.employee.location, halfDay, me.employee._id);
  if (!(days > 0)) throw new Error('Those dates have no working days for this person, so there is nothing to request');
  // The form checks the rest again when they send it; here only what is worth saying before they do.
  const [balance] = (await getBalances(me.orgId, String(me.employee._id), dayOf(input.startDate))).filter((b) => b.leaveTypeId === input.leaveTypeId);
  const clash = await HrmsLeaveRequest.findOne({ employeeId: me.employee._id, status: { $in: ['pending', 'approved'] }, startDate: { $lte: dayOf(end) }, endDate: { $gte: dayOf(input.startDate) } }).select('startDate endDate status').lean();
  const warning = clash
    ? `This overlaps your ${clash.status} leave from ${keyOf(clash.startDate)} to ${keyOf(clash.endDate)}.`
    : balance && balance.available !== null && !balance.allowNegative && days > balance.available
      ? `You have ${balance.available} ${type.name} day(s) left and this needs ${days}.`
      : null;
  const draft = box.draft({ kind: 'leave', leaveTypeId: input.leaveTypeId, leaveType: type.name, startDate: input.startDate, endDate: end, halfDay, reason: (input.reason ?? '').slice(0, 1000), days, warning });
  return { draft: draft.id, prepared: `A ${type.name} request for ${days} working day(s), ${input.startDate}${end !== input.startDate ? ` to ${end}` : ''}${halfDay ? ' (half day)' : ''}.`, warning, sent: false, note: 'Nothing is sent. The person sees the filled-in form and sends it themselves. Put this draft id in give_answer.' };
}

async function prepareExpense(me: Me, input: { category?: string; description?: string; amount?: number; currency?: string; expenseDate?: string }, box: Box) {
  const draft = box.draft({
    kind: 'expense',
    category: (input.category ?? '').slice(0, 100),
    description: (input.description ?? '').slice(0, 300),
    amount: input.amount && input.amount > 0 ? input.amount : null,
    currency: (input.currency ?? '').toUpperCase().slice(0, 3),
    expenseDate: input.expenseDate ?? me.today,
  });
  return { draft: draft.id, sent: false, note: 'Nothing is sent. The person adds the receipt and sends the claim themselves. Put this draft id in give_answer.' };
}

async function prepareHrQuestion(_me: Me, input: { question: string }, box: Box) {
  const draft = box.draft({ kind: 'hr_question', question: input.question.slice(0, 2000) });
  return { draft: draft.id, sent: false, note: 'Nothing is sent. The person reads the question and sends it to HR themselves. Put this draft id in give_answer.' };
}

// ── The list ─────────────────────────────────────────────────────────────

const none = z.object({}).strict();
const TOOLS: Record<string, Tool> = {
  my_profile: {
    spec: { name: 'my_profile', description: "The person's own job details: designation, department, level, joining date, location, manager and mentor.", schema: schema({}) },
    needs: [S.PROFILE.READ], input: none, step: 'Your profile', run: myProfile,
  },
  my_leave: {
    spec: { name: 'my_leave', description: 'Their leave balances this leave year (days left, pending, used), the leave types they can request with their ids, their requests of the last year, and who approves their leave.', schema: schema({}) },
    needs: [S.LEAVE.APPLY], input: none, step: 'Your leave', run: myLeave,
  },
  check_days: {
    spec: {
      name: 'check_days',
      description: 'For each day from `from` to `to`: whether it is a working day on their shift, a holiday, or already their leave, and who approves their leave. Up to two months.',
      schema: schema({ from: date('First day, YYYY-MM-DD'), to: date('Last day, YYYY-MM-DD. Leave out for one day') }, ['from']),
    },
    needs: [], input: z.object({ from: z.string().regex(ymd), to: z.string().regex(ymd).optional() }).strict(), step: 'Your shift and holidays', run: checkDays as Tool['run'],
  },
  my_payslip: {
    spec: {
      name: 'my_payslip',
      description: 'One of their payslips (the latest unless `period` is given): loss-of-pay days with their dates and why, earnings, deductions, and what changed from the month before. Amounts are stand-ins.',
      schema: schema({ period: { type: 'string', pattern: '^\\d{4}-\\d{2}$', description: 'Month, YYYY-MM' } }),
    },
    needs: [S.PAYSLIP.READ], input: z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).optional() }).strict(), step: 'Your payslip', run: myPayslip as Tool['run'],
  },
  my_policies: {
    spec: { name: 'my_policies', description: 'The company policies assigned to them, with the version they accepted.', schema: schema({}) },
    needs: [], input: none, step: 'Your policies', run: listPolicies,
  },
  read_policy: {
    spec: { name: 'read_policy', description: 'The text of one of their policies, at the version they accepted (else the current one). Quote from it.', schema: schema({ policyId: text('policyId from my_policies') }, ['policyId']) },
    needs: [], input: z.object({ policyId: z.string().min(1) }).strict(), step: 'A policy', run: readPolicy as Tool['run'],
  },
  my_probation: {
    spec: { name: 'my_probation', description: 'Whether they are on probation, when it ends, and any extensions.', schema: schema({}) },
    needs: [], input: none, step: 'Your probation', run: myProbation,
  },
  my_trainings: {
    spec: { name: 'my_trainings', description: 'Trainings assigned to them, which are mandatory, when they are due, and what they completed.', schema: schema({}) },
    needs: [], input: none, step: 'Your trainings', run: myTrainingList,
  },
  expense_categories: {
    spec: { name: 'expense_categories', description: 'The categories an expense claim can have.', schema: schema({}) },
    needs: [S.EXPENSE.CLAIM], input: none, step: 'Expense claims', run: expenseCategories,
  },
  prepare_leave_request: {
    spec: {
      name: 'prepare_leave_request',
      description: 'Fill in a leave request for them to check and send. Only when they asked for it or said yes. It is not sent.',
      schema: schema(
        { leaveTypeId: text('leaveTypeId from my_leave'), startDate: date('First day'), endDate: date('Last day; leave out for one day'), halfDay: { type: 'boolean' }, reason: text('Only what they said; leave out otherwise') },
        ['leaveTypeId', 'startDate']
      ),
    },
    needs: [S.LEAVE.APPLY],
    input: z.object({ leaveTypeId: z.string().min(1), startDate: z.string().regex(ymd), endDate: z.string().regex(ymd).optional(), halfDay: z.boolean().optional(), reason: z.string().max(1000).optional() }).strict(),
    step: 'Preparing a leave request', run: prepareLeave as Tool['run'],
  },
  prepare_expense_claim: {
    spec: {
      name: 'prepare_expense_claim',
      description: 'Open an expense claim for them with what is known filled in (category from expense_categories). They add the receipt and send it. It is not sent.',
      schema: schema({ category: text('One of expense_categories'), description: text('What it was for'), amount: { type: 'number' }, currency: text('3 letters'), expenseDate: date('Day of the expense') }),
    },
    needs: [S.EXPENSE.CLAIM],
    input: z.object({ category: z.string().optional(), description: z.string().optional(), amount: z.number().positive().optional(), currency: z.string().max(3).optional(), expenseDate: z.string().regex(ymd).optional() }).strict(),
    step: 'Preparing an expense claim', run: prepareExpense as Tool['run'],
  },
  prepare_hr_question: {
    spec: { name: 'prepare_hr_question', description: 'Write a question to HR for them to send, when their records and policies do not answer it. It is not sent.', schema: schema({ question: text('The question, in their words, with the details HR needs') }, ['question']) },
    needs: [], input: z.object({ question: z.string().min(3).max(2000) }).strict(), step: 'Preparing a question to HR', run: prepareHrQuestion as Tool['run'],
  },
};

export const ANSWER_TOOL: ToolSpec = {
  name: 'give_answer',
  description: 'Give the answer. Call it once, at the end.',
  schema: schema(
    {
      answer: text('A few plain sentences. Cite with the source ids, e.g. [S2], right after what they back.'),
      sources: { type: 'array', items: { type: 'string' }, description: 'Ids of the sources the answer uses' },
      drafts: { type: 'array', items: { type: 'string' }, description: 'Ids of drafts you prepared that they should see' },
      unsure: { type: 'boolean', description: 'True when their records and policies do not answer it, so HR should' },
    },
    ['answer']
  ),
};
export const answerInput = z.object({ answer: z.string().min(1).max(6000), sources: z.array(z.string()).optional(), drafts: z.array(z.string()).optional(), unsure: z.boolean().optional() }).strict();

export interface AssistantBox {
  specs: ToolSpec[];
  sources: AssistantSource[];
  drafts: AssistantDraft[];
  call(name: string, input: unknown): Promise<{ text: string; isError: boolean; step: string }>;
}

export function createAssistantBox(me: Me, redactor: Redactor): AssistantBox {
  const allowed = Object.values(TOOLS).filter((t) => !t.needs.length || t.needs.some((p) => userHasPermission(me.permissions, p)));
  const sources: AssistantSource[] = [];
  const drafts: AssistantDraft[] = [];
  const box: Box = {
    redactor,
    source(s) {
      const known = sources.find((x) => x.label === s.label && x.link === s.link);
      if (known) return known.id;
      const id = `S${sources.length + 1}`;
      sources.push({ id, ...s });
      return id;
    },
    draft(d) {
      const made = { id: `D${drafts.length + 1}`, ...d } as AssistantDraft;
      drafts.push(made);
      return made;
    },
  };
  return {
    specs: [...allowed.map((t) => t.spec), ANSWER_TOOL],
    sources,
    drafts,
    async call(name, input) {
      const tool = allowed.find((t) => t.spec.name === name);
      if (!tool) return { text: `There is no tool called ${name}.`, isError: true, step: '' };
      const parsed = tool.input.safeParse(input ?? {});
      if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}. These tools only ever read the person's own records.`, isError: true, step: '' };
      try {
        return { text: JSON.stringify(await tool.run(me, parsed.data as never, box)), isError: false, step: tool.step };
      } catch (err) {
        return { text: err instanceof Error ? err.message : 'Failed', isError: true, step: tool.step };
      }
    },
  };
}
