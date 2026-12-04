/**
 * Warnings and grievances (AUT-65).
 *
 * Warnings: HR (discipline rights, within reach) or the person's own manager record a disciplinary case: the incident,
 * the warning level, the letter. The employee sees and acknowledges it on Me, with their side if they want. Nobody
 * else sees it: not peers, not other managers.
 *
 * Grievances: an employee raises one from Me, optionally confidential (HR only, not their manager). Grievance handlers
 * who reach the employee assign an investigator, keep notes (some internal) and record the outcome. Anyone named in a
 * grievance never sees it, even if they handle grievances.
 *
 * Every view and change is audited.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { User } from '../auth/user.model';
import { permissionsFor } from '../auth/accessProfile';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { logAudit } from '../auditLogs/logAudit';
import { saveUpload } from '../uploads/files.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsGrievance, HrmsWarning, type GrievanceStatus, type IHrmsGrievance, type IHrmsWarning } from './models/hrmsCases.model';
import { getHrSettings } from './policy.service';
import { directReportIds, ownEmployeeIds } from './managers';
import { attendanceDay, localToday } from './attendanceDay';
import { type Reach, employeeFilter, reachOf, reaches, scopeLevel } from './dataScope';

type Oid = mongoose.Types.ObjectId;
export type Viewer = { id: string; permissions: string[] };
export type UploadedFile = { buffer: Buffer; originalName: string; mimeType: string };

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const has = (v: Viewer, p: string) => userHasPermission(v.permissions, p);
const text = (v: unknown, max: number) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const idOk = (id: string, what: string) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, `${what} not found`);
};
const audit = (userId: string, action: string, resourceId: unknown, meta: Record<string, unknown> = {}) =>
  logAudit({ userId, action, resourceType: action.startsWith('hr.warning') ? 'warning' : 'grievance', resourceId: String(resourceId), meta });
const tell = (userId: unknown, title: string, body: string, link: string, meta: Record<string, unknown>) =>
  userId ? notifyUser({ userId: String(userId), eventKey: 'hr_case', title, body, link, metadata: meta }).catch((err) => console.error('case notification failed', err)) : Promise.resolve();

async function settings(orgId: string) {
  const s = (await getHrSettings(orgId)) as { warningLevels?: string[]; grievanceCategories?: string[] };
  return {
    warningLevels: s.warningLevels?.length ? s.warningLevels : ['Verbal warning', 'Written warning', 'Final written warning'],
    grievanceCategories: s.grievanceCategories ?? ['Workplace conduct', 'Harassment', 'Pay and benefits', 'Working conditions', 'Other'],
  };
}

async function storeFile(file: UploadedFile | undefined) {
  if (!file?.buffer?.length) return null;
  const saved = await saveUpload(file);
  return { key: saved.key, originalName: saved.originalName, mimeType: saved.mimeType, size: saved.size };
}

// ── Warnings ─────────────────────────────────────────────────────────────────

/** How the viewer relates to a person's warnings: HR (with which rights), their manager, or none. */
async function warningAccess(orgOid: Oid, employeeId: unknown, viewer: Viewer, reach: Reach) {
  const own = (await ownEmployeeIds(orgOid, viewer.id)).map(String);
  if (own.includes(String(employeeId))) return { self: true, read: false, manage: false };
  const hrRead = (has(viewer, H.DISCIPLINE.READ) || has(viewer, H.DISCIPLINE.MANAGE)) && reaches(reach, employeeId);
  const hrManage = has(viewer, H.DISCIPLINE.MANAGE) && reaches(reach, employeeId);
  const manager = (await directReportIds(orgOid, viewer.id)).some((r) => String(r) === String(employeeId));
  return { self: false, read: hrRead || manager, manage: hrManage || manager };
}

function warningView(w: IHrmsWarning, names: Map<string, string>) {
  return {
    _id: w._id,
    employeeId: w.employeeId,
    level: w.level,
    incidentDate: w.incidentDate,
    incident: w.incident,
    letter: w.letter,
    letterFile: w.letterFile ? { originalName: w.letterFile.originalName, size: w.letterFile.size } : null,
    status: w.status,
    issuedBy: { _id: w.issuedBy, name: names.get(String(w.issuedBy)) ?? '' },
    issuedAt: w.issuedAt,
    acknowledgedAt: w.acknowledgedAt,
    employeeComment: w.employeeComment,
    withdrawnAt: w.withdrawnAt,
    withdrawnReason: w.withdrawnReason,
  };
}
async function userNames(ids: unknown[]) {
  const users = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }).select('name').lean();
  return new Map(users.map((u) => [String(u._id), String((u as { name?: string }).name ?? '')]));
}

/** HR or a manager records a warning; the employee is told and asked to acknowledge it on Me. */
export async function issueWarning(workspaceId: string | null | undefined, input: Record<string, unknown>, file: UploadedFile | undefined, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const employeeId = String(input.employeeId ?? '');
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(400, 'Choose who the warning is for');
  const access = await warningAccess(orgOid, employeeId, viewer, reach);
  if (access.self) throw new ApiError(403, 'You cannot record a warning for yourself');
  if (!access.manage) throw new ApiError(403, 'You can record warnings only for people you manage or look after in HR');
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('name userId').lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  const { warningLevels } = await settings(orgId);
  const level = warningLevels.find((l) => l.toLowerCase() === text(input.level, 80).toLowerCase());
  if (!level) throw new ApiError(400, `Pick a warning level: ${warningLevels.join(', ')}`);
  const incident = text(input.incident, 5000);
  if (!incident) throw new ApiError(400, 'Describe what happened');
  const incidentDate = input.incidentDate ? attendanceDay(input.incidentDate as string) : localToday();
  if (Number.isNaN(incidentDate.getTime()) || incidentDate.getTime() > localToday().getTime()) throw new ApiError(400, 'The incident date cannot be in the future');
  const w = await HrmsWarning.create({
    taskflowOrganizationId: orgOid,
    employeeId: e._id,
    level,
    incidentDate,
    incident,
    letter: text(input.letter, 20000) || undefined,
    letterFile: await storeFile(file),
    issuedBy: viewer.id,
    issuedAt: new Date(),
  });
  audit(viewer.id, 'hr.warning.issue', w._id, { employeeId, level });
  await tell(e.userId, `You have received a ${level.toLowerCase()}`, 'Read it and acknowledge it on Me. You can add your side.', '/me?tab=cases', { warningId: String(w._id) });
  return warningView(w.toObject() as IHrmsWarning, await userNames([w.issuedBy]));
}

/** Warnings the viewer may see: everyone in HR reach (with discipline rights) and their direct reports. */
export async function listWarnings(workspaceId: string | null | undefined, query: { employeeId?: string; status?: string }, viewer: Viewer, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const hr = has(viewer, H.DISCIPLINE.READ) || has(viewer, H.DISCIPLINE.MANAGE);
  const reports = await directReportIds(orgOid, viewer.id);
  const own = (await ownEmployeeIds(orgOid, viewer.id)).map(String);
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (query.status) filter.status = query.status;
  if (query.employeeId && mongoose.isValidObjectId(query.employeeId)) filter.employeeId = new mongoose.Types.ObjectId(query.employeeId);
  const rows = (await HrmsWarning.find(filter).sort({ issuedAt: -1 }).limit(1000).lean()).filter(
    (w) => !own.includes(String(w.employeeId)) && ((hr && reaches(reach, w.employeeId)) || reports.some((r) => String(r) === String(w.employeeId)))
  ) as IHrmsWarning[];
  const byId = new Map((await HrmsEmployee.find({ _id: { $in: rows.map((w) => w.employeeId) } }).select('name employeeCode').lean()).map((e) => [String(e._id), e]));
  const names = await userNames(rows.map((w) => w.issuedBy));
  audit(viewer.id, 'hr.warning.list', 'list', { count: rows.length, employeeId: query.employeeId ?? null });
  const { warningLevels } = await settings(String(orgOid));
  // Who the viewer may record a warning for: people in HR reach (with manage rights) and their own reports.
  const warnable = has(viewer, H.DISCIPLINE.MANAGE) ? { $or: [employeeFilter(reach), { _id: { $in: reports } }] } : { _id: { $in: reports } };
  const people = (await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' }, _id: { $nin: own }, ...warnable }).select('name employeeCode department').sort({ name: 1 }).limit(2000).lean()).map(
    (p) => ({ _id: p._id, name: p.name, employeeCode: p.employeeCode, department: p.department })
  );
  return {
    people,
    rows: rows.map((w) => ({ ...warningView(w, names), employee: { _id: w.employeeId, name: byId.get(String(w.employeeId))?.name ?? '', employeeCode: byId.get(String(w.employeeId))?.employeeCode ?? '' } })),
    warningLevels,
    canManage: has(viewer, H.DISCIPLINE.MANAGE) || reports.length > 0,
  };
}

async function warningFor(orgOid: Oid, id: string, viewer: Viewer, reach: Reach, need: 'read' | 'manage') {
  idOk(id, 'Warning');
  const w = await HrmsWarning.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!w) throw new ApiError(404, 'Warning not found');
  const access = await warningAccess(orgOid, w.employeeId, viewer, reach);
  if (access.self || !access[need]) throw new ApiError(404, 'Warning not found');
  return w;
}

/** Withdraw a warning issued in error; it stays on record as withdrawn, and the employee is told. */
export async function withdrawWarning(workspaceId: string | null | undefined, id: string, input: { reason?: unknown }, viewer: Viewer, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const w = await warningFor(orgOid, id, viewer, reach, 'manage');
  if (w.status === 'withdrawn') throw new ApiError(409, 'This warning is already withdrawn');
  const reason = text(input.reason, 1000);
  if (!reason) throw new ApiError(400, 'Say why the warning is withdrawn');
  Object.assign(w, { status: 'withdrawn', withdrawnAt: new Date(), withdrawnBy: viewer.id, withdrawnReason: reason });
  await w.save();
  audit(viewer.id, 'hr.warning.withdraw', w._id, { employeeId: String(w.employeeId), reason });
  const e = await HrmsEmployee.findById(w.employeeId).select('userId').lean();
  await tell(e?.userId, `Your ${w.level.toLowerCase()} was withdrawn`, reason, '/me?tab=cases', { warningId: String(w._id) });
  return warningView(w.toObject() as IHrmsWarning, await userNames([w.issuedBy]));
}

export async function warningFile(workspaceId: string | null | undefined, id: string, viewer: Viewer, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const w = await warningFor(orgOid, id, viewer, reach, 'read');
  if (!w.letterFile) throw new ApiError(404, 'No letter file');
  audit(viewer.id, 'hr.warning.view_letter', w._id, { employeeId: String(w.employeeId) });
  return { key: w.letterFile.key, name: w.letterFile.originalName };
}

// ── Grievances ─────────────────────────────────────────────────────────────

type GrievanceRole = 'raiser' | 'handler' | 'investigator' | 'manager';

/** The viewer's part in a grievance, or null if they may not see it. Anyone it is about never may. */
async function grievanceRole(orgOid: Oid, g: IHrmsGrievance, viewer: Viewer, reach: Reach): Promise<GrievanceRole | null> {
  const own = (await ownEmployeeIds(orgOid, viewer.id)).map(String);
  if (g.aboutEmployeeIds.some((a) => own.includes(String(a)))) return null;
  if (String(g.raisedByUserId) === viewer.id || own.includes(String(g.employeeId))) return 'raiser';
  if (has(viewer, H.GRIEVANCE.MANAGE) && reaches(reach, g.employeeId)) return 'handler';
  if (g.investigatorUserId && String(g.investigatorUserId) === viewer.id) return 'investigator';
  if (!g.confidential && (await directReportIds(orgOid, viewer.id)).some((r) => String(r) === String(g.employeeId))) return 'manager';
  return null;
}

async function grievanceView(g: IHrmsGrievance, role: GrievanceRole) {
  const names = await userNames([g.investigatorUserId, ...g.notes.map((n) => n.by)]);
  const people = await HrmsEmployee.find({ _id: { $in: [g.employeeId, ...g.aboutEmployeeIds] } }).select('name employeeCode').lean();
  const person = (id: unknown) => {
    const p = people.find((x) => String(x._id) === String(id));
    return { _id: id, name: p?.name ?? '', employeeCode: p?.employeeCode ?? '' };
  };
  const insider = role === 'handler' || role === 'investigator';
  return {
    _id: g._id,
    subject: g.subject,
    // The raiser's manager sees that there is one and where it stands, not what it says.
    details: role === 'manager' ? undefined : g.details,
    category: g.category,
    confidential: g.confidential,
    employee: person(g.employeeId),
    about: role === 'manager' ? [] : g.aboutEmployeeIds.map(person),
    status: g.status,
    investigator: g.investigatorUserId ? { _id: g.investigatorUserId, name: names.get(String(g.investigatorUserId)) ?? '' } : null,
    notes: role === 'manager' ? [] : g.notes.filter((n) => insider || !n.internal).map((n) => ({ _id: n._id, at: n.at, by: { _id: n.by, name: names.get(String(n.by)) ?? '' }, text: n.text, internal: n.internal })),
    outcome: g.outcome,
    closedAt: g.closedAt,
    createdAt: g.createdAt,
    role,
  };
}

/** Grievance handlers who reach the employee, minus anyone it is about. */
async function handlersFor(orgOid: Oid, g: IHrmsGrievance): Promise<string[]> {
  const ids = await usersWithPermission(H.GRIEVANCE.MANAGE, String(orgOid));
  const out: string[] = [];
  for (const id of ids) {
    const user = await User.findById(id).select('role roleId permissionOverrides enabled').lean();
    if (!user || (user as { enabled?: boolean }).enabled === false) continue;
    const reach = await reachOf(orgOid, id, scopeLevel(await permissionsFor(user as never, orgOid), 'hr'));
    if ((await grievanceRole(orgOid, g, { id, permissions: [H.GRIEVANCE.MANAGE] }, reach)) === 'handler') out.push(id);
  }
  return out;
}

/** An employee raises a grievance from Me; handlers who may see it are told. */
export async function raiseGrievance(workspaceId: string | null | undefined, employee: { _id: unknown; name?: string }, input: Record<string, unknown>, userId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const subject = text(input.subject, 200);
  const details = text(input.details, 10000);
  if (!subject || !details) throw new ApiError(400, 'Give it a subject and say what happened');
  const { grievanceCategories } = await settings(orgId);
  const category = text(input.category, 80);
  if (category && !grievanceCategories.some((c) => c.toLowerCase() === category.toLowerCase())) throw new ApiError(400, `Pick a category: ${grievanceCategories.join(', ')}`);
  const about = Array.isArray(input.aboutEmployeeIds) ? [...new Set(input.aboutEmployeeIds.map(String))] : [];
  if (about.some((a) => !mongoose.isValidObjectId(a))) throw new ApiError(400, 'One of the people is not valid');
  if (about.includes(String(employee._id))) throw new ApiError(400, 'A grievance cannot be about yourself');
  if (about.length && (await HrmsEmployee.countDocuments({ _id: { $in: about }, taskflowOrganizationId: orgOid })) !== about.length) throw new ApiError(400, 'One of the people was not found');
  const g = await HrmsGrievance.create({
    taskflowOrganizationId: orgOid,
    employeeId: employee._id,
    raisedByUserId: userId,
    subject,
    details,
    category: category || undefined,
    confidential: Boolean(input.confidential),
    aboutEmployeeIds: about,
  });
  audit(userId, 'hr.grievance.raise', g._id, { confidential: g.confidential, about: about.length });
  const handlers = await handlersFor(orgOid, g.toObject() as IHrmsGrievance);
  await Promise.all(handlers.filter((h) => h !== userId).map((h) => tell(h, `New grievance${g.confidential ? ' (confidential)' : ''}: ${subject}`, `Raised by ${employee.name ?? 'an employee'}.`, '/hrms/cases?tab=grievances', { grievanceId: String(g._id) })));
  return grievanceView(g.toObject() as IHrmsGrievance, 'raiser');
}

/** Grievances the viewer may see, each with their part in it. */
async function visibleGrievances(orgOid: Oid, filter: Record<string, unknown>, viewer: Viewer, reach: Reach) {
  const rows = (await HrmsGrievance.find({ taskflowOrganizationId: orgOid, ...filter }).sort({ createdAt: -1 }).limit(1000).lean()) as IHrmsGrievance[];
  const out: Array<{ g: IHrmsGrievance; role: GrievanceRole }> = [];
  for (const g of rows) {
    const role = await grievanceRole(orgOid, g, viewer, reach);
    if (role) out.push({ g, role });
  }
  return out;
}

/** HR: grievances to handle or investigate (not ones you raised, nor ones about you). */
export async function listGrievances(workspaceId: string | null | undefined, query: { status?: string }, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const filter: Record<string, unknown> = {};
  if (query.status === 'open') filter.status = { $in: ['open', 'investigating'] };
  else if (query.status) filter.status = query.status;
  if (!has(viewer, H.GRIEVANCE.MANAGE)) filter.investigatorUserId = new mongoose.Types.ObjectId(viewer.id);
  else filter.employeeId = employeeFilter(reach, 'employeeId').employeeId ?? { $exists: true };
  const rows = (await visibleGrievances(orgOid, filter, viewer, reach)).filter((r) => r.role === 'handler' || r.role === 'investigator');
  audit(viewer.id, 'hr.grievance.list', 'list', { count: rows.length });
  // People with an account who could investigate (the service refuses anyone the grievance is about).
  const investigators = has(viewer, H.GRIEVANCE.MANAGE)
    ? (await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' }, userId: { $ne: null } }).select('name userId department').sort({ name: 1 }).limit(2000).lean()).map((e) => ({
        _id: e.userId,
        name: e.name,
        department: e.department,
      }))
    : [];
  return { rows: await Promise.all(rows.map((r) => grievanceView(r.g, r.role))), canManage: has(viewer, H.GRIEVANCE.MANAGE), categories: (await settings(orgId)).grievanceCategories, investigators };
}

export async function getGrievance(workspaceId: string | null | undefined, id: string, viewer: Viewer, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  idOk(id, 'Grievance');
  const g = (await HrmsGrievance.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean()) as IHrmsGrievance | null;
  const role = g ? await grievanceRole(orgOid, g, viewer, reach) : null;
  if (!g || !role) throw new ApiError(404, 'Grievance not found');
  audit(viewer.id, 'hr.grievance.view', g._id, { role });
  return grievanceView(g, role);
}

const STATUS_TITLE: Record<GrievanceStatus, string> = { open: 'is open again', investigating: 'is being looked into', resolved: 'is resolved', closed: 'is closed', withdrawn: 'is withdrawn' };

/**
 * Handle a grievance: assign an investigator (handlers), add a note (handlers, investigator; internal or shared), move
 * the status, record the outcome. The person who raised it hears about shared changes.
 */
export async function updateGrievance(workspaceId: string | null | undefined, id: string, input: Record<string, unknown>, viewer: Viewer, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  idOk(id, 'Grievance');
  const g = await HrmsGrievance.findOne({ _id: id, taskflowOrganizationId: orgOid });
  const role = g ? await grievanceRole(orgOid, g.toObject() as IHrmsGrievance, viewer, reach) : null;
  if (!g || !role) throw new ApiError(404, 'Grievance not found');
  if (role !== 'handler' && role !== 'investigator') throw new ApiError(403, 'Only HR handling it or the investigator can change a grievance');
  if (g.status === 'withdrawn') throw new ApiError(409, 'This grievance was withdrawn');
  const changed: string[] = [];
  const shared: string[] = [];

  if (input.investigatorUserId !== undefined) {
    if (role !== 'handler') throw new ApiError(403, 'Only HR handling grievances can assign the investigator');
    const inv = input.investigatorUserId ? String(input.investigatorUserId) : null;
    if (inv) {
      if (!mongoose.isValidObjectId(inv) || !(await User.exists({ _id: inv }))) throw new ApiError(400, 'Choose who investigates');
      const invEmployees = (await ownEmployeeIds(orgOid, inv)).map(String);
      if (g.aboutEmployeeIds.some((a) => invEmployees.includes(String(a))) || invEmployees.includes(String(g.employeeId))) {
        throw new ApiError(400, 'The investigator cannot be someone the grievance is about, or who raised it');
      }
    }
    g.investigatorUserId = inv ? new mongoose.Types.ObjectId(inv) : null;
    if (g.status === 'open' && inv) g.status = 'investigating';
    changed.push('investigator');
    if (inv && inv !== viewer.id) await tell(inv, `You are asked to investigate a grievance: ${g.subject}`, 'It is in HRMS then Cases. Keep it confidential.', '/hrms/cases?tab=grievances', { grievanceId: String(g._id) });
  }
  if (input.note !== undefined) {
    const note = text(input.note, 5000);
    if (!note) throw new ApiError(400, 'Write the note');
    const internal = input.internal !== false;
    g.notes.push({ at: new Date(), by: new mongoose.Types.ObjectId(viewer.id), text: note, internal } as never);
    changed.push(internal ? 'internal note' : 'note');
    if (!internal) shared.push('A new update was added.');
  }
  if (input.status !== undefined) {
    const status = String(input.status) as GrievanceStatus;
    if (!['open', 'investigating', 'resolved', 'closed'].includes(status)) throw new ApiError(400, 'Status must be open, investigating, resolved or closed');
    if ((status === 'resolved' || status === 'closed') && !text(input.outcome, 5000) && !g.outcome) throw new ApiError(400, 'Record the outcome before resolving or closing it');
    if (status !== g.status) {
      g.status = status;
      g.closedAt = status === 'resolved' || status === 'closed' ? new Date() : null;
      changed.push('status');
      shared.push(`It ${STATUS_TITLE[status]}.`);
    }
  }
  if (input.outcome !== undefined) {
    const outcome = text(input.outcome, 5000);
    if (outcome !== (g.outcome ?? '')) {
      g.outcome = outcome || undefined;
      changed.push('outcome');
      if (outcome) shared.push(`Outcome: ${outcome}`);
    }
  }
  if (!changed.length) throw new ApiError(400, 'Nothing to change');
  await g.save();
  audit(viewer.id, 'hr.grievance.update', g._id, { changed, status: g.status, role });
  if (shared.length) await tell(g.raisedByUserId, `Your grievance "${g.subject}"`, shared.join(' '), '/me?tab=cases', { grievanceId: String(g._id) });
  return grievanceView(g.toObject() as IHrmsGrievance, role);
}

// ── Me ───────────────────────────────────────────────────────────────────

/** My warnings, the grievances I raised, ones I investigate, and (as a manager) my reports' warnings and open grievances. */
export async function myCases(workspaceId: string | null | undefined, employee: { _id: unknown }, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const warnings = (await HrmsWarning.find({ taskflowOrganizationId: orgOid, employeeId: employee._id }).sort({ issuedAt: -1 }).lean()) as IHrmsWarning[];
  const names = await userNames(warnings.map((w) => w.issuedBy));
  const reports = await directReportIds(orgOid, viewer.id);
  const raised = await visibleGrievances(orgOid, { employeeId: employee._id }, viewer, reach);
  const investigating = await visibleGrievances(orgOid, { investigatorUserId: new mongoose.Types.ObjectId(viewer.id) }, viewer, reach);
  const team = reports.length ? await visibleGrievances(orgOid, { employeeId: { $in: reports }, confidential: false, status: { $in: ['open', 'investigating'] } }, viewer, reach) : [];
  const teamWarnings = reports.length ? await listWarnings(orgId, {}, viewer, reach) : null;
  audit(viewer.id, 'hr.case.view_own', 'me', { warnings: warnings.length, grievances: raised.length });
  const s = await settings(orgId);
  return {
    warnings: warnings.map((w) => warningView(w, names)),
    grievances: await Promise.all(raised.filter((r) => r.role === 'raiser').map((r) => grievanceView(r.g, 'raiser'))),
    investigating: await Promise.all(investigating.filter((r) => r.role === 'investigator').map((r) => grievanceView(r.g, 'investigator'))),
    team: reports.length
      ? {
          warnings: teamWarnings!.rows.filter((w) => reports.some((r) => String(r) === String(w.employeeId))),
          grievances: await Promise.all(team.filter((r) => r.role === 'manager').map((r) => grievanceView(r.g, 'manager'))),
          people: (await HrmsEmployee.find({ _id: { $in: reports }, status: { $ne: 'terminated' } }).select('name employeeCode').sort({ name: 1 }).lean()).map((p) => ({ _id: p._id, name: p.name, employeeCode: p.employeeCode })),
        }
      : null,
    warningLevels: s.warningLevels,
    grievanceCategories: s.grievanceCategories,
    // Names only, to say who a grievance is about.
    colleagues: (await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' }, _id: { $ne: employee._id } }).select('name department').sort({ name: 1 }).limit(5000).lean()).map((c) => ({
      _id: c._id,
      name: c.name,
      department: c.department,
    })),
  };
}

/** I acknowledge a warning, with my side if I want to add one; whoever issued it is told. */
export async function acknowledgeWarning(workspaceId: string | null | undefined, employee: { _id: unknown; name?: string }, id: string, input: { comment?: unknown }, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  idOk(id, 'Warning');
  const w = await HrmsWarning.findOne({ _id: id, taskflowOrganizationId: orgOid, employeeId: employee._id });
  if (!w) throw new ApiError(404, 'Warning not found');
  if (w.status !== 'issued') throw new ApiError(409, w.status === 'acknowledged' ? 'You already acknowledged this warning' : 'This warning was withdrawn');
  Object.assign(w, { status: 'acknowledged', acknowledgedAt: new Date(), employeeComment: text(input.comment, 5000) || undefined });
  await w.save();
  audit(userId, 'hr.warning.acknowledge', w._id, { comment: Boolean(w.employeeComment) });
  await tell(w.issuedBy, `${employee.name ?? 'The employee'} acknowledged their ${w.level.toLowerCase()}`, w.employeeComment ? `Their comment: ${w.employeeComment}` : '', '/hrms/cases', { warningId: String(w._id) });
  return warningView(w.toObject() as IHrmsWarning, await userNames([w.issuedBy]));
}

export async function myWarningFile(workspaceId: string | null | undefined, employee: { _id: unknown }, id: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  idOk(id, 'Warning');
  const w = await HrmsWarning.findOne({ _id: id, taskflowOrganizationId: orgOid, employeeId: employee._id }).lean();
  if (!w?.letterFile) throw new ApiError(404, 'No letter file');
  audit(userId, 'hr.warning.view_letter', w._id, { own: true });
  return { key: w.letterFile.key, name: w.letterFile.originalName };
}

/** I withdraw a grievance I raised, while it is not settled. */
export async function withdrawMyGrievance(workspaceId: string | null | undefined, employee: { _id: unknown }, id: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  idOk(id, 'Grievance');
  const g = await HrmsGrievance.findOne({ _id: id, taskflowOrganizationId: orgOid, employeeId: employee._id });
  if (!g) throw new ApiError(404, 'Grievance not found');
  if (g.status !== 'open' && g.status !== 'investigating') throw new ApiError(409, 'Only an open grievance can be withdrawn');
  g.status = 'withdrawn';
  g.closedAt = new Date();
  await g.save();
  audit(userId, 'hr.grievance.withdraw', g._id);
  if (g.investigatorUserId) await tell(g.investigatorUserId, `Grievance withdrawn: ${g.subject}`, 'The person who raised it withdrew it.', '/hrms/cases?tab=grievances', { grievanceId: String(g._id) });
  return grievanceView(g.toObject() as IHrmsGrievance, 'raiser');
}

/** Removes the warnings and grievances of a record deleted by mistake (they never block the delete). */
export async function removeCasesOf(orgOid: Oid, employeeId: Oid, actorId?: string) {
  const [w, g] = await Promise.all([HrmsWarning.deleteMany({ taskflowOrganizationId: orgOid, employeeId }), HrmsGrievance.deleteMany({ taskflowOrganizationId: orgOid, employeeId })]);
  if ((w.deletedCount || g.deletedCount) && actorId) {
    logAudit({ userId: actorId, action: 'hr.case.removed_with_record', resourceType: 'employee', resourceId: String(employeeId), meta: { warnings: w.deletedCount, grievances: g.deletedCount } });
  }
  // Someone deleted by mistake cannot be the subject of a live grievance either.
  await HrmsGrievance.updateMany({ taskflowOrganizationId: orgOid, aboutEmployeeIds: employeeId }, { $pull: { aboutEmployeeIds: employeeId } });
}
