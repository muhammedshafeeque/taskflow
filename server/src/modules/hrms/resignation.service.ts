/**
 * AUT-181: resignation from Me.
 *
 * 1. The person resigns: a reason from the workspace's list, comments and the last day they ask for. Their notice
 *    period (their own, else the workspace default) gives the default last day.
 * 2. Their manager responds: accept, discuss, or try to retain. Retaining closes the resignation (the person stays).
 * 3. HR accepts it with the agreed last working day. A notice shortfall is recovered in the final payroll run or
 *    waived. The exit date is set (sign-in closes after the last day, by the hourly exit job), and the offboarding
 *    checklist starts.
 * 4. The person can withdraw until HR accepts.
 * 5. An exit interview opens a few days before the last day; only HR sees the answers. Reasons feed attrition.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { type Reach, assertReaches, employeeFilter } from './dataScope';
import { attendanceDay, localToday } from './attendanceDay';
import { directReportIds, managerUserIdOf } from './managers';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsExitSettings, HrmsResignation } from './models/hrmsResignation.model';
import { HrmsChecklistTemplate } from './models/hrmsPeople.model';
import { HrmsPayrollAdjustment } from './models/hrmsPayrollAdjustment.model';
import { startChecklist } from './people.service';
import { getOpenWork } from './exit.service';
import { cancelForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const day = (d: Date) => d.toISOString().slice(0, 10);
const daysBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / DAY);

export const DEFAULT_REASONS = ['Better opportunity', 'Compensation', 'Career growth', 'Relocation', 'Personal or family', 'Health', 'Further studies', 'Work environment', 'Manager or team', 'Other'];
export const DEFAULT_QUESTIONS = [
  'What made you decide to leave?',
  'What did you like most about working here?',
  'What would you change?',
  'How well did your manager support you?',
  'Would you recommend us as a place to work? Why or why not?',
];

export async function getExitSettings(ws: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const doc = await HrmsExitSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  return {
    defaultNoticePeriodDays: doc?.defaultNoticePeriodDays ?? 30,
    noticeByLevel: (doc?.noticeByLevel ?? []).map((l) => ({ level: String(l.level ?? ''), days: Number(l.days ?? 0) })),
    reasons: doc?.reasons?.length ? doc.reasons : DEFAULT_REASONS,
    exitInterviewQuestions: doc?.exitInterviewQuestions?.length ? doc.exitInterviewQuestions : DEFAULT_QUESTIONS,
    exitInterviewDaysBefore: doc?.exitInterviewDaysBefore ?? 5,
  };
}

const cleanList = (v: unknown, max: number, len: number) =>
  Array.isArray(v) ? [...new Set(v.map((s) => String(s).trim().slice(0, len)).filter(Boolean))].slice(0, max) : undefined;

export async function updateExitSettings(ws: string | null | undefined, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const $set: Record<string, unknown> = {};
  if (input.defaultNoticePeriodDays !== undefined) {
    const n = Number(input.defaultNoticePeriodDays);
    if (!Number.isInteger(n) || n < 0 || n > 365) throw new ApiError(400, 'Notice period must be a whole number of days from 0 to 365');
    $set.defaultNoticePeriodDays = n;
  }
  if (input.exitInterviewDaysBefore !== undefined) {
    const n = Number(input.exitInterviewDaysBefore);
    if (!Number.isInteger(n) || n < 0 || n > 60) throw new ApiError(400, 'Days before the last day must be from 0 to 60');
    $set.exitInterviewDaysBefore = n;
  }
  if (input.noticeByLevel !== undefined) {
    if (!Array.isArray(input.noticeByLevel)) throw new ApiError(400, 'Send notice by level as a list');
    const rows = (input.noticeByLevel as Array<{ level?: unknown; days?: unknown }>).map((l) => ({ level: String(l.level ?? '').trim().slice(0, 60), days: Number(l.days) })).filter((l) => l.level);
    const bad = rows.find((l) => !Number.isInteger(l.days) || l.days < 0 || l.days > 365);
    if (bad) throw new ApiError(400, `Notice for ${bad.level} must be a whole number of days from 0 to 365`);
    const seen = new Set<string>();
    for (const l of rows) {
      if (seen.has(l.level.toLowerCase())) throw new ApiError(400, `${l.level} is listed twice`);
      seen.add(l.level.toLowerCase());
    }
    $set.noticeByLevel = rows.slice(0, 50);
  }
  const reasons = cleanList(input.reasons, 30, 80);
  if (reasons) {
    if (!reasons.length) throw new ApiError(400, 'Keep at least one reason');
    $set.reasons = reasons;
  }
  const questions = cleanList(input.exitInterviewQuestions, 20, 300);
  if (questions) $set.exitInterviewQuestions = questions;
  await HrmsExitSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set }, { upsert: true });
  return getExitSettings(ws);
}

type Employee = { _id: unknown; taskflowOrganizationId: unknown; name?: string; userId?: unknown; managerId?: unknown; noticePeriodDays?: number | null; level?: string | null };

/** The person's own notice period, else their level's (AUT-325), else the workspace default. */
export function noticeFor(employee: Pick<Employee, 'noticePeriodDays' | 'level'>, settings: { defaultNoticePeriodDays: number; noticeByLevel: Array<{ level: string; days: number }> }): number {
  if (employee.noticePeriodDays != null) return employee.noticePeriodDays;
  const level = String(employee.level ?? '').trim().toLowerCase();
  const byLevel = level ? settings.noticeByLevel.find((l) => l.level.toLowerCase() === level) : undefined;
  return byLevel ? byLevel.days : settings.defaultNoticePeriodDays;
}

async function hrPeople(orgId: string) {
  return usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.HR.EMPLOYEE.UPDATE, orgId).catch(() => [] as string[]);
}
function tell(userIds: Array<unknown>, title: string, body: string, link: string) {
  for (const id of new Set(userIds.filter(Boolean).map(String))) {
    void notifyUser({ userId: id, eventKey: 'approval_decided', title, body, link }).catch(() => undefined);
  }
}

/** What the person sees of their resignation: everything but the exit interview answers' text stays theirs too. */
function forEmployee(r: Record<string, any> | null) {
  if (!r) return null;
  return { ...r, exitInterview: r.exitInterview ? { opensOn: r.exitInterview.opensOn, submittedAt: r.exitInterview.submittedAt ?? null } : null };
}

export async function myResignation(employee: Employee) {
  const r = await HrmsResignation.findOne({ employeeId: employee._id, status: { $in: ['submitted', 'accepted'] } }).sort({ createdAt: -1 }).lean();
  const settings = await getExitSettings(String(employee.taskflowOrganizationId));
  const notice = noticeFor(employee, settings);
  return {
    resignation: forEmployee(r as never),
    reasons: settings.reasons,
    noticePeriodDays: notice,
    defaultLastDay: day(new Date(localToday().getTime() + notice * DAY)),
    exitInterviewQuestions: r?.status === 'accepted' ? settings.exitInterviewQuestions : [],
  };
}

export async function resign(employee: Employee, input: { reason?: unknown; comments?: unknown; requestedLastDay?: unknown }, userId: string) {
  const orgId = String(employee.taskflowOrganizationId);
  if (await HrmsResignation.exists({ employeeId: employee._id, status: { $in: ['submitted', 'accepted'] } })) {
    throw new ApiError(409, 'You already have a resignation in progress');
  }
  const settings = await getExitSettings(orgId);
  const reason = String(input.reason ?? '').trim();
  if (!settings.reasons.includes(reason)) throw new ApiError(400, 'Choose a reason from the list');
  const today = localToday();
  const notice = noticeFor(employee, settings);
  const noticeLastDay = new Date(today.getTime() + notice * DAY);
  const requested = input.requestedLastDay ? attendanceDay(input.requestedLastDay) : noticeLastDay;
  if (requested.getTime() < today.getTime()) throw new ApiError(400, 'The last day can’t be in the past');
  const doc = await HrmsResignation.create({
    taskflowOrganizationId: employee.taskflowOrganizationId,
    employeeId: employee._id,
    reason,
    comments: String(input.comments ?? '').slice(0, 2000),
    submittedAt: new Date(),
    requestedLastDay: requested,
    noticePeriodDays: notice,
    noticeLastDay,
  });
  // With a chain on, it is approved there before HR accepts it (AUT-325).
  if (await isApprovalChainEnabled(orgId, 'resignation')) {
    doc.set('approval', { status: 'pending' });
    await doc.save();
    try {
      await submitForApproval(orgId, 'resignation', String(doc._id), userId);
    } catch (err) {
      await HrmsResignation.deleteOne({ _id: doc._id });
      throw err;
    }
  }
  logAudit({ userId, action: 'hrms.resignation.submitted', resourceType: 'hrms_resignation', resourceId: String(doc._id), meta: { employeeId: String(employee._id), reason, requestedLastDay: day(requested) } });
  const manager = await managerUserIdOf(employee);
  tell([manager], `${employee.name} has resigned`, `Requested last day: ${day(requested)}. Accept, discuss or try to retain them.`, '/me?tab=team');
  tell(await hrPeople(orgId), `${employee.name} has resigned`, `Requested last day ${day(requested)}; notice ${notice} days.`, '/hrms/resignations');
  return forEmployee(doc.toObject() as never);
}

export async function withdraw(employee: Employee, userId: string) {
  const r = await HrmsResignation.findOneAndUpdate(
    { employeeId: employee._id, status: 'submitted' },
    { $set: { status: 'withdrawn', withdrawnAt: new Date() } },
    { new: true }
  ).lean();
  if (!r) {
    if (await HrmsResignation.exists({ employeeId: employee._id, status: 'accepted' })) throw new ApiError(409, 'HR has already accepted your resignation. Talk to HR to change it.');
    throw new ApiError(404, 'You have no resignation to withdraw');
  }
  if (r.approval?.status === 'pending') await cancelForRecord(String(employee.taskflowOrganizationId), 'resignation', String(r._id), userId, 'Resignation withdrawn').catch(() => undefined);
  logAudit({ userId, action: 'hrms.resignation.withdrawn', resourceType: 'hrms_resignation', resourceId: String(r._id) });
  tell([await managerUserIdOf(employee), ...(await hrPeople(String(employee.taskflowOrganizationId)))], `${employee.name} withdrew their resignation`, 'They are staying.', '/hrms/resignations');
  return forEmployee(r as never);
}

/** The manager's resignations to respond to: their direct reports'. */
export async function teamResignations(orgId: string, userId: string) {
  const orgOid = toOrgOid(orgId);
  const reports = await directReportIds(orgOid, userId);
  return HrmsResignation.find({ taskflowOrganizationId: orgOid, employeeId: { $in: reports }, status: { $in: ['submitted', 'accepted'] } })
    .select('-exitInterview')
    .populate('employeeId', 'name employeeCode department')
    .sort({ createdAt: -1 })
    .lean();
}

export async function managerRespond(orgId: string, userId: string, id: string, input: { decision?: unknown; note?: unknown }) {
  const orgOid = toOrgOid(orgId);
  const decision = String(input.decision ?? '');
  if (!['accept', 'discuss', 'retain'].includes(decision)) throw new ApiError(400, 'Choose accept, discuss or retain');
  const reports = await directReportIds(orgOid, userId);
  const r = await HrmsResignation.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgOid, employeeId: { $in: reports } });
  if (!r) throw new ApiError(404, 'Resignation not found');
  if (r.status !== 'submitted') throw new ApiError(409, `This resignation is already ${r.status}`);
  const note = String(input.note ?? '').slice(0, 1000);
  r.set('manager', { decision, note, by: new mongoose.Types.ObjectId(userId), at: new Date() });
  // Retained: the person agreed to stay, so the resignation closes.
  if (decision === 'retain') r.set('status', 'retained');
  await r.save();
  logAudit({ userId, action: 'hrms.resignation.manager_response', resourceType: 'hrms_resignation', resourceId: String(r._id), meta: { decision } });
  const employee = await HrmsEmployee.findById(r.employeeId).select('name userId').lean();
  const words = { accept: 'accepted', discuss: 'wants to discuss', retain: 'retained' }[decision as 'accept' | 'discuss' | 'retain'];
  tell([employee?.userId], `Your manager ${words} your resignation`, note || 'Open Me → Resign for details.', '/me?tab=resign');
  tell(await hrPeople(orgId), `Manager ${words} ${employee?.name ?? 'a'} resignation`, note, '/hrms/resignations');
  return r.toObject();
}

export async function listResignations(ws: string | null | undefined, query: { status?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status && ['submitted', 'accepted', 'withdrawn', 'retained'].includes(query.status)) filter.status = query.status;
  return HrmsResignation.find(filter).populate('employeeId', 'name employeeCode department managerId').sort({ createdAt: -1 }).limit(500).lean();
}

/** Calendar days of notice still owed if the person leaves on lastDay. */
export function shortfallDays(r: { submittedAt: Date; noticePeriodDays: number }, lastDay: Date) {
  const served = daysBetween(attendanceDay(r.submittedAt.toISOString().slice(0, 10)), lastDay);
  return Math.max(0, r.noticePeriodDays - served);
}

/** Pay for a calendar day: the month's full salary over 30. */
async function calendarDayRate(orgOid: mongoose.Types.ObjectId, employee: { annualCtc?: number | null }) {
  const { computePayslip, getPayrollSettings } = await import('./payroll.service');
  const settings = await getPayrollSettings(String(orgOid));
  const full = computePayslip({ monthlyCtc: round2((employee.annualCtc ?? 0) / 12), components: settings.components as never, workingDays: settings.workingDaysPerMonth, lopDays: 0, adjustments: [] });
  return full.gross / 30;
}

export async function acceptResignation(
  ws: string | null | undefined,
  id: string,
  input: { lastWorkingDay?: unknown; shortfallAction?: unknown; note?: unknown },
  actorId: string,
  reach: Reach = null
) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const r = await HrmsResignation.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgOid });
  if (!r) throw new ApiError(404, 'Resignation not found');
  assertReaches(reach, r.employeeId);
  if (r.status !== 'submitted') throw new ApiError(409, `This resignation is already ${r.status}`);
  if (r.approval?.status === 'pending') throw new ApiError(409, 'This resignation is waiting for its approval chain. HR can accept it once the chain has approved it', { code: 'APPROVAL_PENDING' });
  if (r.approval?.status === 'rejected') throw new ApiError(409, 'The approval chain sent this resignation back. Talk to the person and the approvers first', { code: 'APPROVAL_REJECTED' });
  const employee = await HrmsEmployee.findById(r.employeeId);
  if (!employee) throw new ApiError(404, 'Employee not found');
  const lastDay = input.lastWorkingDay ? attendanceDay(input.lastWorkingDay) : r.requestedLastDay;
  if (lastDay.getTime() < attendanceDay(r.submittedAt.toISOString().slice(0, 10)).getTime()) throw new ApiError(400, 'The last working day can’t be before the resignation');
  const shortfall = shortfallDays(r as never, lastDay);
  const action = shortfall ? String(input.shortfallAction ?? '') : 'none';
  if (shortfall && !['recover', 'waive'].includes(action)) {
    throw new ApiError(400, `That leaves ${shortfall} days of notice unserved. Choose to recover them from the final pay or to waive them.`, { code: 'NOTICE_SHORTFALL', shortfallDays: shortfall });
  }
  const amount = action === 'recover' ? round2((await calendarDayRate(orgOid, employee)) * shortfall) : 0;

  // Decided once, even if two people accept at the same moment.
  const won = await HrmsResignation.updateOne(
    { _id: r._id, status: 'submitted' },
    {
      $set: {
        status: 'accepted',
        hr: { lastWorkingDay: lastDay, shortfallDays: shortfall, shortfallAction: action, shortfallAmount: amount, note: String(input.note ?? '').slice(0, 1000), by: new mongoose.Types.ObjectId(actorId), at: new Date() },
        exitInterview: { opensOn: new Date(lastDay.getTime() - (await getExitSettings(orgId)).exitInterviewDaysBefore * DAY), answers: [] },
      },
    }
  );
  if (!won.modifiedCount) throw new ApiError(409, 'This resignation has just been decided by someone else');

  // The exit date closes sign-in after the last day (the hourly exit job); status stays until HR marks them gone.
  employee.exitDate = lastDay;
  employee.exitReason = `Resigned: ${r.reason}`;
  await employee.save();

  if (action === 'recover' && amount > 0) {
    await HrmsPayrollAdjustment.create({
      taskflowOrganizationId: orgOid,
      employeeId: employee._id,
      period: day(lastDay).slice(0, 7),
      lopDays: shortfall,
      kind: 'recovery',
      amount,
      currency: employee.currency || 'USD',
      reason: `Notice shortfall: ${shortfall} ${shortfall === 1 ? 'day' : 'days'}`,
      source: 'notice',
      sourceId: r._id,
      createdBy: new mongoose.Types.ObjectId(actorId),
    });
  }

  // Offboarding: the workspace's offboarding checklist, if there is one.
  const template = await HrmsChecklistTemplate.findOne({ taskflowOrganizationId: orgOid, kind: 'offboarding', active: { $ne: false } }).sort({ createdAt: 1 }).lean();
  let checklistId: unknown = null;
  if (template) {
    const list = await startChecklist(orgId, { employeeId: String(employee._id), templateId: String(template._id), startDate: day(lastDay) }, actorId);
    checklistId = (list as { _id?: unknown })._id ?? null;
    await HrmsResignation.updateOne({ _id: r._id }, { $set: { offboardingChecklistId: checklistId } });
  }
  const openWork = await getOpenWork(orgId, String(employee._id)).catch(() => null);
  logAudit({
    userId: actorId,
    action: 'hrms.resignation.accepted',
    resourceType: 'hrms_resignation',
    resourceId: String(r._id),
    meta: { employeeId: String(employee._id), lastWorkingDay: day(lastDay), shortfall, shortfallAction: action, amount, checklist: Boolean(checklistId) },
  });
  tell([employee.userId], 'Your resignation was accepted', `Your last working day is ${day(lastDay)}.${shortfall ? (action === 'waive' ? ` The ${shortfall} days of notice left are waived.` : ` ${shortfall} days of notice left will be recovered from your final pay.`) : ''}`, '/me?tab=resign');
  tell([await managerUserIdOf(employee)], `${employee.name}'s last day is ${day(lastDay)}`, 'Their offboarding has started. Hand over their open work before then.', '/hrms/resignations');
  const done = await HrmsResignation.findById(r._id).lean();
  return { ...done, openWork };
}

export async function getResignation(ws: string | null | undefined, id: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const r = await HrmsResignation.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgOid }).populate('employeeId', 'name employeeCode department').lean();
  if (!r) throw new ApiError(404, 'Resignation not found');
  assertReaches(reach, (r.employeeId as { _id?: unknown })?._id ?? r.employeeId);
  return r;
}

export async function submitExitInterview(employee: Employee, answers: unknown, userId: string) {
  const r = await HrmsResignation.findOne({ employeeId: employee._id, status: 'accepted' });
  if (!r?.exitInterview) throw new ApiError(404, 'There is no exit interview for you yet');
  const opens = r.get('exitInterview.opensOn') as Date | undefined;
  if (opens && opens.getTime() > Date.now() + DAY) throw new ApiError(409, `The exit interview opens on ${day(opens)}`);
  if (r.get('exitInterview.submittedAt')) throw new ApiError(409, 'You have already sent your exit interview. Thank you.');
  const questions = (await getExitSettings(String(employee.taskflowOrganizationId))).exitInterviewQuestions;
  const given = (Array.isArray(answers) ? answers : []) as Array<{ question?: unknown; answer?: unknown }>;
  const clean = questions.map((q) => ({ question: q, answer: String(given.find((a) => a.question === q)?.answer ?? '').slice(0, 4000) }));
  if (!clean.some((a) => a.answer.trim())) throw new ApiError(400, 'Answer at least one question');
  r.set('exitInterview.answers', clean);
  r.set('exitInterview.submittedAt', new Date());
  await r.save();
  logAudit({ userId, action: 'hrms.resignation.exit_interview', resourceType: 'hrms_resignation', resourceId: String(r._id) });
  return { submittedAt: r.get('exitInterview.submittedAt') };
}

/** Accepted resignations by reason, from `from` (default a year ago), for the HR dashboard. */
export async function attritionByReason(ws: string | null | undefined, from?: Date) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const since = from ?? new Date(Date.now() - 365 * DAY);
  const rows = await HrmsResignation.aggregate<{ _id: string; count: number }>([
    { $match: { taskflowOrganizationId: orgOid, status: 'accepted', 'hr.at': { $gte: since } } },
    { $group: { _id: '$reason', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]);
  return rows.map((r) => ({ reason: r._id, count: r.count }));
}

// ── Resignation approval chain (AUT-325) ─────────────────────────────────

/** The person resigning can't approve their own resignation, delegations included. */
export async function assertCanDecideResignation(orgId: string, id: string, userId: string) {
  const r = await HrmsResignation.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: toOrgOid(orgId) }).select('employeeId').lean();
  if (!r) throw new ApiError(404, 'Resignation not found');
  const employee = await HrmsEmployee.findById(r.employeeId).select('userId').lean();
  if (employee?.userId && String(employee.userId) === String(userId)) throw new ApiError(403, "You can't approve your own resignation");
}

/** The chain's decision: approved goes on to HR's acceptance; sent back stops it until people talk. */
export async function applyResignationApproval(orgId: string, id: string, outcome: 'approved' | 'rejected', userId: string, note?: string) {
  const r = await HrmsResignation.findOneAndUpdate(
    { _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: toOrgOid(orgId), status: 'submitted', 'approval.status': 'pending' },
    { $set: { approval: { status: outcome, note: note ? String(note).slice(0, 1000) : undefined, by: mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : undefined, at: new Date() } } },
    { new: true }
  ).lean();
  if (!r) return;
  logAudit({ userId, action: `hrms.resignation.chain_${outcome}`, resourceType: 'hrms_resignation', resourceId: id });
  const employee = await HrmsEmployee.findById(r.employeeId).select('name userId').lean();
  if (outcome === 'approved') tell(await hrPeople(orgId), `${employee?.name ?? 'A'} resignation is approved`, 'Accept it with the last working day.', '/hrms/resignations');
  else tell([employee?.userId, ...(await hrPeople(orgId))], `${employee?.name ?? 'A'} resignation was sent back`, note || 'The approvers want to talk first.', '/hrms/resignations');
}

/** Withdrawn from the Approvals page by the person: the resignation is withdrawn too. */
export async function cancelResignationFromChain(orgId: string, id: string) {
  await HrmsResignation.updateOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: toOrgOid(orgId), status: 'submitted' }, { $set: { status: 'withdrawn', withdrawnAt: new Date() } });
}
