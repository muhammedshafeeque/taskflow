/**
 * Probation (AUT-61): who is on it and until when, reminders before it ends, and the three outcomes. The manager (or
 * HR) confirms it — a job change, so it is approved like one and lands in the person's history — extends it with a
 * new date and a reason, or ends the employment.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import type { GrantActor } from '../auth/grantGuard';
import { User } from '../auth/user.model';
import { permissionsFor } from '../auth/accessProfile';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { claimReminder } from '../reminders/reminderLog.model';
import { logAudit } from '../auditLogs/logAudit';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsJobChange, OPEN_JOB_CHANGES as OPEN } from './models/hrmsJobChange.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { requestJobChange } from './jobChange.service';
import { cancelForRecord } from '../approvals/approvals.service';
import { updateEmployee } from './hrms.service';
import { getHrSettings } from './policy.service';
import { managerUserIdOf } from './managers';
import { attendanceDay, localToday } from './attendanceDay';
import { type Reach, reachOf, reaches, scopeLevel, employeeFilter } from './dataScope';
import { daysLeft, probationState, type ProbationState } from './probation';

type Oid = mongoose.Types.ObjectId;
const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);

type ProbationAction = 'confirm' | 'extend' | 'end';

/** HR rights for each outcome; the person's own manager needs none. */
const HR_RIGHT: Record<ProbationAction, string> = {
  confirm: H.JOB_CHANGE.REQUEST,
  extend: H.JOB_CHANGE.REQUEST,
  end: H.EMPLOYEE.UPDATE,
};

async function loadOnProbation(orgOid: Oid, employeeId: unknown) {
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid, archivedAt: null }).lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  if (e.status !== 'probation') throw new ApiError(409, `${e.name} is not on probation`);
  return e;
}

/**
 * The person's manager may decide their probation. Otherwise it takes the HR right for that outcome and HR access
 * that reaches them. Nobody decides their own.
 */
async function assertMayDecide(employee: { _id: unknown; managerId?: unknown; userId?: unknown }, actor: GrantActor, reach: Reach, action: ProbationAction) {
  if (employee.userId && String(employee.userId) === actor.id) throw new ApiError(403, 'You cannot decide your own probation');
  if ((await managerUserIdOf(employee)) === actor.id) return 'manager' as const;
  if (!reaches(reach, employee._id)) throw new ApiError(404, 'Employee not found');
  if (actor.role !== 'admin' && !userHasPermission(actor.permissions, HR_RIGHT[action])) {
    throw new ApiError(403, action === 'end' ? 'Ending someone’s employment needs the right to edit employees' : 'Deciding a probation needs the right to propose job changes');
  }
  return 'hr' as const;
}

async function openConfirmation(employeeId: unknown) {
  return HrmsJobChange.findOne({ employeeId, kind: 'confirmation', status: { $in: OPEN } }).select('status effectiveDate requestedBy').lean();
}

// ── Lists ───────────────────────────────────────────────────────────────────

export type ProbationRow = {
  employeeId: string;
  name: string;
  employeeCode: string;
  designation?: string;
  department?: string;
  manager: { _id: string; name: string } | null;
  joinedDate: Date;
  probationEndDate: Date | null;
  daysLeft: number | null;
  state: ProbationState;
  extensions: Array<{ from: string | null; to: string | null; reason: string; at: Date }>;
  confirmation: { jobChangeId: string; status: string; effectiveDate: Date } | null;
};

async function rowsFor(orgOid: Oid, filter: Record<string, unknown>, now: Date): Promise<ProbationRow[]> {
  const settings = (await getHrSettings(String(orgOid))) as { probationReminderDays?: number };
  const remindDays = settings.probationReminderDays ?? 14;
  const today = localToday(now);
  const people = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, status: 'probation', archivedAt: null, ...filter })
    .select('name employeeCode designation department managerId joinedDate probationEndDate probationExtensions')
    .populate('managerId', 'name')
    .lean();
  const confirmations = await HrmsJobChange.find({ employeeId: { $in: people.map((p) => p._id) }, kind: 'confirmation', status: { $in: OPEN } })
    .select('employeeId status effectiveDate')
    .lean();
  const confirmationOf = new Map(confirmations.map((c) => [String(c.employeeId), c]));
  const rows = people.map((p): ProbationRow => {
    const end = p.probationEndDate ?? null;
    const c = confirmationOf.get(String(p._id));
    const manager = p.managerId as unknown as { _id: Oid; name: string } | null;
    return {
      employeeId: String(p._id),
      name: p.name,
      employeeCode: p.employeeCode,
      designation: p.designation,
      department: p.department,
      manager: manager ? { _id: String(manager._id), name: manager.name } : null,
      joinedDate: p.joinedDate,
      probationEndDate: end,
      daysLeft: end ? daysLeft(end, today) : null,
      state: probationState(end, today, remindDays),
      extensions: (p.probationExtensions ?? []).map((x) => ({ from: iso(x.from), to: iso(x.to), reason: x.reason, at: x.at })),
      confirmation: c ? { jobChangeId: String(c._id), status: c.status, effectiveDate: c.effectiveDate } : null,
    };
  });
  // Overdue first, then the soonest end; no date last.
  const rank: Record<ProbationState, number> = { overdue: 0, due_soon: 1, on_track: 2, no_date: 3 };
  return rows.sort((a, b) => rank[a.state] - rank[b.state] || (a.daysLeft ?? 0) - (b.daysLeft ?? 0) || a.name.localeCompare(b.name));
}

/** Everyone on probation that the HR user reaches, overdue first. */
export async function listProbations(workspaceId: string | null | undefined, reach: Reach = null, now = new Date()) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const rows = await rowsFor(orgOid, employeeFilter(reach), now);
  return {
    rows,
    counts: {
      overdue: rows.filter((r) => r.state === 'overdue').length,
      dueSoon: rows.filter((r) => r.state === 'due_soon').length,
      total: rows.length,
    },
  };
}

/** A manager's own direct reports on probation (Me → My team). */
export async function teamProbations(workspaceId: string | null | undefined, reportIds: Oid[], now = new Date()) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  return rowsFor(orgOid, { _id: { $in: reportIds } }, now);
}

// ── Outcomes ────────────────────────────────────────────────────────────────

/**
 * Confirm: a job change from probation to active, from the given day (default today). It goes through the job
 * change approval set up in HR settings, so it may wait for a second person before it applies.
 */
export async function confirmProbation(
  workspaceId: string | null | undefined,
  employeeId: string,
  input: { effectiveDate?: unknown; note?: unknown },
  actor: GrantActor,
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const employee = await loadOnProbation(orgOid, employeeId);
  await assertMayDecide(employee, actor, reach, 'confirm');
  if (await openConfirmation(employee._id)) throw new ApiError(409, `A confirmation for ${employee.name} is already waiting`);
  const change = await requestJobChange(
    workspaceId,
    { employeeId: String(employee._id), kind: 'confirmation', effectiveDate: input.effectiveDate || undefined, reason: input.note ? String(input.note).slice(0, 1000) : 'Probation completed', updateProjectDesignations: false },
    actor,
    null
  );
  logAudit({ userId: actor.id, action: 'hr.probation.confirm', resourceType: 'employee', resourceId: String(employee._id), meta: { jobChangeId: String(change._id), status: change.status } });
  return change;
}

/** Extend: a later end date and why. Kept on the record with every earlier extension. */
export async function extendProbation(
  workspaceId: string | null | undefined,
  employeeId: string,
  input: { until?: unknown; reason?: unknown },
  actor: GrantActor,
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const employee = await loadOnProbation(orgOid, employeeId);
  await assertMayDecide(employee, actor, reach, 'extend');
  const reason = String(input.reason ?? '').trim().slice(0, 1000);
  if (!reason) throw new ApiError(400, 'Say why the probation is extended');
  if (!input.until) throw new ApiError(400, 'Choose the new end date');
  const until = attendanceDay(input.until);
  const from = employee.probationEndDate ?? null;
  const floor = Math.max(from ? new Date(from).getTime() : 0, localToday().getTime());
  if (until.getTime() <= floor) throw new ApiError(400, from && new Date(from).getTime() >= localToday().getTime() ? 'The new end date must be after the current one' : 'The new end date must be after today');
  if (await openConfirmation(employee._id)) throw new ApiError(409, `A confirmation for ${employee.name} is waiting; cancel it before extending`);
  const done = await HrmsEmployee.updateOne(
    { _id: employee._id, status: 'probation', probationEndDate: from },
    { $set: { probationEndDate: until }, $push: { probationExtensions: { from, to: until, reason, by: new mongoose.Types.ObjectId(actor.id), at: new Date() } } }
  );
  if (!done.modifiedCount) throw new ApiError(409, 'The probation has just changed; reload and try again');
  logAudit({ userId: actor.id, action: 'hr.probation.extend', resourceType: 'employee', resourceId: String(employee._id), meta: { from: iso(from), to: iso(until), reason } });
  if (employee.userId) {
    void notifyUser({ userId: String(employee.userId), eventKey: 'hr_probation_due', title: 'Your probation has been extended', body: `Now ends ${iso(until)}. ${reason}`, link: '/me' }).catch(() => undefined);
  }
  return HrmsEmployee.findById(employee._id).select('name probationEndDate probationExtensions').lean();
}

/**
 * End the employment: the person leaves on the exit date (default today; their sign-in closes then), with the
 * reason recorded. Any confirmation still waiting is cancelled.
 */
export async function endProbation(
  workspaceId: string | null | undefined,
  employeeId: string,
  input: { exitDate?: unknown; reason?: unknown },
  actor: GrantActor,
  reach: Reach = null
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const employee = await loadOnProbation(orgOid, employeeId);
  const as = await assertMayDecide(employee, actor, reach, 'end');
  const reason = String(input.reason ?? '').trim().slice(0, 1000);
  if (!reason) throw new ApiError(400, 'Say why the employment ends');
  const exitDate = input.exitDate ? attendanceDay(input.exitDate) : localToday();
  if (exitDate.getTime() < localToday().getTime()) throw new ApiError(400, 'The last day cannot be in the past');
  await updateEmployee(String(employee._id), workspaceId, { status: 'terminated', exitDate: iso(exitDate) }, actor, null);
  await HrmsEmployee.updateOne({ _id: employee._id }, { $set: { exitReason: `Probation not confirmed: ${reason}` } });
  const waiting = await HrmsJobChange.find({ employeeId: employee._id, status: 'awaiting_role' }).distinct('_id');
  await HrmsJobChange.updateMany(
    { employeeId: employee._id, status: { $in: OPEN } },
    { $set: { status: 'cancelled', decidedBy: new mongoose.Types.ObjectId(actor.id), decidedAt: new Date(), decisionNote: 'Probation ended' } }
  );
  for (const id of waiting) await cancelForRecord(String(orgOid), 'job_change_role', String(id), actor.id, 'Probation ended');
  logAudit({ userId: actor.id, action: 'hr.probation.end', resourceType: 'employee', resourceId: String(employee._id), meta: { exitDate: iso(exitDate), reason, as } });
  // A manager's decision reaches HR, who run the exit.
  if (as === 'manager') {
    const hr = (await usersWithPermission(H.EMPLOYEE.UPDATE, String(orgOid))).filter((u) => u !== actor.id);
    await Promise.all(
      hr.map((u) =>
        notifyUser({ userId: u, eventKey: 'hr_probation_due', title: `${employee.name}'s employment ends after probation`, body: `Last day ${iso(exitDate)}. ${reason}`, link: '/hrms/probation' }).catch(() => undefined)
      )
    );
  }
  return HrmsEmployee.findById(employee._id).select('name status exitDate exitReason').lean();
}

// ── Reminders ───────────────────────────────────────────────────────────────

/** HR people who may confirm probations, and whom each one's access reaches; worked out once per run. */
async function hrAudience(orgOid: Oid): Promise<Array<{ userId: string; reach: Reach }>> {
  const ids = await usersWithPermission(H.JOB_CHANGE.REQUEST, String(orgOid));
  const out: Array<{ userId: string; reach: Reach }> = [];
  for (const id of ids) {
    const user = await User.findById(id).select('role roleId permissionOverrides enabled').lean();
    if (!user) continue;
    const permissions = await permissionsFor(user as never, orgOid);
    out.push({ userId: id, reach: await reachOf(orgOid, id, scopeLevel(permissions, 'hr')) });
  }
  return out;
}

/**
 * Scheduled job: the manager and HR (the people who may confirm, within their reach) hear once when a probation
 * comes within the reminder window, then once a week while it is overdue. Nothing is sent for someone whose
 * confirmation is already waiting.
 */
export async function remindProbations(now = new Date()): Promise<number> {
  const today = localToday(now);
  const people = await HrmsEmployee.find({ status: 'probation', archivedAt: null, probationEndDate: { $ne: null } })
    .select('taskflowOrganizationId name managerId userId probationEndDate')
    .limit(2000)
    .lean();
  const settingsByOrg = new Map<string, { probationReminderDays?: number }>();
  const audienceByOrg = new Map<string, Promise<Array<{ userId: string; reach: Reach }>>>();
  let sent = 0;
  for (const p of people) {
    const org = String(p.taskflowOrganizationId);
    if (!settingsByOrg.has(org)) settingsByOrg.set(org, ((await HrmsSettings.findOne({ taskflowOrganizationId: p.taskflowOrganizationId }).select('probationReminderDays').lean()) ?? {}) as never);
    const remindDays = settingsByOrg.get(org)?.probationReminderDays ?? 14;
    const end = p.probationEndDate as Date;
    const state = probationState(end, today, remindDays);
    if (state !== 'due_soon' && state !== 'overdue') continue;
    const left = daysLeft(end, today);
    const key = state === 'due_soon' ? `${p._id}:${iso(end)}:soon` : `${p._id}:${iso(end)}:overdue:${Math.floor(-left / 7)}`;
    if (await openConfirmation(p._id)) continue;
    if (!(await claimReminder('probation', key))) continue;
    if (!audienceByOrg.has(org)) audienceByOrg.set(org, hrAudience(p.taskflowOrganizationId as Oid));
    const hr = (await audienceByOrg.get(org)!).filter((a) => reaches(a.reach, p._id)).map((a) => a.userId);
    const manager = await managerUserIdOf(p);
    const to = [...new Set([manager, ...hr].filter((u): u is string => Boolean(u) && u !== String(p.userId ?? '')))];
    const title = state === 'overdue' ? `${p.name}'s probation ended ${-left} day${left === -1 ? '' : 's'} ago` : left === 0 ? `${p.name}'s probation ends today` : `${p.name}'s probation ends in ${left} day${left === 1 ? '' : 's'}`;
    const body = `Ends ${iso(end)}. Confirm, extend, or end the employment.`;
    await Promise.all(
      to.map((userId) =>
        notifyUser({ userId, eventKey: 'hr_probation_due', title, body, link: userId === manager ? '/me?tab=team' : '/hrms/probation', metadata: { employeeId: String(p._id) } }).catch((err) =>
          console.error('probation reminder failed', err)
        )
      )
    );
    sent++;
  }
  return sent;
}
