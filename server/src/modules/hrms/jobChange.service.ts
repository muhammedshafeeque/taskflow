/**
 * Promotions, transfers, intern conversions, pay changes and probation confirmations (AUT-61) as one flow.
 *
 * A change is proposed with an effective date, approved (by a second person, unless HR settings say otherwise),
 * and applied on that date. HR may propose a role without being able to give it out; then someone who can approves
 * that part through Approvals before anything is applied (AUT-95). Applying means: the employee record, the person's platform role, their resource profile seniority and
 * their project designations move together. Applied changes are the job and salary history.
 */
import { checkPickValue } from '../core/pickLists';
import { EMPLOYMENT_TYPE_LIST, trainingTypes } from './hrmsPickLists';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { roleTreePermissions, permissionsFor } from '../auth/accessProfile';
import { canAssignRole, isPlatformAdmin, type GrantActor } from '../auth/grantGuard';
import { usersWithPermission } from '../auth/usersWithPermission';
import * as usersService from '../users/users.service';
import { ResourceProfile } from '../resources/models/resourceProfile.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { suggestDesignation } from '../projects/designationTemplates.service';
import { updateMemberDesignation } from '../projects/projectInvitations.service';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { logAudit } from '../auditLogs/logAudit';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { cancelForRecord, submitForApproval } from '../approvals/approvals.service';
import { HrmsJobChange, JOB_FIELDS, OPEN_JOB_CHANGES as OPEN, type IHrmsJobChange, type JobState } from './models/hrmsJobChange.model';
import { getHrSettings } from './policy.service';
import { assertValidManager } from './managers';
import { assertCanSetPay, payAccessFor } from './payAccess';
import { updateEmployee } from './hrms.service';
import { attendanceDay, localToday } from './attendanceDay';
import { calendarDay } from './lossOfPay';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';
import { payHistoryFor } from './payHistory';

type Oid = mongoose.Types.ObjectId;
const J = TASK_FLOW_PERMISSIONS.TASKFLOW.HR.JOB_CHANGE;
const today = () => localToday();
const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');

type EmployeeLike = Record<string, unknown> & { _id: unknown; userId?: unknown; employmentType?: string };

/** What a change asks for, checked and reduced to the fields that actually change. */
async function cleanTarget(orgOid: Oid, employee: EmployeeLike, input: Record<string, unknown>): Promise<JobState> {
  const to: JobState = {};
  // Confirming a probation (AUT-61) is the only way a job change sets the status: probation → active.
  if (input.kind === 'confirmation') {
    if (employee.status !== 'probation') throw new ApiError(409, `${String(employee.name)} is not on probation`);
    to.status = 'active';
  }
  for (const f of ['designation', 'department'] as const) {
    if (input[f] !== undefined) to[f] = String(input[f] ?? '').trim().slice(0, 120);
  }
  if (input.level !== undefined && input.level !== '') {
    const levels = (((await getHrSettings(String(orgOid))) as { levels?: string[] }).levels ?? []);
    const level = levels.find((l) => l.toLowerCase() === String(input.level).trim().toLowerCase());
    if (!level) throw new ApiError(400, `Level must be one of: ${levels.join(', ')}`);
    to.level = level;
  }
  if (input.employmentType !== undefined) {
    to.employmentType = await checkPickValue(orgOid, EMPLOYMENT_TYPE_LIST, input.employmentType, employee.employmentType);
  }
  if (input.managerId !== undefined && input.managerId !== '') {
    await assertValidManager(orgOid, input.managerId, employee._id);
    to.managerId = String(input.managerId);
  }
  if (input.annualCtc !== undefined && input.annualCtc !== '') {
    const n = Number(input.annualCtc);
    if (!Number.isFinite(n) || n < 0) throw new ApiError(400, 'Annual CTC must be zero or more');
    to.annualCtc = n;
  }
  if (input.currency !== undefined && input.currency !== '') {
    const c = String(input.currency).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new ApiError(400, 'Currency must be a 3-letter code');
    to.currency = c;
  }
  if (input.roleId !== undefined && input.roleId !== '') {
    if (!employee.userId) throw new ApiError(400, 'This employee has no account, so there is no role to change');
    if (!mongoose.isValidObjectId(input.roleId) || !(await Role.exists({ _id: input.roleId }))) throw new ApiError(400, 'Role not found');
    to.roleId = String(input.roleId);
  }
  // Only what differs from today.
  for (const f of JOB_FIELDS) if (f in to && same(to[f], employee[f])) delete to[f];
  if (to.roleId) {
    const user = await User.findById(employee.userId).select('roleId').lean();
    if (same(user?.roleId, to.roleId)) delete to.roleId;
  }
  return to;
}

/**
 * Promotion, transfer, conversion or pay change, from what changes. Moving off a training type (intern by default,
 * a property of the type in the workspace's list since AUT-246) to another type is a conversion.
 */
export function kindOf(employee: { employmentType?: string }, to: JobState, training: string[] = ['intern']): IHrmsJobChange['kind'] {
  if (to.status === 'active') return 'confirmation';
  if (employee.employmentType && training.includes(employee.employmentType) && to.employmentType && to.employmentType !== employee.employmentType) return 'conversion';
  if (to.level !== undefined || to.designation !== undefined || to.roleId !== undefined) return 'promotion';
  if (to.department !== undefined || to.managerId !== undefined) return 'transfer';
  if (to.annualCtc !== undefined || to.currency !== undefined) return 'salary';
  return 'change';
}

/** The approver (or requester) may make this change, apart from a role. Checked when asked, approved and applied. */
function assertActorCan(actor: GrantActor, employee: EmployeeLike, to: JobState) {
  if (employee.userId && same(employee.userId, actor.id)) throw new ApiError(403, 'You cannot change your own job');
  assertCanSetPay({ annualCtc: to.annualCtc, currency: undefined }, payAccessFor(actor.permissions));
}

// ── The role part (AUT-95) ─────────────────────────────────────────────────

const USER_UPDATE = TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE;

/** May they give this person this role? The same rules as changing it in Auth → Users; never your own. */
async function canGiveRole(actor: GrantActor, employee: EmployeeLike, roleId: unknown): Promise<boolean> {
  if (same(employee.userId, actor.id) || !userHasPermission(actor.permissions, USER_UPDATE)) return false;
  if (!isPlatformAdmin(actor) && (await User.exists({ _id: employee.userId, role: 'admin' }))) return false;
  return canAssignRole(actor, await roleTreePermissions([String(roleId)]));
}

async function actorOf(userId: unknown, orgOid: Oid): Promise<GrantActor | null> {
  const user = await User.findById(userId).select('role roleId mustChangePassword permissionOverrides enabled').lean();
  if (!user || user.enabled === false) return null;
  return { id: String(user._id), role: user.role, permissions: await permissionsFor(user as never, orgOid) };
}

/** Everyone in the workspace who may edit users, leaving out the people given. */
async function userEditors(orgOid: Oid, exclude: unknown[]): Promise<GrantActor[]> {
  const ids = (await usersWithPermission(USER_UPDATE, String(orgOid))).filter((u) => !exclude.some((x) => same(x, u)));
  return (await Promise.all(ids.map((u) => actorOf(u, orgOid)))).filter((a): a is GrantActor => a !== null);
}

/** Who can approve the role of a change: not who proposed it, and not the person it is about. */
async function roleApprovers(orgOid: Oid, employee: EmployeeLike, roleId: unknown, requestedBy: unknown): Promise<string[]> {
  const out: string[] = [];
  for (const a of await userEditors(orgOid, [requestedBy, employee.userId])) if (await canGiveRole(a, employee, roleId)) out.push(a.id);
  return out;
}

/** Roles to propose: those someone other than the proposer could approve for this person. */
export async function proposableRoles(workspaceId: string | null | undefined, employeeId: unknown, actorId: string, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  assertReaches(reach, employeeId);
  const employee = await loadEmployee(orgOid, employeeId);
  if (!employee.userId) return [];
  const targetIsAdmin = Boolean(await User.exists({ _id: employee.userId, role: 'admin' }));
  const approvers = (await userEditors(orgOid, [actorId, employee.userId])).filter((a) => !targetIsAdmin || isPlatformAdmin(a));
  const roles = await Role.find({}).select('name').sort({ name: 1 }).lean();
  const trees = await Promise.all(roles.map((r) => roleTreePermissions([r._id])));
  return roles.filter((_r, i) => approvers.some((a) => canAssignRole(a, trees[i]))).map((r) => ({ _id: String(r._id), name: r.name }));
}

/** HR has approved, the role has not: hand it to the people who can give it out. */
const sendForRoleApproval = (change: Pick<IHrmsJobChange, '_id' | 'taskflowOrganizationId' | 'requestedBy'>) =>
  submitForApproval(String(change.taskflowOrganizationId), 'job_change_role', String(change._id), String(change.requestedBy), { source: 'built_in' });

async function waitingForRole(orgId: string, id: string) {
  return HrmsJobChange.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId), status: 'awaiting_role' }).lean();
}

/** What the role approver sees in Approvals. They need no HR access, so it says nothing about pay. */
export async function roleApprovalInfo(orgId: string, id: string) {
  const change = await waitingForRole(orgId, id);
  if (!change) return null;
  const employee = await HrmsEmployee.findById(change.employeeId).select('name userId').lean();
  const user = await User.findById(employee?.userId).select('roleId').lean();
  const names = await roleNames([user?.roleId, change.to.roleId]);
  return {
    title: `Role for ${employee?.name ?? 'an employee'}: ${names.get(String(user?.roleId)) ?? 'no role'} → ${names.get(String(change.to.roleId)) ?? 'another role'} (${change.kind} from ${calendarDay(change.effectiveDate)})`,
    amount: 0,
    requesterUserId: String(change.requestedBy),
    link: '/approvals',
  };
}

export async function roleApprovalSteps(orgId: string, id: string) {
  const change = await waitingForRole(orgId, id);
  if (!change) return [];
  const employee = await loadEmployee(change.taskflowOrganizationId, change.employeeId);
  const userIds = await roleApprovers(change.taskflowOrganizationId, employee, change.to.roleId, change.requestedBy);
  return [{ name: 'Someone who can give out this role', kind: 'users' as const, userIds: userIds.map((u) => new mongoose.Types.ObjectId(u)) }];
}

/** Checked on whoever presses Approve: a delegate of an administrator does not get an administrator's rights. */
export async function assertCanApproveRole(orgId: string, id: string, userId: string): Promise<void> {
  const change = await waitingForRole(orgId, id);
  if (!change) throw new ApiError(409, 'This job change is no longer waiting for its role');
  const actor = await actorOf(userId, change.taskflowOrganizationId);
  const employee = await loadEmployee(change.taskflowOrganizationId, change.employeeId);
  if (!actor || !(await canGiveRole(actor, employee, change.to.roleId))) throw new ApiError(403, 'You cannot give out this role');
}

/** The role was decided in Approvals. Rejected, the whole change stops: a promotion is one change. */
export async function applyRoleDecision(orgId: string, id: string, outcome: 'approved' | 'rejected' | 'cancelled', userId: string, note?: string): Promise<void> {
  const $set: Record<string, unknown> =
    outcome === 'approved'
      ? { status: 'scheduled', roleDecidedBy: userId, roleDecidedAt: new Date() }
      : outcome === 'rejected'
        ? { status: 'rejected', roleDecidedBy: userId, roleDecidedAt: new Date(), decisionNote: `Role not approved${note ? `: ${note}` : ''}`.slice(0, 1000) }
        : { status: 'cancelled' };
  const change = await HrmsJobChange.findOneAndUpdate({ _id: id, taskflowOrganizationId: toOrgOid(orgId), status: 'awaiting_role' }, { $set }, { new: true }).lean();
  if (!change) return;
  logAudit({ userId, action: `hr.job_change.role_${outcome}`, resourceType: 'employee', resourceId: String(change.employeeId), meta: { jobChangeId: id, roleId: change.to.roleId } });
  if (outcome === 'approved') await applyIfDue(change._id);
}

async function roleNames(ids: unknown[]): Promise<Map<string, string>> {
  const rows = await Role.find({ _id: { $in: ids.filter((v) => v && mongoose.isValidObjectId(v)) } }).select('name').lean();
  return new Map(rows.map((r) => [String(r._id), r.name]));
}

/** Names for the roles in these changes, so people without access to Roles can read them. */
async function withRoleNames<T extends { to?: JobState; from?: JobState }>(changes: T[]): Promise<Array<T & { roleNames?: Record<string, string> }>> {
  const ids = changes.flatMap((c) => [c.to?.roleId, c.from?.roleId]).filter(Boolean);
  if (!ids.length) return changes;
  const names = await roleNames(ids);
  return changes.map((c) => (c.to?.roleId ? { ...c, roleNames: Object.fromEntries([c.to.roleId, c.from?.roleId].filter((r) => r && names.has(String(r))).map((r) => [String(r), names.get(String(r))!])) } : c));
}

async function loadEmployee(orgOid: Oid, employeeId: unknown): Promise<EmployeeLike> {
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  if (e.status === 'terminated') throw new ApiError(409, `${e.name} has left`);
  return e as unknown as EmployeeLike;
}

const name = async (userId: unknown) => (await User.findById(userId).select('name').lean())?.name ?? 'Someone';

export async function requestJobChange(workspaceId: string | null | undefined, input: Record<string, unknown>, actor: GrantActor, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  assertReaches(reach, input.employeeId);
  const employee = await loadEmployee(orgOid, input.employeeId);
  if (await HrmsJobChange.exists({ employeeId: employee._id, status: { $in: OPEN } })) {
    throw new ApiError(409, 'This person already has a job change waiting; approve, reject or cancel it first');
  }
  const to = await cleanTarget(orgOid, employee, input);
  if (!Object.keys(to).length) throw new ApiError(400, 'Nothing would change');
  assertActorCan(actor, employee, to);
  const effectiveDate = input.effectiveDate ? attendanceDay(input.effectiveDate) : today();

  const settings = (await getHrSettings(String(orgOid))) as { jobChangeNeedsApproval?: boolean };
  const selfApproved = settings.jobChangeNeedsApproval === false && userHasPermission(actor.permissions, J.APPROVE);
  const givesRole = Boolean(to.roleId) && (await canGiveRole(actor, employee, to.roleId));
  // Anyone in HR may propose a role, as long as someone else can approve it (AUT-95).
  if (to.roleId && !(selfApproved && givesRole) && !(await roleApprovers(orgOid, employee, to.roleId, actor.id)).length) {
    throw new ApiError(400, 'Nobody else in this workspace can give out that role. Choose another role, or leave it out and ask an administrator.');
  }
  const change = await HrmsJobChange.create({
    taskflowOrganizationId: orgOid,
    employeeId: employee._id,
    kind: to.status === 'active' ? 'confirmation' : typeof input.kind === 'string' && ['promotion', 'transfer', 'conversion', 'salary', 'change'].includes(input.kind) ? input.kind : kindOf(employee, to, await trainingTypes(orgOid)),
    to,
    updateProjectDesignations: input.updateProjectDesignations !== false,
    effectiveDate,
    reason: input.reason ? String(input.reason).slice(0, 1000) : undefined,
    requestedBy: actor.id,
    ...(selfApproved ? {
          status: to.roleId && !givesRole ? 'awaiting_role' : 'scheduled',
          decidedBy: actor.id,
          decidedAt: new Date(),
          decisionNote: 'No second approval needed',
          ...(givesRole ? { roleDecidedBy: actor.id, roleDecidedAt: new Date() } : {}),
        }
      : {}),
  });
  logAudit({ userId: actor.id, action: 'hr.job_change.request', resourceType: 'employee', resourceId: String(employee._id), meta: { kind: change.kind, to: redactPay(to) } });
  if (change.status === 'awaiting_role') {
    try {
      await sendForRoleApproval(change);
    } catch (err) {
      await HrmsJobChange.deleteOne({ _id: change._id });
      throw err;
    }
    return change.toObject();
  }
  if (selfApproved) return applyIfDue(change._id, actor);

  const requester = await name(actor.id);
  const approvers = (await usersWithPermission(J.APPROVE, String(orgOid))).filter((u) => u !== actor.id && !same(u, employee.userId));
  await Promise.all(
    approvers.map((u) =>
      notifyUser({ userId: u, eventKey: 'approval_requested', title: `Job change for ${String(employee.name)}`, body: `${requester} proposed a ${change.kind} from ${calendarDay(effectiveDate)}`, link: '/hrms/job-changes' }).catch(() => undefined)
    )
  );
  return change.toObject();
}

/** The decisions a job change takes. Anything else is refused, never read as a rejection (AUT-215). */
const JOB_CHANGE_DECISIONS: Record<string, boolean> = { approve: true, approved: true, reject: false, rejected: false };

export function readJobChangeDecision(decision: unknown): boolean {
  if (typeof decision !== 'string' || !Object.prototype.hasOwnProperty.call(JOB_CHANGE_DECISIONS, decision)) {
    throw new ApiError(400, 'Decision must be approve or reject');
  }
  return JOB_CHANGE_DECISIONS[decision];
}

export async function decideJobChange(workspaceId: string | null | undefined, id: string, decision: unknown, note: unknown, actor: GrantActor, reach: Reach = null) {
  const approve = readJobChangeDecision(decision);
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const change = mongoose.isValidObjectId(id) ? await HrmsJobChange.findOne({ _id: id, taskflowOrganizationId: orgOid }) : null;
  if (!change || !reaches(reach, change.employeeId)) throw new ApiError(404, 'Job change not found');
  if (change.status !== 'pending') throw new ApiError(409, `This change is already ${change.status}`);
  if (same(change.requestedBy, actor.id)) throw new ApiError(403, 'Someone else must approve a change you proposed');
  const employee = await loadEmployee(orgOid, change.employeeId);
  if (approve) assertActorCan(actor, employee, change.to);
  const givesRole = approve && Boolean(change.to.roleId) && (await canGiveRole(actor, employee, change.to.roleId));
  const status = !approve ? 'rejected' : change.to.roleId && !givesRole ? 'awaiting_role' : 'scheduled';
  // Claim it, so two approvers clicking at once decide it once.
  const won = await HrmsJobChange.updateOne(
    { _id: change._id, status: 'pending' },
    { $set: { status, decidedBy: actor.id, decidedAt: new Date(), decisionNote: note ? String(note).slice(0, 1000) : undefined, ...(givesRole ? { roleDecidedBy: actor.id, roleDecidedAt: new Date() } : {}) } }
  );
  if (!won.modifiedCount) throw new ApiError(409, 'This change has just been decided');
  if (status === 'awaiting_role') {
    try {
      await sendForRoleApproval(change);
    } catch (err) {
      // Nobody can approve the role any more: the change goes back to waiting, as if not decided.
      await HrmsJobChange.updateOne({ _id: change._id, status: 'awaiting_role' }, { $set: { status: 'pending' }, $unset: { decidedBy: 1, decidedAt: 1, decisionNote: 1 } });
      throw err;
    }
  }
  logAudit({ userId: actor.id, action: approve ? 'hr.job_change.approve' : 'hr.job_change.reject', resourceType: 'employee', resourceId: String(change.employeeId), meta: { jobChangeId: id } });
  void notifyUser({
    userId: String(change.requestedBy),
    eventKey: 'approval_decided',
    title: `Job change for ${String(employee.name)} ${approve ? 'approved' : 'rejected'}`,
    body: note ? String(note) : status === 'awaiting_role' ? 'The role change now waits for a user administrator' : approve ? `Takes effect ${calendarDay(change.effectiveDate)}` : '',
    link: '/hrms/job-changes',
  }).catch(() => undefined);
  return approve ? applyIfDue(change._id, actor) : (await HrmsJobChange.findById(change._id).lean())!;
}

export async function cancelJobChange(workspaceId: string | null | undefined, id: string, actor: GrantActor, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const change = mongoose.isValidObjectId(id) ? await HrmsJobChange.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean() : null;
  if (!change || !reaches(reach, change.employeeId)) throw new ApiError(404, 'Job change not found');
  if (!same(change.requestedBy, actor.id) && !userHasPermission(actor.permissions, J.APPROVE)) throw new ApiError(403, 'Only the person who proposed it, or an approver, can cancel it');
  const done = await HrmsJobChange.updateOne({ _id: change._id, status: { $in: OPEN } }, { $set: { status: 'cancelled', decidedBy: actor.id, decidedAt: new Date() } });
  if (!done.modifiedCount) throw new ApiError(409, `This change is already ${change.status}`);
  await cancelForRecord(String(orgOid), 'job_change_role', id, actor.id, 'The job change was cancelled');
  return (await HrmsJobChange.findById(change._id).lean())!;
}

/** `actor`: the HR approver when they are the one acting now; otherwise looked up, as is the role approver. */
async function applyIfDue(id: unknown, actor?: GrantActor) {
  const change = await HrmsJobChange.findById(id).lean();
  if (change && change.status === 'scheduled' && change.effectiveDate <= today()) {
    const doc = change as unknown as IHrmsJobChange;
    const hr = actor ?? (await actorFromApprover(doc));
    if (hr) await applyJobChange(doc, hr);
    else await failWithoutApprover(doc);
  }
  return (await HrmsJobChange.findById(id).lean())!;
}

/** The approver as they are now: a change approved by someone who has since lost the right does not go through. */
const actorFromApprover = (change: IHrmsJobChange) => actorOf(change.decidedBy, change.taskflowOrganizationId);

const failWithoutApprover = (change: IHrmsJobChange) =>
  HrmsJobChange.updateOne({ _id: change._id, status: 'scheduled' }, { $set: { status: 'failed', error: 'The approver can no longer sign in; approve it again' } });

/** Everything in one go; if any part fails, the employee record is put back and the change is marked failed. */
async function applyJobChange(change: IHrmsJobChange, actor: GrantActor): Promise<void> {
  const claim = await HrmsJobChange.updateOne({ _id: change._id, status: 'scheduled' }, { $set: { status: 'applied', appliedAt: new Date() } });
  if (!claim.modifiedCount) return;
  const orgOid = change.taskflowOrganizationId;
  const before = await HrmsEmployee.findById(change.employeeId).lean();
  const fail = async (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    await HrmsJobChange.updateOne({ _id: change._id }, { $set: { status: 'failed', error: message.slice(0, 500) }, $unset: { appliedAt: 1 } });
    void notifyUser({ userId: String(change.decidedBy ?? change.requestedBy), eventKey: 'system_alert', title: 'A job change could not be applied', body: message, link: '/hrms/job-changes' }).catch(() => undefined);
  };
  if (!before || before.status === 'terminated') return fail(new Error('The employee has left'));
  const userId = before.userId ? String(before.userId) : null;
  const user = userId ? await User.findById(userId).select('roleId').lean() : null;
  const profile = userId ? await ResourceProfile.findOne({ taskflowOrganizationId: orgOid, userId }).select('seniority department').lean() : null;
  const to = change.to;
  const from: JobState = {};
  for (const f of JOB_FIELDS) if (f in to) from[f] = (before as Record<string, unknown>)[f] ?? null;
  if ('roleId' in to) from.roleId = user?.roleId ? String(user.roleId) : null;
  if (to.level !== undefined) from.seniority = profile?.seniority ?? null;

  try {
    assertActorCan(actor, before as unknown as EmployeeLike, to);
    // The role is given by whoever approved it, with the rights they have today.
    const giver = !to.roleId || !change.roleDecidedBy || same(change.roleDecidedBy, actor.id) ? actor : await actorOf(change.roleDecidedBy, orgOid);
    if (to.roleId && (!giver || !(await canGiveRole(giver, before as unknown as EmployeeLike, to.roleId)))) {
      throw new ApiError(403, 'Whoever approved the role can no longer give it out');
    }
    const fields: Record<string, unknown> = {};
    for (const f of JOB_FIELDS) if (f in to) fields[f] = to[f];
    // Pay moved by the change goes in the salary history as this job change (AUT-62).
    const payChange = { source: 'job_change' as const, sourceId: change._id, reason: change.reason ?? `${change.kind} approved`, effectiveDate: change.effectiveDate };
    if (Object.keys(fields).length) await updateEmployee(String(before._id), String(orgOid), fields, actor, null, { payChange });
    if (to.roleId && userId) await usersService.update(userId, { roleId: to.roleId } as never, giver!, true);
  } catch (err) {
    await HrmsEmployee.replaceOne({ _id: before._id }, before);
    return fail(err);
  }

  // Resource planning follows the new level and department.
  if (userId && (to.level !== undefined || to.department !== undefined)) {
    await ResourceProfile.updateOne(
      { taskflowOrganizationId: orgOid, userId },
      { $set: { ...(to.level !== undefined ? { seniority: to.level } : {}), ...(to.department !== undefined ? { department: to.department } : {}) } },
      { upsert: true }
    );
  }

  // Project designations follow the new job, except where the person leads the project.
  const projectChanges: IHrmsJobChange['projectChanges'] = [];
  if (userId && change.updateProjectDesignations) {
    const memberships = await ProjectMember.find({ user: userId }).populate('designationId', 'code name').lean();
    for (const m of memberships) {
      const current = m.designationId as unknown as { _id: Oid; code?: string; name?: string } | null;
      if (current?.code === 'project_lead') continue;
      const project = await Project.findOne({ _id: m.project, taskflowOrganizationId: orgOid }).select('name').lean();
      if (!project) continue;
      const suggestion = await suggestDesignation(String(m.project), userId);
      if (!suggestion?.designationId || same(suggestion.designationId, current?._id)) continue;
      await updateMemberDesignation(String(m.project), String(m._id), suggestion.designationId);
      projectChanges.push({ projectId: m.project as Oid, projectName: project.name, from: current?.name, to: suggestion.name });
    }
  }

  await HrmsJobChange.updateOne({ _id: change._id }, { $set: { from, projectChanges } });
  // A promotion letter from the template marked for it (AUT-185).
  // Seats the new job brings, and seats a rule gave for the old one back to the pool (AUT-213).
  await import('../assets/licences/licences.service')
    .then((m) => m.syncEmployeeSeats(orgOid, before._id as mongoose.Types.ObjectId, `Job change: ${change.kind}`, actor.id))
    .catch((err) => console.error('[licences] seats at job change', err));
  if (change.kind === 'promotion') await (await import('./letters.service')).autoIssue(orgOid, before._id, 'promotion', { sourceId: change._id, actorId: actor.id, effectiveDate: change.effectiveDate });
  logAudit({ userId: actor.id, action: 'hr.job_change.apply', resourceType: 'employee', resourceId: String(before._id), meta: { jobChangeId: String(change._id), kind: change.kind, from: redactPay(from), to: redactPay(to), projects: projectChanges.length } });
  if (userId) {
    const confirmed = change.kind === 'confirmation';
    void notifyUser({
      userId,
      eventKey: 'system_alert',
      title: confirmed ? 'Your probation is confirmed' : 'Your job details have changed',
      body: confirmed ? `Confirmed from ${calendarDay(change.effectiveDate)}` : [to.designation, to.level, to.department].filter(Boolean).join(' · ') || 'See your profile',
      link: '/me',
    }).catch(() => undefined);
  }
}

/** Scheduled job: apply approved changes whose day has come, as their approver. */
export async function applyDueJobChanges(now = new Date()): Promise<number> {
  const day = localToday(now);
  let applied = 0;
  for (const change of await HrmsJobChange.find({ status: 'scheduled', effectiveDate: { $lte: day } }).sort({ effectiveDate: 1 }).limit(500).lean()) {
    const actor = await actorFromApprover(change as unknown as IHrmsJobChange);
    if (!actor) {
      await failWithoutApprover(change as unknown as IHrmsJobChange);
      continue;
    }
    await applyJobChange(change as unknown as IHrmsJobChange, actor);
    if ((await HrmsJobChange.findById(change._id).select('status').lean())?.status === 'applied') applied++;
  }
  return applied;
}

function redactPay(state: JobState): JobState {
  const { annualCtc: _pay, ...rest } = state;
  return _pay === undefined ? rest : { ...rest, annualCtc: 'changed' };
}

/** Pay fields leave the record for people who may not see pay. */
function forViewer<T extends { to?: JobState; from?: JobState }>(c: T, canSeePay: boolean): T {
  if (canSeePay) return c;
  const strip = (s?: JobState) => (s ? Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'annualCtc' && k !== 'currency')) : s);
  return { ...c, to: strip(c.to), from: strip(c.from) };
}

export async function listJobChanges(workspaceId: string | null | undefined, query: { status?: string; employeeId?: string }, permissions: string[], reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  if (query.employeeId) {
    if (!reaches(reach, query.employeeId)) return [];
    filter.employeeId = query.employeeId;
  }
  const rows = await HrmsJobChange.find(filter)
    .populate('employeeId', 'name employeeCode designation level department')
    .populate('requestedBy', 'name')
    .populate('decidedBy', 'name')
    .populate('roleDecidedBy', 'name')
    .sort({ effectiveDate: -1, createdAt: -1 })
    .limit(300)
    .lean();
  const canSeePay = payAccessFor(permissions).see;
  return withRoleNames(rows.map((r) => forViewer(r, canSeePay)));
}

/** Job and salary history: applied changes, oldest first, with what is still to come. */
export async function employeeHistory(workspaceId: string | null | undefined, employeeId: string, permissions: string[], reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  assertReaches(reach, employeeId);
  const employee = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('name joinedDate designation level department status probationEndDate probationExtensions exitDate exitReason').lean();
  if (!employee) throw new ApiError(404, 'Employee not found');
  const changes = await HrmsJobChange.find({ taskflowOrganizationId: orgOid, employeeId, status: { $in: ['applied', ...OPEN] } })
    .populate('requestedBy', 'name')
    .populate('decidedBy', 'name')
    .populate('roleDecidedBy', 'name')
    .sort({ effectiveDate: 1, createdAt: 1 })
    .lean();
  const access = payAccessFor(permissions);
  // Salary history (AUT-62): every pay change, however it was made, as far as the viewer may see pay.
  return { employee, changes: await withRoleNames(changes.map((c) => forViewer(c, access.see))), payChanges: await payHistoryFor(employee._id, access) };
}
